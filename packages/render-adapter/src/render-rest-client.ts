import {
  LaunchFlowError,
  type SanitizedHostingEnvVarMetadata
} from "@launchflow/core";
import { classifyHostingEnvironmentVariable } from "@launchflow/setup-engine";
import type {
  RenderCreateServiceInput,
  RenderDeleteEnvVarInput,
  RenderOwner,
  RenderService,
  RenderSetupClientInterface,
  RenderUpdateServiceInput,
  RenderUpsertEnvVarInput
} from "./types.js";

export interface RenderSetupRestClientOptions {
  readonly apiKey: string;
  readonly baseUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchFn?: typeof fetch | undefined;
}

interface RawOwnerWrapper {
  readonly cursor?: string;
  readonly owner: {
    readonly id: string;
    readonly name: string;
    readonly email: string;
    readonly type: string;
  };
}

interface RawServiceWrapper {
  readonly cursor?: string;
  readonly service: {
    readonly id: string;
    readonly name: string;
    readonly ownerId: string;
    readonly type: string;
    readonly repo?: string;
    readonly branch?: string;
    readonly rootDir?: string;
    readonly autoDeploy?: string;
    readonly serviceDetails?: {
      readonly env?: string;
      readonly plan?: string;
      readonly buildCommand?: string;
      readonly startCommand?: string;
      readonly healthCheckPath?: string;
      readonly numInstances?: number;
      readonly region?: string;
    };
    readonly createdAt?: string;
    readonly updatedAt?: string;
    readonly suspended?: string;
  };
}

interface RawEnvVarWrapper {
  readonly cursor?: string;
  readonly envVar: {
    readonly key: string;
    readonly value?: string;
  };
}

export class RenderRestClient implements RenderSetupClientInterface {
  private readonly _apiKey: string;
  private readonly _baseUrl: string;
  private readonly _timeoutMs: number;
  private readonly _fetch: typeof fetch;

  constructor(options: RenderSetupRestClientOptions) {
    if (!options.apiKey || options.apiKey.trim().length === 0) {
      throw new LaunchFlowError(
        "Render API key is required to initialize Render client.",
        "RENDER_MISSING_API_KEY",
        "Provide a valid RENDER_API_KEY."
      );
    }
    this._apiKey = options.apiKey.trim();
    this._baseUrl = (options.baseUrl ?? "https://api.render.com").replace(/\/+$/, "");
    this._timeoutMs = options.timeoutMs ?? 15000;
    this._fetch = options.fetchFn ?? globalThis.fetch;
  }

  public get apiKey(): string {
    return this._apiKey;
  }

  private _redact(text: string): string {
    if (!text || !this._apiKey) {
      return text;
    }
    return text.split(this._apiKey).join("[REDACTED_RENDER_KEY]");
  }

  private _buildUrl(endpoint: string, queryParams?: Record<string, string | number | undefined>): string {
    const cleanEndpoint = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
    const url = new URL(`${this._baseUrl}${cleanEndpoint}`);

    if (queryParams) {
      for (const [key, val] of Object.entries(queryParams)) {
        if (val !== undefined && val !== null) {
          url.searchParams.set(key, String(val));
        }
      }
    }

    return url.toString();
  }

  /**
   * Internal request executor.
   * Read operations (GET) use bounded retries (up to 2 retries on 429 or 5xx).
   * Mutation operations (POST, PATCH, PUT, DELETE) use strictly 0 retries.
   */
  private async _request<T>(
    endpoint: string,
    options: {
      readonly method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE" | undefined;
      readonly body?: unknown | undefined;
      readonly queryParams?: Record<string, string | number | undefined> | undefined;
      readonly isMutation?: boolean | undefined;
    } = {}
  ): Promise<T> {
    const method = options.method ?? "GET";
    const isMutation = options.isMutation ?? (method !== "GET");
    const maxAttempts = isMutation ? 1 : 3;
    let attempt = 0;

    while (attempt < maxAttempts) {
      attempt++;
      const controller = new AbortController();
      const timeoutHandle = setTimeout(() => controller.abort(), this._timeoutMs);

      const headers: Record<string, string> = {
        Authorization: `Bearer ${this._apiKey}`,
        Accept: "application/json"
      };

      let bodyStr: string | undefined = undefined;
      if (options.body !== undefined) {
        headers["Content-Type"] = "application/json";
        bodyStr = JSON.stringify(options.body);
      }

      const url = this._buildUrl(endpoint, options.queryParams);

      try {
        const response = await this._fetch(url, {
          method,
          headers,
          signal: controller.signal,
          ...(bodyStr !== undefined ? { body: bodyStr } : {})
        });

        clearTimeout(timeoutHandle);

        if (response.status === 204) {
          return undefined as unknown as T;
        }

        if (!response.ok) {
          let rawErrorText = "";
          try {
            rawErrorText = await response.text();
          } catch {
            // ignore
          }

          const safeErrorText = this._redact(rawErrorText);

          // Retry logic for read requests on transient errors (429 or 5xx)
          if (!isMutation && (response.status === 429 || response.status >= 500) && attempt < maxAttempts) {
            const delay = attempt * 300;
            await new Promise((res) => setTimeout(res, delay));
            continue;
          }

          if (response.status === 401) {
            throw new LaunchFlowError(
              `Render authentication failed (401): ${safeErrorText || "Invalid API key"}`,
              "RENDER_AUTH_FAILED",
              "Verify your RENDER_API_KEY credential."
            );
          }

          if (response.status === 403) {
            throw new LaunchFlowError(
              `Render access forbidden (403): ${safeErrorText || "Insufficient permissions"}`,
              "RENDER_FORBIDDEN",
              "Verify your Render API key has sufficient workspace and service permissions."
            );
          }

          if (response.status === 404) {
            throw new LaunchFlowError(
              `Render resource not found (404): ${safeErrorText || "The requested resource was not found"}`,
              "RENDER_NOT_FOUND",
              "Verify the requested Render service ID or endpoint."
            );
          }

          if (response.status === 429) {
            throw new LaunchFlowError(
              `Render rate limit exceeded (429): ${safeErrorText || "Too many requests"}`,
              "RENDER_RATE_LIMITED",
              "Wait a moment before retrying."
            );
          }

          throw new LaunchFlowError(
            `Render API request failed with status ${response.status}: ${safeErrorText || response.statusText}`,
            "RENDER_API_ERROR",
            `Render returned an error response: status ${response.status}`
          );
        }

        const text = await response.text();
        if (!text || text.trim().length === 0) {
          return undefined as unknown as T;
        }

        try {
          return JSON.parse(text) as T;
        } catch {
          throw new LaunchFlowError(
            "Render API returned invalid JSON response.",
            "RENDER_RESPONSE_MALFORMED",
            "The remote Render endpoint did not return valid JSON."
          );
        }
      } catch (err: unknown) {
        clearTimeout(timeoutHandle);

        if (err instanceof LaunchFlowError) {
          throw err;
        }

        const isAbort = (err as { name?: string })?.name === "AbortError";
        if (isAbort) {
          throw new LaunchFlowError(
            `Render request to ${method} ${endpoint} timed out after ${this._timeoutMs}ms.`,
            "RENDER_TIMEOUT",
            "Check network connectivity or increase request timeout."
          );
        }

        const rawMsg = err instanceof Error ? err.message : String(err);
        const safeMsg = this._redact(rawMsg);

        // Retry read requests on network failure
        if (!isMutation && attempt < maxAttempts) {
          const delay = attempt * 300;
          await new Promise((res) => setTimeout(res, delay));
          continue;
        }

        throw new LaunchFlowError(
          `Render network request failed: ${safeMsg}`,
          "RENDER_NETWORK_ERROR",
          "Verify network connectivity and proxy settings."
        );
      }
    }

    throw new LaunchFlowError(
      `Render request to ${method} ${endpoint} failed after ${maxAttempts} attempts.`,
      "RENDER_REQUEST_FAILED"
    );
  }

  /**
   * 1. Authentication & Workspace / Owner Discovery
   * Official endpoint: GET /v1/owners
   */
  public async getOwners(): Promise<readonly RenderOwner[]> {
    const raw = await this._request<readonly RawOwnerWrapper[] | unknown>("/v1/owners", {
      method: "GET"
    });

    if (!Array.isArray(raw)) {
      throw new LaunchFlowError(
        "Render owners endpoint did not return an array.",
        "RENDER_INVALID_OWNERS_RESPONSE"
      );
    }

    const owners: RenderOwner[] = [];
    for (const item of raw) {
      if (item && typeof item === "object") {
        // Can be { owner: { id, name, email, type } } or direct { id, name, email, type }
        const o = (item as unknown as RawOwnerWrapper).owner ?? (item as unknown as RenderOwner);
        if (o && typeof o.id === "string" && typeof o.name === "string") {
          owners.push({
            id: o.id,
            name: o.name,
            email: typeof o.email === "string" ? o.email : "",
            type: typeof o.type === "string" ? o.type : "user"
          });
        }
      }
    }

    return owners;
  }

  /**
   * 2. Service Discovery
   * Official endpoint: GET /v1/services
   */
  public async listServices(options?: {
    readonly limit?: number | undefined;
    readonly cursor?: string | undefined;
    readonly ownerId?: string | undefined;
  }): Promise<readonly RenderService[]> {
    const queryParams: Record<string, string | number | undefined> = {
      limit: options?.limit ?? 100,
      cursor: options?.cursor,
      ownerId: options?.ownerId
    };

    const raw = await this._request<readonly RawServiceWrapper[] | unknown>("/v1/services", {
      method: "GET",
      queryParams
    });

    if (!Array.isArray(raw)) {
      throw new LaunchFlowError(
        "Render services endpoint did not return an array.",
        "RENDER_INVALID_SERVICES_RESPONSE"
      );
    }

    const services: RenderService[] = [];
    for (const item of raw) {
      if (item && typeof item === "object") {
        const s = (item as unknown as RawServiceWrapper).service ?? (item as unknown as RenderService);
        if (s && typeof s.id === "string" && typeof s.name === "string") {
          services.push({
            id: s.id,
            name: s.name,
            ownerId: s.ownerId ?? "",
            type: s.type ?? "web_service",
            repo: s.repo,
            branch: s.branch,
            rootDir: s.rootDir,
            autoDeploy: (s.autoDeploy === "yes" || s.autoDeploy === "no") ? s.autoDeploy : undefined,
            serviceDetails: s.serviceDetails,
            createdAt: s.createdAt,
            updatedAt: s.updatedAt,
            suspended: s.suspended as RenderService["suspended"]
          });
        }
      }
    }

    return services;
  }

  /**
   * 3. Single Service Lookup
   * Official endpoint: GET /v1/services/{serviceId}
   */
  public async getService(serviceId: string): Promise<RenderService | null> {
    if (!serviceId || serviceId.trim().length === 0) {
      return null;
    }

    try {
      const raw = await this._request<Record<string, unknown>>(`/v1/services/${encodeURIComponent(serviceId.trim())}`, {
        method: "GET"
      });

      if (!raw || typeof raw !== "object") {
        return null;
      }

      const s = (raw as unknown as RawServiceWrapper).service ?? (raw as unknown as RenderService);
      if (s && typeof s.id === "string") {
        return {
          id: s.id,
          name: s.name ?? "",
          ownerId: s.ownerId ?? "",
          type: s.type ?? "web_service",
          repo: s.repo,
          branch: s.branch,
          rootDir: s.rootDir,
          autoDeploy: (s.autoDeploy === "yes" || s.autoDeploy === "no") ? s.autoDeploy : undefined,
          serviceDetails: s.serviceDetails,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          suspended: s.suspended as RenderService["suspended"]
        };
      }
      return null;
    } catch (err) {
      if (err instanceof LaunchFlowError && err.code === "RENDER_NOT_FOUND") {
        return null;
      }
      throw err;
    }
  }

  /**
   * 4. Service Creation
   * Official endpoint: POST /v1/services
   * Invariant: Strictly 0 retries. Defaults plan to "free" unless specified.
   */
  public async createService(input: RenderCreateServiceInput): Promise<RenderService> {
    if (!input.name || input.name.trim().length === 0) {
      throw new LaunchFlowError("Service name is required to create a Render service.", "RENDER_INVALID_INPUT");
    }
    if (!input.ownerId || input.ownerId.trim().length === 0) {
      throw new LaunchFlowError("Owner ID is required to create a Render service.", "RENDER_INVALID_INPUT");
    }

    const payload: Record<string, unknown> = {
      type: input.type || "web_service",
      name: input.name.trim(),
      ownerId: input.ownerId.trim()
    };

    if (input.repo) {
      payload["repo"] = input.repo.trim();
    }
    if (input.branch) {
      payload["branch"] = input.branch.trim();
    }
    if (input.rootDir) {
      payload["rootDir"] = input.rootDir.trim();
    }
    if (input.autoDeploy !== undefined) {
      payload["autoDeployTrigger"] = input.autoDeploy === "yes" ? "commit" : "manual";
    }

    if (!input.serviceDetails?.plan || input.serviceDetails.plan.trim().length === 0) {
      throw new LaunchFlowError(
        "[PLAN_SELECTION_REQUIRED] Render service creation requires an explicit plan tier ('free' or paid tier).",
        "RENDER_PLAN_SELECTION_REQUIRED",
        "Explicitly specify 'plan' in serviceDetails."
      );
    }

    payload["serviceDetails"] = {
      env: input.serviceDetails?.env ?? "node",
      plan: input.serviceDetails.plan.trim().toLowerCase(),
      ...(input.serviceDetails?.buildCommand ? { buildCommand: input.serviceDetails.buildCommand } : {}),
      ...(input.serviceDetails?.startCommand ? { startCommand: input.serviceDetails.startCommand } : {}),
      ...(input.serviceDetails?.healthCheckPath ? { healthCheckPath: input.serviceDetails.healthCheckPath } : {}),
      ...(input.serviceDetails?.numInstances !== undefined ? { numInstances: input.serviceDetails.numInstances } : {}),
      ...(input.serviceDetails?.region ? { region: input.serviceDetails.region } : {})
    };

    const raw = await this._request<Record<string, unknown>>("/v1/services", {
      method: "POST",
      body: payload,
      isMutation: true
    });

    const s = (raw as unknown as RawServiceWrapper)?.service ?? (raw as unknown as RenderService);
    if (!s || typeof s.id !== "string") {
      throw new LaunchFlowError(
        "Render create service endpoint returned unexpected response structure.",
        "RENDER_INVALID_SERVICE_RESPONSE"
      );
    }

    return {
      id: s.id,
      name: s.name ?? input.name,
      ownerId: s.ownerId ?? input.ownerId,
      type: s.type ?? (input.type || "web_service"),
      repo: s.repo ?? input.repo,
      branch: s.branch ?? input.branch,
      rootDir: s.rootDir ?? input.rootDir,
      autoDeploy: input.autoDeploy,
      serviceDetails: s.serviceDetails ?? input.serviceDetails,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      suspended: s.suspended as RenderService["suspended"]
    };
  }

  /**
   * 5. Service Configuration Update
   * Official endpoint: PATCH /v1/services/{serviceId}
   * Invariant: Strictly 0 retries.
   */
  public async updateService(serviceId: string, input: RenderUpdateServiceInput): Promise<RenderService> {
    if (!serviceId || serviceId.trim().length === 0) {
      throw new LaunchFlowError("Service ID is required to update a Render service.", "RENDER_INVALID_INPUT");
    }

    const payload: Record<string, unknown> = {};

    if (input.name) {
      payload["name"] = input.name.trim();
    }
    if (input.branch) {
      payload["branch"] = input.branch.trim();
    }
    if (input.rootDir) {
      payload["rootDir"] = input.rootDir.trim();
    }
    if (input.autoDeploy !== undefined) {
      payload["autoDeployTrigger"] = input.autoDeploy === "yes" ? "commit" : "manual";
    }

    if (input.serviceDetails) {
      const details: Record<string, unknown> = {};
      if (input.serviceDetails.buildCommand !== undefined) {
        details["buildCommand"] = input.serviceDetails.buildCommand;
      }
      if (input.serviceDetails.startCommand !== undefined) {
        details["startCommand"] = input.serviceDetails.startCommand;
      }
      if (input.serviceDetails.plan !== undefined) {
        details["plan"] = input.serviceDetails.plan;
      }
      if (input.serviceDetails.healthCheckPath !== undefined) {
        details["healthCheckPath"] = input.serviceDetails.healthCheckPath;
      }
      if (input.serviceDetails.env !== undefined) {
        details["env"] = input.serviceDetails.env;
      }
      if (Object.keys(details).length > 0) {
        payload["serviceDetails"] = details;
      }
    }

    const raw = await this._request<Record<string, unknown>>(`/v1/services/${encodeURIComponent(serviceId.trim())}`, {
      method: "PATCH",
      body: payload,
      isMutation: true
    });

    const s = (raw as unknown as RawServiceWrapper)?.service ?? (raw as unknown as RenderService);
    if (!s || typeof s.id !== "string") {
      throw new LaunchFlowError(
        "Render update service endpoint returned unexpected response structure.",
        "RENDER_INVALID_SERVICE_RESPONSE"
      );
    }

    return {
      id: s.id,
      name: s.name ?? "",
      ownerId: s.ownerId ?? "",
      type: s.type ?? "web_service",
      repo: s.repo,
      branch: s.branch,
      rootDir: s.rootDir,
      autoDeploy: (s.autoDeploy === "yes" || s.autoDeploy === "no") ? s.autoDeploy : undefined,
      serviceDetails: s.serviceDetails,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      suspended: s.suspended as RenderService["suspended"]
    };
  }

  /**
   * 6. List Environment Variables
   * Official endpoint: GET /v1/services/{serviceId}/env-vars
   * CRITICAL SECURITY INVARIANT:
   * Plaintext variable values must be stripped IMMEDIATELY.
   * Only sanitized metadata (key, targetEnvironments, isSensitive, source) is returned.
   */
  public async listEnvVars(serviceId: string): Promise<readonly SanitizedHostingEnvVarMetadata[]> {
    if (!serviceId || serviceId.trim().length === 0) {
      return [];
    }

    const raw = await this._request<readonly RawEnvVarWrapper[] | unknown>(
      `/v1/services/${encodeURIComponent(serviceId.trim())}/env-vars`,
      { method: "GET" }
    );

    if (!Array.isArray(raw)) {
      throw new LaunchFlowError(
        "Render env-vars endpoint did not return an array.",
        "RENDER_INVALID_ENV_VARS_RESPONSE"
      );
    }

    const metadataList: SanitizedHostingEnvVarMetadata[] = [];
    for (const item of raw) {
      if (item && typeof item === "object") {
        const ev = (item as unknown as RawEnvVarWrapper).envVar ?? (item as { key?: string });
        if (ev && typeof ev.key === "string" && ev.key.trim().length > 0) {
          const cleanKey = ev.key.trim();
          const classification = classifyHostingEnvironmentVariable(cleanKey);
          metadataList.push({
            id: `render:${serviceId}:${cleanKey}`,
            key: cleanKey,
            targets: ["production"],
            type: classification.isPublic ? "plain" : "secret"
          });
        }
      }
    }

    return metadataList;
  }

  /**
   * 7. Upsert Environment Variable (Per-Key)
   * Official endpoint: PUT /v1/services/{serviceId}/env-vars/{envVarKey}
   * Invariant: Strictly 0 retries. Does NOT overwrite unrelated variables.
   */
  public async upsertEnvVar(input: RenderUpsertEnvVarInput): Promise<boolean> {
    if (!input.serviceId || input.serviceId.trim().length === 0) {
      throw new LaunchFlowError("Service ID is required to upsert environment variable.", "RENDER_INVALID_INPUT");
    }
    if (!input.key || input.key.trim().length === 0) {
      throw new LaunchFlowError("Variable key is required to upsert environment variable.", "RENDER_INVALID_INPUT");
    }

    const endpoint = `/v1/services/${encodeURIComponent(input.serviceId.trim())}/env-vars/${encodeURIComponent(input.key.trim())}`;
    await this._request<unknown>(endpoint, {
      method: "PUT",
      body: { value: input.value },
      isMutation: true
    });

    return true;
  }

  /**
   * 8. Delete Environment Variable (Per-Key)
   * Official endpoint: DELETE /v1/services/{serviceId}/env-vars/{envVarKey}
   * Invariant: Strictly 0 retries.
   */
  public async deleteEnvVar(input: RenderDeleteEnvVarInput): Promise<boolean> {
    if (!input.serviceId || input.serviceId.trim().length === 0) {
      throw new LaunchFlowError("Service ID is required to delete environment variable.", "RENDER_INVALID_INPUT");
    }
    if (!input.key || input.key.trim().length === 0) {
      throw new LaunchFlowError("Variable key is required to delete environment variable.", "RENDER_INVALID_INPUT");
    }

    const endpoint = `/v1/services/${encodeURIComponent(input.serviceId.trim())}/env-vars/${encodeURIComponent(input.key.trim())}`;
    await this._request<unknown>(endpoint, {
      method: "DELETE",
      isMutation: true
    });

    return true;
  }
}
