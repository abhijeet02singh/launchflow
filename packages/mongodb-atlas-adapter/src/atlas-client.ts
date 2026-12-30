/**
 * LaunchFlow Phase 2 — Milestone 2.5C.2: MongoDB Atlas REST Client
 *
 * Implements:
 * - OAuth 2.0 Service Account authentication with in-memory token caching and refresh.
 * - HTTP Digest authentication fallback (RFC 7616 / RFC 2617).
 * - Server-authoritative rate-limit & Retry-After handling with 30s wait budget.
 * - Zero automatic retries for mutating operations.
 * - Injectable HTTP transport for testing.
 * - Strict credential sanitization.
 */

import crypto from "node:crypto";
import { LaunchFlowError } from "@launchflow/core";
import {
  AtlasApiError,
  classifyAtlasError,
  redactAtlasCredentials
} from "./errors.js";
import type {
  AtlasAccessListEntry,
  AtlasCluster,
  AtlasCreateAccessListEntryInput,
  AtlasCreateClusterInput,
  AtlasCreateDatabaseUserInput,
  AtlasCreateProjectInput,
  AtlasDatabaseUser,
  AtlasOrganization,
  AtlasProject,
  AtlasTokenResponse,
  AtlasUpdateDatabaseUserInput,
  AtlasClientInterface,
  MongoDbAtlasSetupAdapterOptions
} from "./types.js";

const DEFAULT_BASE_URL = "https://cloud.mongodb.com";
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_WAIT_BUDGET_MS = 30000; // 30 seconds
const MAX_GET_RETRIES = 3;

interface CachedToken {
  readonly accessToken: string;
  readonly expiresAt: number;
}

interface DigestChallenge {
  readonly realm: string;
  readonly nonce: string;
  readonly qop?: string | undefined;
  readonly opaque?: string | undefined;
  readonly algorithm?: string | undefined;
}

export class AtlasRestClient implements AtlasClientInterface {
  private readonly _baseUrl: string;
  private readonly _clientId?: string | undefined;
  private readonly _clientSecret?: string | undefined;
  private readonly _publicKey?: string | undefined;
  private readonly _privateKey?: string | undefined;
  private readonly _timeoutMs: number;
  private readonly _fetchFn: typeof fetch;

  private _cachedToken?: CachedToken | undefined;
  private _cachedDigestChallenge?: DigestChallenge | undefined;
  private _nc = 0;

  constructor(options: MongoDbAtlasSetupAdapterOptions) {
    this._baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
    this._clientId = options.clientId;
    this._clientSecret = options.clientSecret;
    this._publicKey = options.publicKey;
    this._privateKey = options.privateKey;
    this._timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this._fetchFn = options.fetchFn ?? globalThis.fetch;
  }

  public get isOAuth(): boolean {
    return Boolean(this._clientId && this._clientSecret);
  }

  // ==========================================================================
  // Authentication & Header Management
  // ==========================================================================

  private async _getAccessToken(): Promise<string> {
    if (!this._clientId || !this._clientSecret) {
      throw new AtlasApiError("Missing OAuth client credentials.", "ATLAS_AUTH_FAILED");
    }

    const now = Date.now();
    if (this._cachedToken && this._cachedToken.expiresAt > now + 300000) {
      return this._cachedToken.accessToken;
    }

    const tokenUrl = `${this._baseUrl}/api/oauth/token`;
    const params = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: this._clientId,
      client_secret: this._clientSecret
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this._timeoutMs);

    try {
      const response = await this._fetchFn(tokenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json"
        },
        body: params.toString(),
        signal: controller.signal
      });

      clearTimeout(timer);
      const text = await response.text();

      if (!response.ok) {
        const classified = classifyAtlasError(response.status, text, "Failed to authenticate via OAuth 2.0");
        throw new AtlasApiError(classified.message, classified.code, {
          statusCode: response.status,
          recoverySuggestion: classified.recoverySuggestion
        });
      }

      const json = JSON.parse(text) as AtlasTokenResponse;
      if (!json.access_token) {
        throw new AtlasApiError("Malformed OAuth token response.", "ATLAS_AUTH_FAILED");
      }

      const expiresInSec = typeof json.expires_in === "number" ? json.expires_in : 3600;
      this._cachedToken = {
        accessToken: json.access_token,
        expiresAt: now + expiresInSec * 1000
      };

      return this._cachedToken.accessToken;
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof AtlasApiError) throw err;
      throw new AtlasApiError(
        `OAuth 2.0 token request failed: ${(err as Error).message}`,
        "ATLAS_AUTH_FAILED",
        { cause: err }
      );
    }
  }

  private _computeDigestHeader(method: string, uriPath: string, challenge: DigestChallenge): string {
    if (!this._publicKey || !this._privateKey) {
      throw new AtlasApiError("Missing Digest API credentials.", "ATLAS_AUTH_FAILED");
    }

    this._nc++;
    const ncHex = this._nc.toString(16).padStart(8, "0");
    const cnonce = crypto.randomBytes(8).toString("hex");

    const ha1 = crypto
      .createHash("md5")
      .update(`${this._publicKey}:${challenge.realm}:${this._privateKey}`)
      .digest("hex");

    const ha2 = crypto
      .createHash("md5")
      .update(`${method}:${uriPath}`)
      .digest("hex");

    let responseHash: string;
    if (challenge.qop) {
      responseHash = crypto
        .createHash("md5")
        .update(`${ha1}:${challenge.nonce}:${ncHex}:${cnonce}:${challenge.qop}:${ha2}`)
        .digest("hex");
    } else {
      responseHash = crypto
        .createHash("md5")
        .update(`${ha1}:${challenge.nonce}:${ha2}`)
        .digest("hex");
    }

    let header = `Digest username="${this._publicKey}", realm="${challenge.realm}", nonce="${challenge.nonce}", uri="${uriPath}", response="${responseHash}"`;
    if (challenge.qop) {
      header += `, qop=${challenge.qop}, nc=${ncHex}, cnonce="${cnonce}"`;
    }
    if (challenge.opaque) {
      header += `, opaque="${challenge.opaque}"`;
    }
    if (challenge.algorithm) {
      header += `, algorithm=${challenge.algorithm}`;
    }

    return header;
  }

  private _parseDigestChallenge(headerValue: string): DigestChallenge | null {
    if (!headerValue.toLowerCase().startsWith("digest ")) {
      return null;
    }
    const params = headerValue.slice(7);
    const extract = (key: string): string | undefined => {
      const match = params.match(new RegExp(`${key}="?([^",]+)"?`, "i"));
      return match ? match[1] : undefined;
    };

    const realm = extract("realm");
    const nonce = extract("nonce");
    if (!realm || !nonce) return null;

    return {
      realm,
      nonce,
      qop: extract("qop"),
      opaque: extract("opaque"),
      algorithm: extract("algorithm")
    };
  }

  // ==========================================================================
  // Low-level HTTP Transport with Rate-Limit Budget Handling
  // ==========================================================================

  private async _request<T>(
    endpoint: string,
    options: {
      readonly method?: "GET" | "POST" | "PATCH" | "DELETE";
      readonly body?: unknown;
      readonly retryCount?: number;
    } = {}
  ): Promise<T> {
    const method = options.method ?? "GET";
    const isMutation = method !== "GET";
    const url = `${this._baseUrl}${endpoint.startsWith("/") ? endpoint : `/${endpoint}`}`;
    const uriPath = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;

    const headers: Record<string, string> = {
      Accept: "application/vnd.atlas.2023-11-15+json, application/json"
    };

    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    if (this.isOAuth) {
      const token = await this._getAccessToken();
      headers["Authorization"] = `Bearer ${token}`;
    } else if (this._cachedDigestChallenge && this._publicKey && this._privateKey) {
      headers["Authorization"] = this._computeDigestHeader(method, uriPath, this._cachedDigestChallenge);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this._timeoutMs);

    const requestInit: RequestInit = {
      method,
      headers,
      signal: controller.signal
    };
    if (options.body !== undefined) {
      requestInit.body = JSON.stringify(options.body);
    }

    try {
      let response = await this._fetchFn(url, requestInit);

      clearTimeout(timer);

      // Handle Digest Auth 401 challenge if unauthenticated or nonce expired
      if (
        response.status === 401 &&
        !this.isOAuth &&
        this._publicKey &&
        this._privateKey &&
        (options.retryCount ?? 0) === 0
      ) {
        const authHeader = response.headers.get("www-authenticate");
        if (authHeader) {
          const challenge = this._parseDigestChallenge(authHeader);
          if (challenge) {
            this._cachedDigestChallenge = challenge;
            // Retry request with computed digest header
            return this._request<T>(endpoint, { ...options, retryCount: 1 });
          }
        }
      }

      const bodyText = await response.text();

      // Handle HTTP 429 Rate Limiting
      if (response.status === 429) {
        const retryAfterHeader = response.headers.get("retry-after");
        let delayMs: number | null = null;

        if (retryAfterHeader) {
          const num = parseInt(retryAfterHeader.trim(), 10);
          if (!isNaN(num)) {
            delayMs = Math.max(0, num * 1000);
          } else {
            const dateMs = new Date(retryAfterHeader.trim()).getTime();
            if (!isNaN(dateMs)) {
              delayMs = Math.max(0, dateMs - Date.now());
            }
          }
        }

        // Mutations NEVER automatically retry
        if (isMutation) {
          throw new AtlasApiError(
            `Atlas API rate limit exceeded during mutation. Server requested delay: ${delayMs ? `${Math.ceil(delayMs / 1000)}s` : "unknown"}.`,
            "ATLAS_RATE_LIMITED",
            { statusCode: 429 }
          );
        }

        // Read-only GET rate-limit handling with wait budget
        if (delayMs !== null) {
          if (delayMs > MAX_WAIT_BUDGET_MS) {
            throw new AtlasApiError(
              `Atlas API rate limit exceeded. Server requested wait of ${Math.ceil(delayMs / 1000)}s, exceeding max wait budget of 30s.`,
              "ATLAS_RATE_LIMITED",
              { statusCode: 429 }
            );
          }
          // Respect full server-mandated delay
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          return this._request<T>(endpoint, { ...options, retryCount: (options.retryCount ?? 0) + 1 });
        }

        // If Retry-After absent, apply bounded exponential backoff with jitter
        if ((options.retryCount ?? 0) < MAX_GET_RETRIES) {
          const nextRetry = (options.retryCount ?? 0) + 1;
          const jitter = 0.5 + Math.random();
          const backoffMs = Math.min(MAX_WAIT_BUDGET_MS, Math.floor(1000 * Math.pow(2, nextRetry) * jitter));
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
          return this._request<T>(endpoint, { ...options, retryCount: nextRetry });
        }

        throw new AtlasApiError(
          "Atlas API rate limit exceeded after maximum GET retries.",
          "ATLAS_RATE_LIMITED",
          { statusCode: 429 }
        );
      }

      if (!response.ok) {
        // Retry safe GET on transient 502/503/504
        if (
          !isMutation &&
          (response.status === 502 || response.status === 503 || response.status === 504) &&
          (options.retryCount ?? 0) < MAX_GET_RETRIES
        ) {
          const nextRetry = (options.retryCount ?? 0) + 1;
          await new Promise((resolve) => setTimeout(resolve, nextRetry * 500));
          return this._request<T>(endpoint, { ...options, retryCount: nextRetry });
        }

        const classified = classifyAtlasError(response.status, bodyText, `Atlas API request failed (${response.status})`);
        throw new AtlasApiError(classified.message, classified.code, {
          statusCode: response.status,
          recoverySuggestion: classified.recoverySuggestion
        });
      }

      if (response.status === 204 || !bodyText.trim()) {
        return undefined as unknown as T;
      }

      try {
        return JSON.parse(bodyText) as T;
      } catch (err) {
        throw new AtlasApiError(
          "Malformed API response: Received non-JSON body from MongoDB Atlas.",
          "ATLAS_MALFORMED_RESPONSE",
          { cause: err }
        );
      }
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof AtlasApiError) throw err;

      const isAbort = (err as Error).name === "AbortError";
      const errMsg = isAbort ? "Atlas API request timed out." : (err as Error).message;
      const errCode = isMutation ? "UNCERTAIN_REMOTE_STATE" : "ATLAS_NETWORK_ERROR";

      throw new AtlasApiError(
        redactAtlasCredentials(`Atlas network error: ${errMsg}`),
        errCode,
        {
          cause: err,
          recoverySuggestion: isMutation
            ? "An ambiguous timeout occurred. Do NOT retry automatically; reconcile remote state authoritatively."
            : "Check your internet connection and verify reachability of cloud.mongodb.com."
        }
      );
    }
  }

  // ==========================================================================
  // High-level API Operations
  // ==========================================================================

  public async getOrganizations(): Promise<readonly AtlasOrganization[]> {
    const res = await this._request<{ results?: AtlasOrganization[] }>("/api/atlas/v2/orgs?itemsPerPage=100");
    return res.results ?? [];
  }

  public async getProjects(): Promise<readonly AtlasProject[]> {
    const res = await this._request<{ results?: AtlasProject[] }>("/api/atlas/v2/groups?itemsPerPage=100");
    return res.results ?? [];
  }

  public async getProject(projectId: string): Promise<AtlasProject | null> {
    try {
      return await this._request<AtlasProject>(`/api/atlas/v2/groups/${encodeURIComponent(projectId)}`);
    } catch (err) {
      if ((err as AtlasApiError).statusCode === 404) return null;
      throw err;
    }
  }

  public async createProject(input: AtlasCreateProjectInput): Promise<AtlasProject> {
    return this._request<AtlasProject>("/api/atlas/v2/groups", {
      method: "POST",
      body: input
    });
  }

  public async getClusters(projectId: string): Promise<readonly AtlasCluster[]> {
    const res = await this._request<{ results?: AtlasCluster[] }>(
      `/api/atlas/v2/groups/${encodeURIComponent(projectId)}/clusters?itemsPerPage=100`
    );
    return res.results ?? [];
  }

  public async getCluster(projectId: string, clusterName: string): Promise<AtlasCluster | null> {
    try {
      return await this._request<AtlasCluster>(
        `/api/atlas/v2/groups/${encodeURIComponent(projectId)}/clusters/${encodeURIComponent(clusterName)}`
      );
    } catch (err) {
      if ((err as AtlasApiError).statusCode === 404) return null;
      throw err;
    }
  }

  public async createCluster(projectId: string, input: AtlasCreateClusterInput): Promise<AtlasCluster> {
    return this._request<AtlasCluster>(
      `/api/atlas/v2/groups/${encodeURIComponent(projectId)}/clusters`,
      {
        method: "POST",
        body: input
      }
    );
  }

  public async getDatabaseUsers(projectId: string): Promise<readonly AtlasDatabaseUser[]> {
    const res = await this._request<{ results?: AtlasDatabaseUser[] }>(
      `/api/atlas/v2/groups/${encodeURIComponent(projectId)}/databaseUsers?itemsPerPage=100`
    );
    return res.results ?? [];
  }

  public async getDatabaseUser(
    projectId: string,
    username: string,
    authDatabase: string = "admin"
  ): Promise<AtlasDatabaseUser | null> {
    try {
      return await this._request<AtlasDatabaseUser>(
        `/api/atlas/v2/groups/${encodeURIComponent(projectId)}/databaseUsers/${encodeURIComponent(authDatabase)}/${encodeURIComponent(username)}`
      );
    } catch (err) {
      if ((err as AtlasApiError).statusCode === 404) return null;
      throw err;
    }
  }

  public async createDatabaseUser(
    projectId: string,
    input: AtlasCreateDatabaseUserInput
  ): Promise<AtlasDatabaseUser> {
    const authDb = input.databaseName ?? "admin";
    return this._request<AtlasDatabaseUser>(
      `/api/atlas/v2/groups/${encodeURIComponent(projectId)}/databaseUsers`,
      {
        method: "POST",
        body: {
          ...input,
          databaseName: authDb
        }
      }
    );
  }

  public async updateDatabaseUser(
    projectId: string,
    username: string,
    input: AtlasUpdateDatabaseUserInput,
    authDatabase: string = "admin"
  ): Promise<AtlasDatabaseUser> {
    return this._request<AtlasDatabaseUser>(
      `/api/atlas/v2/groups/${encodeURIComponent(projectId)}/databaseUsers/${encodeURIComponent(authDatabase)}/${encodeURIComponent(username)}`,
      {
        method: "PATCH",
        body: input
      }
    );
  }

  public async getAccessList(projectId: string): Promise<readonly AtlasAccessListEntry[]> {
    const res = await this._request<{ results?: AtlasAccessListEntry[] }>(
      `/api/atlas/v2/groups/${encodeURIComponent(projectId)}/accessList?itemsPerPage=100`
    );
    return res.results ?? [];
  }

  public async addAccessListEntry(
    projectId: string,
    entry: AtlasCreateAccessListEntryInput
  ): Promise<readonly AtlasAccessListEntry[]> {
    const res = await this._request<{ results?: AtlasAccessListEntry[] }>(
      `/api/atlas/v2/groups/${encodeURIComponent(projectId)}/accessList`,
      {
        method: "POST",
        body: [entry]
      }
    );
    return res.results ?? [];
  }
}
