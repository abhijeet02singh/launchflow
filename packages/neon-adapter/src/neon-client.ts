import { LaunchFlowError } from "@launchflow/core";
import {
  classifyNeonError,
  redactNeonApiKey,
  NeonApiError
} from "./errors.js";
import type {
  NeonBranchesListResponse,
  NeonBranchResponse,
  NeonCreateBranchInput,
  NeonCreateDatabaseInput,
  NeonCreateProjectInput,
  NeonCreateRoleInput,
  NeonDatabasesListResponse,
  NeonDatabaseResponse,
  NeonEndpointsListResponse,
  NeonProjectCreateResponse,
  NeonProjectResponse,
  NeonProjectsListResponse,
  NeonRegionsResponse,
  NeonRoleCreateResponse,
  NeonRolesListResponse,
  NeonSetupClientInterface,
  NeonSetupRestClientOptions,
  NeonUserMeResponse,
  NeonConnectionUriResponse
} from "./types.js";

export class NeonRestClient implements NeonSetupClientInterface {
  private readonly _apiKey: string;
  private readonly _baseUrl: string;
  private readonly _timeoutMs: number;
  private readonly _fetch: typeof fetch;

  constructor(options: NeonSetupRestClientOptions) {
    this._apiKey = options.apiKey ? options.apiKey.trim() : "";
    this._baseUrl = (options.baseUrl ?? "https://console.neon.tech/api/v2").replace(/\/+$/, "");
    this._timeoutMs = options.timeoutMs ?? 15000;
    this._fetch = options.fetchFn ?? globalThis.fetch;
  }

  public get apiKey(): string {
    return this._apiKey;
  }

  private _buildUrl(endpoint: string, queryParams?: Record<string, string | number | boolean | undefined>): string {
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
   * Read operations (GET) use bounded retries (up to 3 attempts with exponential backoff on 429 or 5xx).
   * Mutation operations (POST, PATCH, PUT, DELETE) use strictly 0 retries.
   */
  private async _request<T>(
    endpoint: string,
    options: {
      readonly method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE" | undefined;
      readonly body?: unknown | undefined;
      readonly queryParams?: Record<string, string | number | boolean | undefined> | undefined;
      readonly isMutation?: boolean | undefined;
    } = {}
  ): Promise<T> {
    if (!this._apiKey) {
      throw new LaunchFlowError(
        "[NEON_MISSING_API_KEY] Neon API key is required to make requests.",
        "NEON_MISSING_API_KEY",
        "Set the NEON_API_KEY environment variable with a valid API token."
      );
    }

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

        const requestId = response.headers.get("x-request-id") ?? undefined;

        if (response.status === 204) {
          return undefined as unknown as T;
        }

        const rawText = await response.text();

        if (!response.ok) {
          // Bounded retry for GET requests on 429 or 5xx
          if (!isMutation && (response.status === 429 || response.status >= 500) && attempt < maxAttempts) {
            const backoffMs = attempt * 500;
            await new Promise((res) => setTimeout(res, backoffMs));
            continue;
          }

          throw classifyNeonError(response.status, rawText, this._apiKey, requestId);
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch (jsonErr) {
          throw new NeonApiError(
            `Failed to parse Neon API JSON response: ${jsonErr instanceof Error ? jsonErr.message : String(jsonErr)}`,
            "NEON_API_ERROR",
            { statusCode: response.status, requestId }
          );
        }

        return parsed as T;
      } catch (err: unknown) {
        clearTimeout(timeoutHandle);

        if (err instanceof NeonApiError || err instanceof LaunchFlowError) {
          throw err;
        }

        const isAbort =
          err instanceof Error &&
          (err.name === "AbortError" || err.message.toLowerCase().includes("abort") || err.message.toLowerCase().includes("timeout"));

        const sanitizedErr = redactNeonApiKey(
          err instanceof Error ? err.message : String(err),
          this._apiKey
        );

        if (isMutation) {
          // Mutation failed mid-flight or timed out: enter UNCERTAIN_REMOTE_STATE
          throw new NeonApiError(
            `[NEON_UNCERTAIN_REMOTE_STATE] Remote mutation request timed out or network disconnected during execution: ${sanitizedErr}. State is uncertain.`,
            "NEON_UNCERTAIN_REMOTE_STATE",
            {
              recoverySuggestion: "Do not repeat the operation automatically. Reconcile remote resources before proceeding."
            }
          );
        }

        if (attempt < maxAttempts) {
          const backoffMs = attempt * 500;
          await new Promise((res) => setTimeout(res, backoffMs));
          continue;
        }

        throw new NeonApiError(
          `Neon network request failed: ${isAbort ? "Request timed out" : sanitizedErr}`,
          "NEON_NETWORK_ERROR",
          {
            recoverySuggestion: "Check internet connection and verify Neon status."
          }
        );
      }
    }

    throw new NeonApiError("Request exceeded maximum attempts", "NEON_NETWORK_ERROR");
  }

  // ==========================================================================
  // Public Neon API Operations
  // ==========================================================================

  public async getMe(): Promise<NeonUserMeResponse> {
    return this._request<NeonUserMeResponse>("/users/me", { method: "GET" });
  }

  public async listRegions(orgId?: string): Promise<NeonRegionsResponse> {
    return this._request<NeonRegionsResponse>("/regions", {
      method: "GET",
      queryParams: { org_id: orgId }
    });
  }

  public async listProjects(cursor?: string, limit?: number, orgId?: string): Promise<NeonProjectsListResponse> {
    return this._request<NeonProjectsListResponse>("/projects", {
      method: "GET",
      queryParams: { cursor, limit, org_id: orgId }
    });
  }

  public async getProject(projectId: string): Promise<NeonProjectResponse> {
    if (!projectId || projectId.trim().length === 0) {
      throw new LaunchFlowError("projectId is required", "NEON_VALIDATION_FAILED");
    }
    return this._request<NeonProjectResponse>(`/projects/${encodeURIComponent(projectId.trim())}`, {
      method: "GET"
    });
  }

  public async createProject(input: NeonCreateProjectInput): Promise<NeonProjectCreateResponse> {
    if (!input.region_id || input.region_id.trim().length === 0) {
      throw new LaunchFlowError("region_id is mandatory when creating a Neon project", "NEON_VALIDATION_FAILED");
    }

    const payload: {
      project: {
        name?: string;
        region_id: string;
        pg_version?: number;
        org_id?: string;
        autoscaling_limit_min_cu?: number;
        autoscaling_limit_max_cu?: number;
        suspend_timeout_seconds?: number;
      };
    } = {
      project: {
        region_id: input.region_id.trim(),
        ...(input.name ? { name: input.name.trim() } : {}),
        ...(input.pg_version ? { pg_version: input.pg_version } : {}),
        ...(input.org_id ? { org_id: input.org_id.trim() } : {}),
        ...(input.autoscaling_limit_min_cu !== undefined ? { autoscaling_limit_min_cu: input.autoscaling_limit_min_cu } : {}),
        ...(input.autoscaling_limit_max_cu !== undefined ? { autoscaling_limit_max_cu: input.autoscaling_limit_max_cu } : {}),
        ...(input.suspend_timeout_seconds !== undefined ? { suspend_timeout_seconds: input.suspend_timeout_seconds } : {})
      }
    };

    return this._request<NeonProjectCreateResponse>("/projects", {
      method: "POST",
      body: payload,
      isMutation: true
    });
  }

  public async listBranches(projectId: string): Promise<NeonBranchesListResponse> {
    if (!projectId) throw new LaunchFlowError("projectId is required", "NEON_VALIDATION_FAILED");
    return this._request<NeonBranchesListResponse>(`/projects/${encodeURIComponent(projectId)}/branches`, {
      method: "GET"
    });
  }

  public async getBranch(projectId: string, branchId: string): Promise<NeonBranchResponse> {
    if (!projectId || !branchId) throw new LaunchFlowError("projectId and branchId are required", "NEON_VALIDATION_FAILED");
    return this._request<NeonBranchResponse>(
      `/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}`,
      { method: "GET" }
    );
  }

  public async createBranch(projectId: string, input: NeonCreateBranchInput): Promise<NeonBranchResponse> {
    if (!projectId) throw new LaunchFlowError("projectId is required", "NEON_VALIDATION_FAILED");

    const payload = {
      branch: {
        ...(input.name ? { name: input.name.trim() } : {}),
        ...(input.parent_id ? { parent_id: input.parent_id.trim() } : {}),
        ...(input.parent_timestamp ? { parent_timestamp: input.parent_timestamp } : {}),
        ...(input.parent_lsn ? { parent_lsn: input.parent_lsn } : {})
      }
    };

    return this._request<NeonBranchResponse>(`/projects/${encodeURIComponent(projectId)}/branches`, {
      method: "POST",
      body: payload,
      isMutation: true
    });
  }

  public async listDatabases(projectId: string, branchId: string): Promise<NeonDatabasesListResponse> {
    if (!projectId || !branchId) throw new LaunchFlowError("projectId and branchId are required", "NEON_VALIDATION_FAILED");
    return this._request<NeonDatabasesListResponse>(
      `/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}/databases`,
      { method: "GET" }
    );
  }

  public async createDatabase(
    projectId: string,
    branchId: string,
    input: NeonCreateDatabaseInput
  ): Promise<NeonDatabaseResponse> {
    if (!projectId || !branchId || !input.name || !input.owner_name) {
      throw new LaunchFlowError("projectId, branchId, database name, and owner_name are required", "NEON_VALIDATION_FAILED");
    }

    return this._request<NeonDatabaseResponse>(
      `/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}/databases`,
      {
        method: "POST",
        body: { database: { name: input.name.trim(), owner_name: input.owner_name.trim() } },
        isMutation: true
      }
    );
  }

  public async listRoles(projectId: string, branchId: string): Promise<NeonRolesListResponse> {
    if (!projectId || !branchId) throw new LaunchFlowError("projectId and branchId are required", "NEON_VALIDATION_FAILED");
    return this._request<NeonRolesListResponse>(
      `/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}/roles`,
      { method: "GET" }
    );
  }

  public async createRole(
    projectId: string,
    branchId: string,
    input: NeonCreateRoleInput
  ): Promise<NeonRoleCreateResponse> {
    if (!projectId || !branchId || !input.name) {
      throw new LaunchFlowError("projectId, branchId, and role name are required", "NEON_VALIDATION_FAILED");
    }

    return this._request<NeonRoleCreateResponse>(
      `/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}/roles`,
      {
        method: "POST",
        body: { role: { name: input.name.trim() } },
        isMutation: true
      }
    );
  }

  public async resetRolePassword(
    projectId: string,
    branchId: string,
    roleName: string
  ): Promise<NeonRoleCreateResponse> {
    if (!projectId || !branchId || !roleName) {
      throw new LaunchFlowError("projectId, branchId, and roleName are required", "NEON_VALIDATION_FAILED");
    }

    return this._request<NeonRoleCreateResponse>(
      `/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}/roles/${encodeURIComponent(roleName)}/reset_password`,
      {
        method: "POST",
        isMutation: true
      }
    );
  }

  public async listEndpoints(projectId: string): Promise<NeonEndpointsListResponse> {
    if (!projectId) throw new LaunchFlowError("projectId is required", "NEON_VALIDATION_FAILED");
    return this._request<NeonEndpointsListResponse>(`/projects/${encodeURIComponent(projectId)}/endpoints`, {
      method: "GET"
    });
  }

  public async getConnectionUri(
    projectId: string,
    params: {
      readonly database_name: string;
      readonly role_name: string;
      readonly branch_id?: string | undefined;
      readonly endpoint_id?: string | undefined;
      readonly pooled?: boolean | undefined;
    }
  ): Promise<NeonConnectionUriResponse> {
    if (!projectId || !params.database_name || !params.role_name) {
      throw new LaunchFlowError("projectId, database_name, and role_name are required", "NEON_VALIDATION_FAILED");
    }

    return this._request<NeonConnectionUriResponse>(
      `/projects/${encodeURIComponent(projectId)}/connection_uri`,
      {
        method: "GET",
        queryParams: {
          database_name: params.database_name,
          role_name: params.role_name,
          branch_id: params.branch_id,
          endpoint_id: params.endpoint_id,
          pooled: params.pooled
        }
      }
    );
  }
}
