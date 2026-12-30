import {
  LaunchFlowError,
  type HostingEnvironmentTarget,
  type HostingEnvVarType,
  type SanitizedHostingEnvVarMetadata
} from "@launchflow/core";
import {
  assertValidHostingEnvResponse,
  parseWhitelistedHostingError,
  sanitizeHostingEnvMetadataList
} from "@launchflow/setup-engine";
import type {
  VercelAddEnvInput,
  VercelCreateProjectInput,
  VercelGitLink,
  VercelProjectDetails,
  VercelProjectSummary,
  VercelSetupClientInterface,
  VercelTeamResponse,
  VercelUpdateProjectInput,
  VercelUserResponse
} from "./types.js";

export interface VercelSetupRestClientOptions {
  readonly token: string;
  readonly teamId?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchFn?: typeof fetch | undefined;
}

export const parseVercelTargets = (item: Record<string, unknown>): readonly HostingEnvironmentTarget[] => {
  const t = item["target"];
  if (Array.isArray(t)) {
    return t.filter((x): x is HostingEnvironmentTarget =>
      x === "production" || x === "preview" || x === "development"
    );
  }
  if (typeof t === "string") {
    if (t === "production" || t === "preview" || t === "development") {
      return [t];
    }
  }
  return ["production", "preview", "development"];
};

export const parseVercelType = (item: Record<string, unknown>): HostingEnvVarType => {
  const t = typeof item["type"] === "string" ? item["type"].toLowerCase() : "encrypted";
  if (t === "plain") return "plain";
  if (t === "secret") return "secret";
  if (t === "sensitive") return "sensitive";
  return "encrypted";
};

export class VercelSetupRestClient implements VercelSetupClientInterface {
  private readonly _token: string;
  private readonly _teamId: string | undefined;
  private readonly _baseUrl: string;
  private readonly _timeoutMs: number;
  private readonly _fetch: typeof fetch;

  constructor(options: VercelSetupRestClientOptions) {
    if (!options.token || options.token.trim().length === 0) {
      throw new LaunchFlowError(
        "Vercel token is required but was empty or missing.",
        "VERCEL_TOKEN_MISSING",
        "Set VERCEL_TOKEN in your environment or credential broker."
      );
    }

    this._token = options.token.trim();
    this._teamId = options.teamId?.trim() || undefined;
    this._baseUrl = (options.baseUrl ?? "https://api.vercel.com").replace(/\/+$/, "");
    this._timeoutMs = options.timeoutMs ?? 15000;
    this._fetch = options.fetchFn ?? globalThis.fetch;
  }

  public get teamId(): string | undefined {
    return this._teamId;
  }

  private _buildUrl(endpoint: string, extraParams: Record<string, string> = {}): string {
    const cleanEndpoint = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
    const url = new URL(`${this._baseUrl}${cleanEndpoint}`);

    if (this._teamId) {
      url.searchParams.set("teamId", this._teamId);
    }

    for (const [key, value] of Object.entries(extraParams)) {
      if (value !== undefined && value !== null) {
        url.searchParams.set(key, value);
      }
    }

    return url.toString();
  }

  private async _request<T>(
    endpoint: string,
    options: {
      readonly method?: "GET" | "POST" | "PATCH" | "DELETE" | undefined;
      readonly body?: unknown | undefined;
      readonly queryParams?: Record<string, string> | undefined;
      readonly isIdempotent?: boolean | undefined;
    } = {}
  ): Promise<T> {
    const method = options.method ?? "GET";
    const url = this._buildUrl(endpoint, options.queryParams);

    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), this._timeoutMs);

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this._token}`,
      Accept: "application/json"
    };

    let bodyStr: string | undefined = undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      bodyStr = JSON.stringify(options.body);
    }

    try {
      const requestInit: RequestInit = {
        method,
        headers,
        signal: controller.signal,
        ...(bodyStr !== undefined ? { body: bodyStr } : {})
      };

      const response = await this._fetch(url, requestInit);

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

        const sanitized = parseWhitelistedHostingError(response.status, rawErrorText);
        throw new LaunchFlowError(
          `Vercel API error [${sanitized.code}]: ${sanitized.safeMessage}`,
          `VERCEL_API_${sanitized.code}`,
          "Check configuration and permissions."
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
          "Vercel API returned invalid or unparseable JSON response.",
          "VERCEL_RESPONSE_MALFORMED",
          "The remote endpoint did not return valid JSON."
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
          `Vercel request to ${method} ${endpoint} timed out after ${this._timeoutMs}ms.`,
          "VERCEL_TIMEOUT",
          "Check network connectivity or increase request timeout."
        );
      }

      const rawMsg = err instanceof Error ? err.message : String(err);
      // Ensure raw tokens never leak into network error messages
      const safeMsg = rawMsg.replace(new RegExp(this._token, "g"), "[REDACTED_TOKEN]");

      throw new LaunchFlowError(
        `Vercel network request failed: ${safeMsg}`,
        "VERCEL_NETWORK_ERROR",
        "Verify network connectivity and proxy settings."
      );
    }
  }

  /**
   * 1. Authentication & Account Discovery
   * GET /v2/user
   */
  public async getAuthenticatedUser(): Promise<VercelUserResponse> {
    const raw = await this._request<{ readonly user?: { readonly id?: string; readonly username?: string; readonly email?: string; readonly name?: string | null } }>(
      "/v2/user"
    );

    const user = raw?.user;
    if (!user || typeof user.id !== "string" || typeof user.username !== "string") {
      throw new LaunchFlowError(
        "Vercel /v2/user returned malformed user object.",
        "VERCEL_RESPONSE_MALFORMED"
      );
    }

    return {
      id: user.id,
      username: user.username,
      email: typeof user.email === "string" ? user.email : "",
      name: user.name ?? null
    };
  }

  /**
   * 2. Teams Discovery
   * GET /v2/teams
   */
  public async listTeams(): Promise<readonly VercelTeamResponse[]> {
    const raw = await this._request<{ readonly teams?: Array<Record<string, unknown>> }>(
      "/v2/teams"
    );

    if (!raw || !Array.isArray(raw.teams)) {
      return [];
    }

    const teams: VercelTeamResponse[] = [];
    for (const t of raw.teams) {
      if (typeof t["id"] === "string" && typeof t["slug"] === "string" && typeof t["name"] === "string") {
        const membership = t["membership"] && typeof t["membership"] === "object"
          ? { role: String((t["membership"] as Record<string, unknown>)["role"] ?? "") }
          : undefined;

        teams.push({
          id: t["id"],
          slug: t["slug"],
          name: t["name"],
          membership
        });
      }
    }

    return teams;
  }

  /**
   * 3. Projects Discovery
   * GET /v9/projects
   */
  public async listProjects(): Promise<readonly VercelProjectSummary[]> {
    const raw = await this._request<{ readonly projects?: Array<Record<string, unknown>> }>(
      "/v9/projects"
    );

    if (!raw || !Array.isArray(raw.projects)) {
      return [];
    }

    const projects: VercelProjectSummary[] = [];
    for (const p of raw.projects) {
      if (typeof p["id"] === "string" && typeof p["name"] === "string") {
        let link: VercelGitLink | null = null;
        if (p["link"] && typeof p["link"] === "object") {
          const l = p["link"] as Record<string, unknown>;
          link = {
            type: String(l["type"] ?? "github"),
            repo: typeof l["repo"] === "string" ? l["repo"] : undefined,
            org: typeof l["org"] === "string" ? l["org"] : undefined,
            repoId: typeof l["repoId"] === "number" || typeof l["repoId"] === "string" ? l["repoId"] : undefined
          };
        }

        projects.push({
          id: p["id"],
          name: p["name"],
          accountId: typeof p["accountId"] === "string" ? p["accountId"] : "",
          createdAt: typeof p["createdAt"] === "number" ? p["createdAt"] : Date.now(),
          updatedAt: typeof p["updatedAt"] === "number" ? p["updatedAt"] : Date.now(),
          framework: typeof p["framework"] === "string" ? p["framework"] : null,
          link
        });
      }
    }

    return projects;
  }

  /**
   * 4. Single Project Inspection
   * GET /v9/projects/{projectIdOrName}
   */
  public async getProject(projectIdOrName: string): Promise<VercelProjectDetails | null> {
    if (!projectIdOrName || projectIdOrName.trim().length === 0) {
      return null;
    }

    try {
      const p = await this._request<Record<string, unknown>>(
        `/v9/projects/${encodeURIComponent(projectIdOrName.trim())}`
      );

      if (!p || typeof p["id"] !== "string" || typeof p["name"] !== "string") {
        return null;
      }

      let link: VercelGitLink | null = null;
      if (p["link"] && typeof p["link"] === "object") {
        const l = p["link"] as Record<string, unknown>;
        link = {
          type: String(l["type"] ?? "github"),
          repo: typeof l["repo"] === "string" ? l["repo"] : undefined,
          org: typeof l["org"] === "string" ? l["org"] : undefined,
          repoId: typeof l["repoId"] === "number" || typeof l["repoId"] === "string" ? l["repoId"] : undefined
        };
      }

      return {
        id: p["id"],
        name: p["name"],
        accountId: typeof p["accountId"] === "string" ? p["accountId"] : "",
        createdAt: typeof p["createdAt"] === "number" ? p["createdAt"] : Date.now(),
        updatedAt: typeof p["updatedAt"] === "number" ? p["updatedAt"] : Date.now(),
        framework: typeof p["framework"] === "string" ? p["framework"] : null,
        buildCommand: typeof p["buildCommand"] === "string" ? p["buildCommand"] : null,
        outputDirectory: typeof p["outputDirectory"] === "string" ? p["outputDirectory"] : null,
        rootDirectory: typeof p["rootDirectory"] === "string" ? p["rootDirectory"] : null,
        installCommand: typeof p["installCommand"] === "string" ? p["installCommand"] : null,
        link
      };
    } catch (err: unknown) {
      if (err instanceof LaunchFlowError && err.code === "VERCEL_API_NOT_FOUND") {
        return null;
      }
      throw err;
    }
  }

  /**
   * 5. Create Remote Project
   * POST /v9/projects
   */
  public async createProject(input: VercelCreateProjectInput): Promise<VercelProjectDetails> {
    const payload: Record<string, unknown> = {
      name: input.name
    };

    if (input.framework) payload["framework"] = input.framework;
    if (input.buildCommand !== undefined) payload["buildCommand"] = input.buildCommand;
    if (input.outputDirectory !== undefined) payload["outputDirectory"] = input.outputDirectory;
    if (input.rootDirectory !== undefined) payload["rootDirectory"] = input.rootDirectory;
    if (input.gitRepository) {
      payload["gitRepository"] = input.gitRepository;
    }

    const res = await this._request<Record<string, unknown>>("/v9/projects", {
      method: "POST",
      body: payload
    });

    if (!res || typeof res["id"] !== "string" || typeof res["name"] !== "string") {
      throw new LaunchFlowError(
        "Vercel project creation returned unexpected response structure.",
        "VERCEL_RESPONSE_MALFORMED"
      );
    }

    return {
      id: res["id"],
      name: res["name"],
      accountId: typeof res["accountId"] === "string" ? res["accountId"] : "",
      createdAt: typeof res["createdAt"] === "number" ? res["createdAt"] : Date.now(),
      updatedAt: typeof res["updatedAt"] === "number" ? res["updatedAt"] : Date.now(),
      framework: typeof res["framework"] === "string" ? res["framework"] : null,
      buildCommand: typeof res["buildCommand"] === "string" ? res["buildCommand"] : null,
      outputDirectory: typeof res["outputDirectory"] === "string" ? res["outputDirectory"] : null,
      rootDirectory: typeof res["rootDirectory"] === "string" ? res["rootDirectory"] : null,
      installCommand: typeof res["installCommand"] === "string" ? res["installCommand"] : null,
      link: null
    };
  }

  /**
   * 6. Update Remote Project Settings / Build Config
   * PATCH /v9/projects/{id}
   */
  public async updateProject(
    projectId: string,
    input: VercelUpdateProjectInput
  ): Promise<VercelProjectDetails> {
    const payload: Record<string, unknown> = {};

    if (input.framework !== undefined) payload["framework"] = input.framework;
    if (input.buildCommand !== undefined) payload["buildCommand"] = input.buildCommand;
    if (input.outputDirectory !== undefined) payload["outputDirectory"] = input.outputDirectory;
    if (input.rootDirectory !== undefined) payload["rootDirectory"] = input.rootDirectory;
    if (input.installCommand !== undefined) payload["installCommand"] = input.installCommand;

    const res = await this._request<Record<string, unknown>>(
      `/v9/projects/${encodeURIComponent(projectId.trim())}`,
      {
        method: "PATCH",
        body: payload
      }
    );

    if (!res || typeof res["id"] !== "string" || typeof res["name"] !== "string") {
      throw new LaunchFlowError(
        "Vercel project update returned unexpected response structure.",
        "VERCEL_RESPONSE_MALFORMED"
      );
    }

    return {
      id: res["id"],
      name: res["name"],
      accountId: typeof res["accountId"] === "string" ? res["accountId"] : "",
      createdAt: typeof res["createdAt"] === "number" ? res["createdAt"] : Date.now(),
      updatedAt: typeof res["updatedAt"] === "number" ? res["updatedAt"] : Date.now(),
      framework: typeof res["framework"] === "string" ? res["framework"] : null,
      buildCommand: typeof res["buildCommand"] === "string" ? res["buildCommand"] : null,
      outputDirectory: typeof res["outputDirectory"] === "string" ? res["outputDirectory"] : null,
      rootDirectory: typeof res["rootDirectory"] === "string" ? res["rootDirectory"] : null,
      installCommand: typeof res["installCommand"] === "string" ? res["installCommand"] : null,
      link: null
    };
  }

  /**
   * 7. List Environment Variables (Sanitized Metadata Only)
   * GET /v9/projects/{id}/env
   * Fails closed via assertValidHostingEnvResponse and strips all plaintext values.
   */
  public async listEnvVars(projectId: string): Promise<readonly SanitizedHostingEnvVarMetadata[]> {
    const raw = await this._request<unknown>(
      `/v9/projects/${encodeURIComponent(projectId.trim())}/env`
    );

    // Fail closed on malformed response payloads
    assertValidHostingEnvResponse(raw, "envs");

    const envsList = (raw as { readonly envs: readonly Record<string, unknown>[] }).envs;
    return sanitizeHostingEnvMetadataList(envsList, parseVercelTargets, parseVercelType);
  }

  /**
   * 8. Add Environment Variable
   * POST /v10/projects/{id}/env
   */
  public async addEnvVar(
    projectId: string,
    input: VercelAddEnvInput
  ): Promise<SanitizedHostingEnvVarMetadata> {
    const payload = [
      {
        key: input.key,
        value: input.value,
        type: input.type,
        target: input.target
      }
    ];

    const raw = await this._request<Record<string, unknown> | readonly Record<string, unknown>[]>(
      `/v10/projects/${encodeURIComponent(projectId.trim())}/env`,
      {
        method: "POST",
        body: payload
      }
    );

    // Vercel /v10 returns array or single object
    const created = Array.isArray(raw)
      ? (raw[0] as Record<string, unknown>)
      : (raw && typeof raw === "object" && "created" in (raw as Record<string, unknown>)
          ? ((raw as Record<string, unknown>)["created"] as Record<string, unknown>)
          : (raw as Record<string, unknown>));

    if (!created || typeof created["id"] !== "string" || typeof created["key"] !== "string") {
      throw new LaunchFlowError(
        "Vercel add environment variable returned malformed response.",
        "VERCEL_RESPONSE_MALFORMED"
      );
    }

    const sanitizedList = sanitizeHostingEnvMetadataList([created], parseVercelTargets, parseVercelType);
    const first = sanitizedList[0];
    if (!first) {
      throw new LaunchFlowError(
        "Failed to sanitize created environment variable metadata.",
        "VERCEL_RESPONSE_MALFORMED"
      );
    }

    return first;
  }

  /**
   * 9. Update Existing Environment Variable
   * PATCH /v9/projects/{id}/env/{envId}
   */
  public async updateEnvVar(
    projectId: string,
    envId: string,
    input: Partial<VercelAddEnvInput>
  ): Promise<SanitizedHostingEnvVarMetadata> {
    const payload: Record<string, unknown> = {};
    if (input.value !== undefined) payload["value"] = input.value;
    if (input.target !== undefined) payload["target"] = input.target;
    if (input.type !== undefined) payload["type"] = input.type;

    const res = await this._request<Record<string, unknown>>(
      `/v9/projects/${encodeURIComponent(projectId.trim())}/env/${encodeURIComponent(envId.trim())}`,
      {
        method: "PATCH",
        body: payload
      }
    );

    if (!res || typeof res["id"] !== "string" || typeof res["key"] !== "string") {
      throw new LaunchFlowError(
        "Vercel update environment variable returned malformed response.",
        "VERCEL_RESPONSE_MALFORMED"
      );
    }

    const sanitizedList = sanitizeHostingEnvMetadataList([res], parseVercelTargets, parseVercelType);
    const first = sanitizedList[0];
    if (!first) {
      throw new LaunchFlowError(
        "Failed to sanitize updated environment variable metadata.",
        "VERCEL_RESPONSE_MALFORMED"
      );
    }

    return first;
  }

  /**
   * 10. Delete Environment Variable
   * DELETE /v9/projects/{id}/env/{envId}
   */
  public async deleteEnvVar(projectId: string, envId: string): Promise<void> {
    await this._request<void>(
      `/v9/projects/${encodeURIComponent(projectId.trim())}/env/${encodeURIComponent(envId.trim())}`,
      {
        method: "DELETE"
      }
    );
  }

  /**
   * 11. Link GitHub Repository
   * POST /v9/projects/{id}/link
   */
  public async linkGitRepo(
    projectId: string,
    link: { readonly type: "github"; readonly repo: string }
  ): Promise<VercelGitLink> {
    const payload = {
      type: "github",
      repo: link.repo
    };

    const res = await this._request<Record<string, unknown>>(
      `/v9/projects/${encodeURIComponent(projectId.trim())}/link`,
      {
        method: "POST",
        body: payload
      }
    );

    return {
      type: "github",
      repo: typeof res?.["repo"] === "string" ? (res["repo"] as string) : link.repo,
      org: typeof res?.["org"] === "string" ? (res["org"] as string) : undefined,
      repoId: typeof res?.["repoId"] === "number" || typeof res?.["repoId"] === "string" ? res["repoId"] : undefined
    };
  }

  /**
   * 12. Unlink Git Repository
   * DELETE /v9/projects/{id}/link
   */
  public async unlinkGitRepo(projectId: string): Promise<void> {
    await this._request<void>(
      `/v9/projects/${encodeURIComponent(projectId.trim())}/link`,
      {
        method: "DELETE"
      }
    );
  }
}
