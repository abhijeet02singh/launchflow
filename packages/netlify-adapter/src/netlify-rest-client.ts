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
  NetlifyAccountResponse,
  NetlifyAddEnvInput,
  NetlifyCreateSiteInput,
  NetlifyGitRepo,
  NetlifyRawEnvVar,
  NetlifySetupClientInterface,
  NetlifySiteDetails,
  NetlifySiteSummary,
  NetlifyUpdateSiteInput,
  NetlifyUserResponse
} from "./types.js";

export interface NetlifySetupRestClientOptions {
  readonly token: string;
  readonly accountId?: string | undefined;
  readonly accountSlug?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchFn?: typeof fetch | undefined;
}

export const mapNetlifyContextToTarget = (context: string): readonly HostingEnvironmentTarget[] => {
  switch (context) {
    case "production":
      return ["production"];
    case "deploy-preview":
    case "branch-deploy":
      return ["preview"];
    case "dev":
    case "development":
      return ["development"];
    case "all":
    default:
      return ["production", "preview", "development"];
  }
};

export const mapTargetToNetlifyContext = (
  target?: HostingEnvironmentTarget | "all" | "deploy-preview" | "dev"
): "all" | "production" | "deploy-preview" | "dev" => {
  switch (target) {
    case "production":
      return "production";
    case "preview":
    case "deploy-preview":
      return "deploy-preview";
    case "development":
    case "dev":
      return "dev";
    case "all":
    default:
      return "all";
  }
};

export type Netlify404Classification =
  | "endpoint_unsupported"
  | "site_not_found"
  | "account_not_found"
  | "ambiguous_not_found";

/**
 * Distinguishes an explicitly recognized unsupported-endpoint response from
 * site-not-found, account-not-found, and ambiguous 404 responses.
 * Fallback to legacy endpoints must ONLY occur when endpoint_unsupported is reliably established.
 */
export function classifyNetlify404(rawErrorText: string): Netlify404Classification {
  if (!rawErrorText || rawErrorText.trim().length === 0) {
    return "ambiguous_not_found";
  }

  const lower = rawErrorText.toLowerCase();

  // 1. Missing Site indicators
  if (
    lower.includes("site not found") ||
    lower.includes("site does not exist") ||
    lower.includes("site_not_found") ||
    lower.includes('"site": "not found"') ||
    lower.includes("could not find site")
  ) {
    return "site_not_found";
  }

  // 2. Missing Account / Team indicators
  if (
    lower.includes("account not found") ||
    lower.includes("team not found") ||
    lower.includes("account_not_found") ||
    lower.includes("team_not_found") ||
    lower.includes('"account": "not found"') ||
    lower.includes("could not find account")
  ) {
    return "account_not_found";
  }

  // 3. Reliable endpoint unsupported indicators:
  // Route not found, endpoint not found, cannot GET/POST/PATCH/DELETE /api/v1/accounts/.../env,
  // or feature not enabled/supported on this tier
  if (
    lower.includes("route not found") ||
    lower.includes("endpoint not found") ||
    lower.includes("endpoint_not_found") ||
    lower.includes("unsupported_endpoint") ||
    lower.includes("cannot get /api/v1/accounts") ||
    lower.includes("cannot post /api/v1/accounts") ||
    lower.includes("cannot patch /api/v1/accounts") ||
    lower.includes("cannot delete /api/v1/accounts") ||
    lower.includes("method not allowed on route") ||
    lower.includes("feature_not_available") ||
    lower.includes("env endpoint unsupported")
  ) {
    return "endpoint_unsupported";
  }

  // 4. Ambiguous (e.g. generic {"message": "Not Found"}, {"error": "Not Found"}, or permission ambiguity)
  return "ambiguous_not_found";
}

export class NetlifySetupRestClient implements NetlifySetupClientInterface {
  private readonly _token: string;
  private readonly _accountId: string | undefined;
  private readonly _accountSlug: string | undefined;
  private readonly _baseUrl: string;
  private readonly _timeoutMs: number;
  private readonly _fetch: typeof fetch;

  constructor(options: NetlifySetupRestClientOptions) {
    if (!options.token || options.token.trim().length === 0) {
      throw new LaunchFlowError(
        "Netlify token is required but was empty or missing.",
        "NETLIFY_TOKEN_MISSING",
        "Set NETLIFY_AUTH_TOKEN in your environment or credential broker."
      );
    }

    this._token = options.token.trim();
    this._accountId = options.accountId?.trim() || undefined;
    this._accountSlug = options.accountSlug?.trim() || undefined;
    this._baseUrl = (options.baseUrl ?? "https://api.netlify.com").replace(/\/+$/, "");
    this._timeoutMs = options.timeoutMs ?? 15000;
    this._fetch = options.fetchFn ?? globalThis.fetch;
  }

  public get accountId(): string | undefined {
    return this._accountId;
  }

  public get accountSlug(): string | undefined {
    return this._accountSlug;
  }

  private _buildUrl(endpoint: string, extraParams: Record<string, string> = {}): string {
    const cleanEndpoint = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
    const url = new URL(`${this._baseUrl}${cleanEndpoint}`);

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
      readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | undefined;
      readonly body?: unknown | undefined;
      readonly queryParams?: Record<string, string> | undefined;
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

        if (response.status === 404) {
          const classification = classifyNetlify404(rawErrorText);
          if (classification === "endpoint_unsupported") {
            throw new LaunchFlowError(
              "Netlify API error [ENDPOINT_UNSUPPORTED]: The requested account-level environment endpoint is not supported on this account or tier.",
              "NETLIFY_API_ENDPOINT_UNSUPPORTED",
              "Endpoint unsupported. Check account tier or fallback to site-scoped endpoint."
            );
          }
          if (classification === "site_not_found") {
            throw new LaunchFlowError(
              "Netlify API error [SITE_NOT_FOUND]: The requested Netlify site was not found.",
              "NETLIFY_API_NOT_FOUND",
              "Verify the site ID or site name in Netlify."
            );
          }
          if (classification === "account_not_found") {
            throw new LaunchFlowError(
              "Netlify API error [ACCOUNT_NOT_FOUND]: The requested Netlify account was not found.",
              "NETLIFY_API_NOT_FOUND",
              "Verify the account ID or account slug in Netlify."
            );
          }
          // ambiguous_not_found
          throw new LaunchFlowError(
            "Netlify API error [NOT_FOUND]: Target hosting resource does not exist on provider or was ambiguous.",
            "NETLIFY_API_NOT_FOUND",
            "Verify configuration and resource accessibility."
          );
        }

        const sanitized = parseWhitelistedHostingError(response.status, rawErrorText);
        throw new LaunchFlowError(
          `Netlify API error [${sanitized.code}]: ${sanitized.safeMessage}`,
          `NETLIFY_API_${sanitized.code}`,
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
          "Netlify API returned invalid or unparseable JSON response.",
          "NETLIFY_RESPONSE_MALFORMED",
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
          `Netlify request to ${method} ${endpoint} timed out after ${this._timeoutMs}ms.`,
          "NETLIFY_TIMEOUT",
          "Check network connectivity or increase request timeout."
        );
      }

      const rawMsg = err instanceof Error ? err.message : String(err);
      // Redact auth token from error messages
      const safeMsg = rawMsg.replace(new RegExp(this._token, "g"), "[REDACTED_TOKEN]");

      throw new LaunchFlowError(
        `Netlify network request failed: ${safeMsg}`,
        "NETLIFY_NETWORK_ERROR",
        "Verify network connectivity and proxy settings."
      );
    }
  }

  /**
   * 1. Authentication & Account Discovery
   */
  public async getAuthenticatedUser(): Promise<NetlifyUserResponse> {
    const raw = await this._request<Record<string, unknown>>("/api/v1/user");
    if (!raw || typeof raw !== "object" || typeof raw["id"] !== "string") {
      throw new LaunchFlowError(
        "Netlify user endpoint returned an invalid response structure.",
        "NETLIFY_INVALID_USER_RESPONSE"
      );
    }

    return {
      id: raw["id"],
      email: typeof raw["email"] === "string" ? raw["email"] : undefined,
      full_name: typeof raw["full_name"] === "string" ? raw["full_name"] : undefined,
      slug: typeof raw["slug"] === "string" ? raw["slug"] : undefined
    };
  }

  public async listAccounts(): Promise<readonly NetlifyAccountResponse[]> {
    const raw = await this._request<unknown>("/api/v1/accounts");
    if (!Array.isArray(raw)) {
      throw new LaunchFlowError(
        "Netlify accounts endpoint did not return a list.",
        "NETLIFY_INVALID_ACCOUNTS_RESPONSE"
      );
    }

    return raw.map((item: Record<string, unknown>) => ({
      id: String(item["id"] ?? ""),
      name: String(item["name"] ?? ""),
      slug: String(item["slug"] ?? ""),
      type: typeof item["type"] === "string" ? item["type"] : undefined,
      roles_allowed: Array.isArray(item["roles_allowed"])
        ? (item["roles_allowed"] as string[])
        : undefined,
      default_account: Boolean(item["default_account"])
    }));
  }

  /**
   * 2. Site Discovery & Details
   */
  public async listSites(accountIdOrSlug?: string): Promise<readonly NetlifySiteSummary[]> {
    const targetAccount = accountIdOrSlug ?? this._accountSlug ?? this._accountId;
    const endpoint = targetAccount ? `/api/v1/${targetAccount}/sites` : "/api/v1/sites";
    const raw = await this._request<unknown>(endpoint);

    if (!Array.isArray(raw)) {
      throw new LaunchFlowError(
        "Netlify list sites endpoint did not return an array.",
        "NETLIFY_INVALID_SITES_RESPONSE"
      );
    }

    return raw.map((s: Record<string, unknown>) => this._mapSiteSummary(s));
  }

  public async getSite(siteId: string): Promise<NetlifySiteDetails | null> {
    if (!siteId || siteId.trim().length === 0) {
      throw new LaunchFlowError("siteId cannot be empty", "NETLIFY_SITE_ID_EMPTY");
    }

    try {
      const raw = await this._request<Record<string, unknown>>(`/api/v1/sites/${encodeURIComponent(siteId.trim())}`);
      if (!raw || typeof raw !== "object" || !raw["id"]) {
        return null;
      }
      return this._mapSiteDetails(raw);
    } catch (err: unknown) {
      if (err instanceof LaunchFlowError && err.code === "NETLIFY_API_NOT_FOUND") {
        return null;
      }
      throw err;
    }
  }

  /**
   * 3. Site Creation
   */
  public async createSite(
    input: NetlifyCreateSiteInput,
    accountSlug?: string
  ): Promise<NetlifySiteDetails> {
    const targetAccount = accountSlug ?? this._accountSlug ?? this._accountId;
    const endpoint = targetAccount ? `/api/v1/${targetAccount}/sites` : "/api/v1/sites";

    const payload: Record<string, unknown> = {};
    if (input.name) payload["name"] = input.name;
    if (input.custom_domain) payload["custom_domain"] = input.custom_domain;
    if (input.build_settings) payload["build_settings"] = input.build_settings;
    if (input.repo) payload["repo"] = input.repo;

    const raw = await this._request<Record<string, unknown>>(endpoint, {
      method: "POST",
      body: payload
    });

    return this._mapSiteDetails(raw);
  }

  /**
   * 4. Site Update & Configuration
   */
  public async updateSite(
    siteId: string,
    input: NetlifyUpdateSiteInput
  ): Promise<NetlifySiteDetails> {
    if (!siteId || siteId.trim().length === 0) {
      throw new LaunchFlowError("siteId cannot be empty", "NETLIFY_SITE_ID_EMPTY");
    }

    const payload: Record<string, unknown> = {};
    if (input.name !== undefined) payload["name"] = input.name;
    if (input.build_settings !== undefined) payload["build_settings"] = input.build_settings;
    if (input.repo !== undefined) payload["repo"] = input.repo;

    const raw = await this._request<Record<string, unknown>>(
      `/api/v1/sites/${encodeURIComponent(siteId.trim())}`,
      {
        method: "PATCH",
        body: payload
      }
    );

    return this._mapSiteDetails(raw);
  }

  /**
   * 5. Site Deletion (Unlink / Cleanup)
   */
  public async deleteSite(siteId: string): Promise<void> {
    if (!siteId || siteId.trim().length === 0) {
      throw new LaunchFlowError("siteId cannot be empty", "NETLIFY_SITE_ID_EMPTY");
    }

    await this._request<void>(`/api/v1/sites/${encodeURIComponent(siteId.trim())}`, {
      method: "DELETE"
    });
  }

  /**
   * 6. Git Repository Linking
   */
  public async linkGitRepo(
    siteId: string,
    repo: { readonly provider: "github"; readonly repo_path: string; readonly repo_branch?: string | undefined }
  ): Promise<NetlifySiteDetails> {
    return this.updateSite(siteId, {
      repo: {
        provider: repo.provider,
        repo_path: repo.repo_path,
        repo_branch: repo.repo_branch ?? "main"
      }
    });
  }

  public async unlinkGitRepo(siteId: string): Promise<void> {
    await this.updateSite(siteId, {
      repo: null
    });
  }

  /**
   * 7. Environment Variables Management (Discovery, Add, Update, Delete)
   * Sanitized metadata output ONLY: values are NEVER exposed in metadata!
   */
  public async listEnvVars(
    siteId: string,
    accountId?: string
  ): Promise<readonly SanitizedHostingEnvVarMetadata[]> {
    if (!siteId || siteId.trim().length === 0) {
      throw new LaunchFlowError("siteId cannot be empty", "NETLIFY_SITE_ID_EMPTY");
    }

    const targetAccount = accountId ?? this._accountId;
    let endpoint: string;
    let queryParams: Record<string, string> | undefined = undefined;

    if (targetAccount) {
      endpoint = `/api/v1/accounts/${encodeURIComponent(targetAccount)}/env`;
      queryParams = { site_id: siteId.trim() };
    } else {
      endpoint = `/api/v1/sites/${encodeURIComponent(siteId.trim())}/env`;
    }

    let raw: unknown;
    try {
      raw = await this._request<unknown>(endpoint, { queryParams });
    } catch (err: unknown) {
      if (
        err instanceof LaunchFlowError &&
        err.code === "NETLIFY_API_ENDPOINT_UNSUPPORTED" &&
        targetAccount
      ) {
        // Fallback ONLY when endpoint incompatibility is established by reliable response evidence
        raw = await this._request<unknown>(`/api/v1/sites/${encodeURIComponent(siteId.trim())}/env`);
      } else {
        throw err;
      }
    }

    if (!Array.isArray(raw)) {
      return [];
    }

    return this._mapSanitizedEnvVars(raw);
  }

  public async addEnvVar(
    siteId: string,
    input: NetlifyAddEnvInput,
    accountId?: string
  ): Promise<SanitizedHostingEnvVarMetadata> {
    if (!siteId || siteId.trim().length === 0) {
      throw new LaunchFlowError("siteId cannot be empty", "NETLIFY_SITE_ID_EMPTY");
    }
    if (!input.key || input.key.trim().length === 0) {
      throw new LaunchFlowError("Variable key cannot be empty", "NETLIFY_ENV_KEY_EMPTY");
    }

    const targetAccount = accountId ?? this._accountId;
    const netlifyContext = mapTargetToNetlifyContext(input.context);

    const payload = [
      {
        key: input.key.trim(),
        scopes: input.scopes ?? ["builds", "functions", "runtime", "post_processing"],
        is_secret: input.isSecret ?? true,
        values: [
          {
            context: netlifyContext,
            value: input.value
          }
        ]
      }
    ];

    let endpoint: string;
    let queryParams: Record<string, string> | undefined = undefined;

    if (targetAccount) {
      endpoint = `/api/v1/accounts/${encodeURIComponent(targetAccount)}/env`;
      queryParams = { site_id: siteId.trim() };
    } else {
      endpoint = `/api/v1/sites/${encodeURIComponent(siteId.trim())}/env`;
    }

    let raw: unknown;
    try {
      raw = await this._request<unknown>(endpoint, {
        method: "POST",
        body: payload,
        queryParams
      });
    } catch (err: unknown) {
      if (
        err instanceof LaunchFlowError &&
        err.code === "NETLIFY_API_ENDPOINT_UNSUPPORTED" &&
        targetAccount
      ) {
        // Fallback ONLY when endpoint incompatibility is established by reliable response evidence
        raw = await this._request<unknown>(`/api/v1/sites/${encodeURIComponent(siteId.trim())}/env`, {
          method: "POST",
          body: payload
        });
      } else {
        throw err;
      }
    }

    const items = Array.isArray(raw) ? raw : [raw];
    const mapped = this._mapSanitizedEnvVars(items);
    const created = mapped.find((m) => m.key === input.key.trim());
    if (created) {
      return created;
    }

    return {
      id: input.key.trim(),
      key: input.key.trim(),
      targets: mapNetlifyContextToTarget(netlifyContext),
      type: input.isSecret ? "secret" : "plain",
      scopes: input.scopes ?? ["builds", "functions", "runtime", "post_processing"],
      updatedAt: Date.now()
    };
  }

  public async updateEnvVar(
    siteId: string,
    key: string,
    input: NetlifyAddEnvInput,
    accountId?: string
  ): Promise<SanitizedHostingEnvVarMetadata> {
    if (!siteId || siteId.trim().length === 0) {
      throw new LaunchFlowError("siteId cannot be empty", "NETLIFY_SITE_ID_EMPTY");
    }
    if (!key || key.trim().length === 0) {
      throw new LaunchFlowError("Variable key cannot be empty", "NETLIFY_ENV_KEY_EMPTY");
    }

    const targetAccount = accountId ?? this._accountId;
    const netlifyContext = mapTargetToNetlifyContext(input.context);

    const payload = {
      context: netlifyContext,
      value: input.value
    };

    let endpoint: string;
    let queryParams: Record<string, string> | undefined = undefined;

    if (targetAccount) {
      endpoint = `/api/v1/accounts/${encodeURIComponent(targetAccount)}/env/${encodeURIComponent(key.trim())}`;
      queryParams = { site_id: siteId.trim() };
    } else {
      endpoint = `/api/v1/sites/${encodeURIComponent(siteId.trim())}/env/${encodeURIComponent(key.trim())}`;
    }

    let raw: unknown;
    try {
      raw = await this._request<unknown>(endpoint, {
        method: "PATCH",
        body: payload,
        queryParams
      });
    } catch (err: unknown) {
      if (
        err instanceof LaunchFlowError &&
        err.code === "NETLIFY_API_ENDPOINT_UNSUPPORTED" &&
        targetAccount
      ) {
        // Fallback ONLY when endpoint incompatibility is established by reliable response evidence
        raw = await this._request<unknown>(
          `/api/v1/sites/${encodeURIComponent(siteId.trim())}/env/${encodeURIComponent(key.trim())}`,
          {
            method: "PATCH",
            body: payload
          }
        );
      } else {
        throw err;
      }
    }

    const items = Array.isArray(raw) ? raw : [raw];
    const mapped = this._mapSanitizedEnvVars(items);
    const updated = mapped.find((m) => m.key === key.trim());
    if (updated) {
      return updated;
    }

    return {
      id: key.trim(),
      key: key.trim(),
      targets: mapNetlifyContextToTarget(netlifyContext),
      type: input.isSecret ? "secret" : "plain",
      scopes: input.scopes ?? ["builds", "functions", "runtime", "post_processing"],
      updatedAt: Date.now()
    };
  }

  public async deleteEnvVar(
    siteId: string,
    key: string,
    accountId?: string
  ): Promise<void> {
    if (!siteId || siteId.trim().length === 0) {
      throw new LaunchFlowError("siteId cannot be empty", "NETLIFY_SITE_ID_EMPTY");
    }
    if (!key || key.trim().length === 0) {
      throw new LaunchFlowError("Variable key cannot be empty", "NETLIFY_ENV_KEY_EMPTY");
    }

    const targetAccount = accountId ?? this._accountId;
    let endpoint: string;
    let queryParams: Record<string, string> | undefined = undefined;

    if (targetAccount) {
      endpoint = `/api/v1/accounts/${encodeURIComponent(targetAccount)}/env/${encodeURIComponent(key.trim())}`;
      queryParams = { site_id: siteId.trim() };
    } else {
      endpoint = `/api/v1/sites/${encodeURIComponent(siteId.trim())}/env/${encodeURIComponent(key.trim())}`;
    }

    try {
      await this._request<void>(endpoint, {
        method: "DELETE",
        queryParams
      });
    } catch (err: unknown) {
      if (
        err instanceof LaunchFlowError &&
        err.code === "NETLIFY_API_ENDPOINT_UNSUPPORTED" &&
        targetAccount
      ) {
        // Fallback ONLY when endpoint incompatibility is established by reliable response evidence
        await this._request<void>(
          `/api/v1/sites/${encodeURIComponent(siteId.trim())}/env/${encodeURIComponent(key.trim())}`,
          {
            method: "DELETE"
          }
        );
      } else {
        throw err;
      }
    }
  }

  // --- Helpers ---

  private _mapSiteSummary(s: Record<string, unknown>): NetlifySiteSummary {
    const buildSettings = s["build_settings"] && typeof s["build_settings"] === "object"
      ? (s["build_settings"] as Record<string, unknown>)
      : undefined;

    const repo = s["repo"] && typeof s["repo"] === "object"
      ? (s["repo"] as Record<string, unknown>)
      : undefined;

    return {
      id: String(s["id"] ?? s["site_id"] ?? ""),
      name: String(s["name"] ?? ""),
      url: String(s["url"] ?? s["ssl_url"] ?? ""),
      admin_url: String(s["admin_url"] ?? ""),
      accountId: typeof s["account_id"] === "string" ? s["account_id"] : undefined,
      accountSlug: typeof s["account_slug"] === "string" ? s["account_slug"] : undefined,
      createdAt: s["created_at"] ? String(s["created_at"]) : undefined,
      updatedAt: s["updated_at"] ? String(s["updated_at"]) : undefined,
      customDomain: typeof s["custom_domain"] === "string" ? s["custom_domain"] : undefined,
      buildSettings: buildSettings
        ? {
            cmd: typeof buildSettings["cmd"] === "string" ? buildSettings["cmd"] : null,
            dir: typeof buildSettings["dir"] === "string" ? buildSettings["dir"] : null,
            base: typeof buildSettings["base"] === "string" ? buildSettings["base"] : null,
            functions_dir:
              typeof buildSettings["functions_dir"] === "string" ? buildSettings["functions_dir"] : null
          }
        : null,
      repo: repo
        ? {
            provider: typeof repo["provider"] === "string" ? repo["provider"] : undefined,
            repo_path: typeof repo["repo_path"] === "string" ? repo["repo_path"] : undefined,
            repo_branch: typeof repo["repo_branch"] === "string" ? repo["repo_branch"] : undefined,
            id: typeof repo["id"] === "number" || typeof repo["id"] === "string" ? repo["id"] : undefined,
            deploy_key_id:
              typeof repo["deploy_key_id"] === "string" ? repo["deploy_key_id"] : undefined
          }
        : null
    };
  }

  private _mapSiteDetails(s: Record<string, unknown>): NetlifySiteDetails {
    const summary = this._mapSiteSummary(s);
    return {
      ...summary,
      plugins: Array.isArray(s["plugins"]) ? (s["plugins"] as unknown[]) : []
    };
  }

  private _mapSanitizedEnvVars(items: unknown[]): readonly SanitizedHostingEnvVarMetadata[] {
    const sanitized: SanitizedHostingEnvVarMetadata[] = [];

    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const raw = item as Record<string, unknown>;
      const key = typeof raw["key"] === "string" ? raw["key"] : "";
      if (!key) continue;

      const rawValues = Array.isArray(raw["values"]) ? raw["values"] : [];
      const targetSet = new Set<HostingEnvironmentTarget>();

      for (const val of rawValues) {
        if (!val || typeof val !== "object") continue;
        const v = val as Record<string, unknown>;
        const ctx = typeof v["context"] === "string" ? v["context"] : "all";
        for (const t of mapNetlifyContextToTarget(ctx)) {
          targetSet.add(t);
        }
      }

      const targets: readonly HostingEnvironmentTarget[] =
        targetSet.size > 0 ? Array.from(targetSet) : ["production", "preview", "development"];

      const isSecret = Boolean(raw["is_secret"]);
      const type: HostingEnvVarType = isSecret ? "secret" : "plain";
      const scopes = Array.isArray(raw["scopes"]) ? (raw["scopes"] as string[]) : undefined;
      const updatedAt = raw["updated_at"] ? String(raw["updated_at"]) : undefined;

      sanitized.push({
        id: key,
        key,
        targets,
        type,
        scopes,
        updatedAt
      });
    }

    return sanitized;
  }
}
