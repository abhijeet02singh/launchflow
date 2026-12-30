import { LaunchFlowError } from "@launchflow/core";
import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import net from "node:net";
import { redactSecrets } from "@launchflow/logger";

export interface GitHubClientOptions {
  readonly token: string;
  readonly baseUrl?: string | undefined;
  readonly uploadsBaseUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchFn?: typeof fetch | undefined;
}

export interface GitHubReleaseAsset {
  readonly id: number;
  readonly name: string;
  readonly size: number;
  readonly contentType: string;
  readonly browserDownloadUrl: string;
  readonly state: string;
  readonly digest?: string | undefined;
}

export interface GitHubReleaseRecord {
  readonly id: number;
  readonly tagName: string;
  readonly name: string;
  readonly draft: boolean;
  readonly prerelease: boolean;
  readonly htmlUrl: string;
  readonly uploadUrl: string;
  readonly assets: readonly GitHubReleaseAsset[];
}

export interface CreateGitHubReleaseOptions {
  readonly owner: string;
  readonly repo: string;
  readonly tagName: string;
  readonly targetCommitish?: string | undefined;
  readonly name: string;
  readonly body: string;
  readonly draft?: boolean | undefined;
  readonly prerelease?: boolean | undefined;
}

export interface UploadReleaseAssetOptions {
  readonly owner: string;
  readonly repo: string;
  readonly releaseId: number;
  readonly assetName: string;
  readonly filePath: string;
  readonly contentType?: string | undefined;
  readonly expectedSha256?: string | undefined;
  readonly allowReplaceOnMismatch?: boolean | undefined;
  readonly maxVerifyBytes?: number | undefined;
}

export interface AuthenticatedUser {
  readonly login: string;
  readonly id: number;
  readonly name?: string | undefined;
  readonly scopes: readonly string[] | "unknown";
  readonly tokenType: "classic" | "fine-grained" | "unknown";
}

export interface DiscoveredRepository {
  readonly owner: string;
  readonly name: string;
  readonly fullName: string;
  readonly isPrivate: boolean;
  readonly cloneUrl: string;
  readonly htmlUrl: string;
  readonly createdAt: string;
}

export interface ActionsPublicKey {
  readonly keyId: string;
  readonly key: string;
}

export interface ActionsSecretMetadata {
  readonly name: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateRepoOptions {
  readonly name: string;
  readonly org?: string | undefined;
  readonly description?: string | undefined;
  readonly isPrivate?: boolean | undefined;
}

export class GitHubApiError extends LaunchFlowError {
  public readonly status: number;
  public readonly reconciliationNeeded: boolean;

  constructor(
    message: string,
    code: string,
    status: number,
    reconciliationNeeded: boolean = false,
    suggestion?: string
  ) {
    super(redactSecrets(message), code, suggestion);
    this.status = status;
    this.reconciliationNeeded = reconciliationNeeded;
  }
}

export class GitHubClient {
  private readonly _token: string;
  private readonly _baseUrl: string;
  private readonly _uploadsBaseUrl: string;
  private readonly _timeoutMs: number;
  private readonly _fetch: typeof fetch;

  constructor(options: GitHubClientOptions) {
    if (!options.token || options.token.trim().length === 0) {
      throw new LaunchFlowError(
        "GitHub token is required to initialize GitHubClient.",
        "GITHUB_TOKEN_REQUIRED",
        "Set the GITHUB_TOKEN environment variable."
      );
    }
    this._token = options.token.trim();
    this._baseUrl = (options.baseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this._uploadsBaseUrl = (options.uploadsBaseUrl ?? "https://uploads.github.com").replace(/\/+$/, "");
    this._timeoutMs = options.timeoutMs ?? 15000;
    this._fetch = options.fetchFn ?? fetch;
  }

  private async _request<T>(
    endpoint: string,
    init: RequestInit = {}
  ): Promise<{ data: T; headers: Headers; status: number }> {
    const url = `${this._baseUrl}${endpoint.startsWith("/") ? endpoint : "/" + endpoint}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this._timeoutMs);

    const headers = new Headers(init.headers);
    headers.set("Accept", "application/vnd.github+json");
    headers.set("X-GitHub-Api-Version", "2022-11-28");
    headers.set("Authorization", `Bearer ${this._token}`);
    if (init.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }

    try {
      const response = await this._fetch(url, {
        ...init,
        headers,
        signal: controller.signal
      });

      const responseStatus = response.status;
      const responseHeaders = response.headers;

      if (!response.ok) {
        let errorBody = "";
        try {
          const errJson = (await response.json()) as Record<string, unknown> | null;
          errorBody = typeof errJson?.["message"] === "string" ? errJson["message"] : JSON.stringify(errJson);
        } catch {
          errorBody = await response.text().catch(() => "");
        }

        this._handleHttpError(responseStatus, responseHeaders, endpoint, errorBody);
      }

      if (responseStatus === 204) {
        return { data: {} as T, headers: responseHeaders, status: responseStatus };
      }

      const text = await response.text();
      let data = {} as T;
      if (text && text.trim().length > 0) {
        data = JSON.parse(text) as T;
      }
      return { data, headers: responseHeaders, status: responseStatus };
    } catch (err: unknown) {
      if (err instanceof GitHubApiError) throw err;

      const isAbort =
        (err instanceof Error && err.name === "AbortError") ||
        (typeof err === "object" && err !== null && "type" in err && (err as { type: string }).type === "aborted");

      if (isAbort) {
        throw new GitHubApiError(
          `GitHub API request timed out after ${this._timeoutMs}ms: ${endpoint}`,
          "UNCERTAIN_NETWORK_OUTCOME",
          408,
          true,
          "The operation timed out. Reconciliation is required."
        );
      }

      const errMsg = err instanceof Error ? err.message : String(err);
      throw new GitHubApiError(
        `GitHub API network error during ${endpoint}: ${errMsg}`,
        "UNCERTAIN_NETWORK_OUTCOME",
        0,
        true,
        "Network connection dropped mid-request. Reconciliation is required."
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  private _handleHttpError(
    status: number,
    headers: Headers,
    endpoint: string,
    message: string
  ): never {
    const redactedMsg = redactSecrets(message || `HTTP ${status}`);

    if (status === 401) {
      throw new GitHubApiError(
        `GitHub authentication failed: ${redactedMsg}`,
        "PROVIDER_AUTHENTICATION_ERROR",
        401,
        false,
        "Verify your GITHUB_TOKEN has not expired or been revoked."
      );
    }

    if (status === 403) {
      const remaining = headers.get("x-ratelimit-remaining");
      const retryAfter = headers.get("retry-after");
      if (remaining === "0" || retryAfter) {
        throw new GitHubApiError(
          `GitHub API rate limit exceeded: ${redactedMsg}`,
          "PROVIDER_RATE_LIMITED",
          403,
          false,
          "Wait for the GitHub rate limit window to reset."
        );
      }
      throw new GitHubApiError(
        `GitHub permission denied for ${endpoint}: ${redactedMsg}`,
        "PROVIDER_PERMISSION_DENIED",
        403,
        false,
        "Ensure the GitHub token has required 'repo' and 'workflow' permissions."
      );
    }

    if (status === 404) {
      throw new GitHubApiError(
        `GitHub resource not found at ${endpoint}: ${redactedMsg}`,
        "RESOURCE_NOT_FOUND",
        404,
        false,
        "Verify the repository or organization exists and your token has read access."
      );
    }

    if (status === 409) {
      throw new GitHubApiError(
        `GitHub resource conflict at ${endpoint}: ${redactedMsg}`,
        "RESOURCE_ALREADY_EXISTS",
        409,
        false,
        "The repository or secret already exists on GitHub."
      );
    }

    if (status === 429 || (status >= 500 && status <= 504) || status === 408) {
      throw new GitHubApiError(
        `GitHub remote server error (${status}) for ${endpoint}: ${redactedMsg}`,
        "UNCERTAIN_REMOTE_OUTCOME",
        status,
        true,
        "GitHub server returned an uncertain outcome. Reconciliation is required."
      );
    }

    throw new GitHubApiError(
      `GitHub API request failed with status ${status}: ${redactedMsg}`,
      "GITHUB_API_ERROR",
      status,
      false
    );
  }

  public async getAuthenticatedUser(): Promise<AuthenticatedUser> {
    const { data, headers } = await this._request<{ login: string; id: number; name?: string }>("/user");
    const scopesHeader = headers.get("x-oauth-scopes");

    if (scopesHeader !== null) {
      const parsedScopes = scopesHeader
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      return {
        login: data.login,
        id: data.id,
        name: data.name,
        scopes: parsedScopes,
        tokenType: "classic"
      };
    }

    return {
      login: data.login,
      id: data.id,
      name: data.name,
      scopes: "unknown",
      tokenType: "fine-grained"
    };
  }

  public async listUserRepositories(): Promise<readonly DiscoveredRepository[]> {
    const { data } = await this._request<
      Array<{
        owner: { login: string };
        name: string;
        full_name: string;
        private: boolean;
        clone_url: string;
        html_url: string;
        created_at: string;
      }>
    >("/user/repos?per_page=100&sort=updated");

    return data.map((r) => ({
      owner: r.owner.login,
      name: r.name,
      fullName: r.full_name,
      isPrivate: r.private,
      cloneUrl: r.clone_url,
      htmlUrl: r.html_url,
      createdAt: r.created_at
    }));
  }

  public async getRepository(owner: string, repo: string): Promise<DiscoveredRepository | null> {
    try {
      const { data } = await this._request<{
        owner: { login: string };
        name: string;
        full_name: string;
        private: boolean;
        clone_url: string;
        html_url: string;
        created_at: string;
      }>(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);

      return {
        owner: data.owner.login,
        name: data.name,
        fullName: data.full_name,
        isPrivate: data.private,
        cloneUrl: data.clone_url,
        htmlUrl: data.html_url,
        createdAt: data.created_at
      };
    } catch (err: unknown) {
      if (err instanceof GitHubApiError && err.status === 404) {
        return null;
      }
      throw err;
    }
  }

  public async createRepository(options: CreateRepoOptions): Promise<DiscoveredRepository> {
    const endpoint = options.org
      ? `/orgs/${encodeURIComponent(options.org)}/repos`
      : "/user/repos";

    const body = {
      name: options.name,
      description: options.description ?? "Configured by LaunchFlow",
      private: options.isPrivate ?? true,
      auto_init: false
    };

    const { data } = await this._request<{
      owner: { login: string };
      name: string;
      full_name: string;
      private: boolean;
      clone_url: string;
      html_url: string;
      created_at: string;
    }>(endpoint, {
      method: "POST",
      body: JSON.stringify(body)
    });

    return {
      owner: data.owner?.login ?? options.org ?? "user",
      name: data.name ?? options.name,
      fullName: data.full_name ?? `${options.org ?? "user"}/${options.name}`,
      isPrivate: data.private ?? options.isPrivate ?? true,
      cloneUrl: data.clone_url ?? `https://github.com/${options.org ?? "user"}/${options.name}.git`,
      htmlUrl: data.html_url ?? `https://github.com/${options.org ?? "user"}/${options.name}`,
      createdAt: data.created_at ?? new Date().toISOString()
    };
  }

  public async getActionsPublicKey(owner: string, repo: string): Promise<ActionsPublicKey> {
    const { data } = await this._request<{ key_id: string; key: string }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/secrets/public-key`
    );

    return {
      keyId: data.key_id,
      key: data.key
    };
  }

  public async getActionsSecret(
    owner: string,
    repo: string,
    secretName: string
  ): Promise<ActionsSecretMetadata | null> {
    try {
      const { data } = await this._request<{
        name: string;
        created_at: string;
        updated_at: string;
      }>(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/secrets/${encodeURIComponent(secretName)}`
      );

      return {
        name: data.name,
        createdAt: data.created_at,
        updatedAt: data.updated_at
      };
    } catch (err: unknown) {
      if (err instanceof GitHubApiError && err.status === 404) {
        return null;
      }
      throw err;
    }
  }

  public async putActionsSecret(
    owner: string,
    repo: string,
    secretName: string,
    encryptedValue: string,
    keyId: string
  ): Promise<void> {
    await this._request(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/secrets/${encodeURIComponent(secretName)}`,
      {
        method: "PUT",
        body: JSON.stringify({
          encrypted_value: encryptedValue,
          key_id: keyId
        })
      }
    );
  }

  private _mapReleaseAsset(raw: Record<string, unknown>): GitHubReleaseAsset {
    const rawDigest = typeof raw["digest"] === "string" ? raw["digest"].trim() : undefined;
    return {
      id: Number(raw["id"] ?? 0),
      name: String(raw["name"] ?? ""),
      size: Number(raw["size"] ?? 0),
      contentType: String(raw["content_type"] ?? "application/octet-stream"),
      browserDownloadUrl: String(raw["browser_download_url"] ?? ""),
      state: String(raw["state"] ?? "unknown"),
      digest: rawDigest
    };
  }

  private _mapReleaseRecord(raw: Record<string, unknown>): GitHubReleaseRecord {
    const rawAssets = Array.isArray(raw["assets"]) ? (raw["assets"] as Array<Record<string, unknown>>) : [];
    return {
      id: Number(raw["id"] ?? 0),
      tagName: String(raw["tag_name"] ?? ""),
      name: String(raw["name"] ?? ""),
      draft: Boolean(raw["draft"]),
      prerelease: Boolean(raw["prerelease"]),
      htmlUrl: String(raw["html_url"] ?? ""),
      uploadUrl: String(raw["upload_url"] ?? ""),
      assets: rawAssets.map((a) => this._mapReleaseAsset(a))
    };
  }

  public async getReleaseByTag(
    owner: string,
    repo: string,
    tagName: string
  ): Promise<GitHubReleaseRecord | null> {
    try {
      const { data } = await this._request<Record<string, unknown>>(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/tags/${encodeURIComponent(tagName)}`
      );
      return this._mapReleaseRecord(data);
    } catch (err: unknown) {
      if (err instanceof GitHubApiError && err.status === 404) {
        // Fallback: paginate recent releases list in case the release is still a draft
        const perPage = 30;
        for (let page = 1; page <= 5; page++) {
          const { data: list } = await this._request<Array<Record<string, unknown>>>(
            `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases?per_page=${perPage}&page=${page}`
          );
          if (!Array.isArray(list) || list.length === 0) {
            break;
          }
          const found = list.find((r) => r["tag_name"] === tagName);
          if (found) {
            return this._mapReleaseRecord(found);
          }
          if (list.length < perPage) {
            break;
          }
        }
        return null;
      }
      throw err;
    }
  }

  public async createRelease(options: CreateGitHubReleaseOptions): Promise<GitHubReleaseRecord> {
    try {
      const { data } = await this._request<Record<string, unknown>>(
        `/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/releases`,
        {
          method: "POST",
          body: JSON.stringify({
            tag_name: options.tagName,
            target_commitish: options.targetCommitish,
            name: options.name,
            body: options.body,
            draft: options.draft ?? false,
            prerelease: options.prerelease ?? false
          })
        }
      );
      return this._mapReleaseRecord(data);
    } catch (err: unknown) {
      // Idempotent reconciliation on HTTP 422 (tag/release already exists)
      if (err instanceof GitHubApiError && err.status === 422) {
        const existing = await this.getReleaseByTag(options.owner, options.repo, options.tagName);
        if (existing) {
          return existing;
        }
      }
      throw err;
    }
  }

  public async listReleaseAssets(
    owner: string,
    repo: string,
    releaseId: number
  ): Promise<readonly GitHubReleaseAsset[]> {
    const { data } = await this._request<Array<Record<string, unknown>>>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/${releaseId}/assets`
    );
    return Array.isArray(data) ? data.map((a) => this._mapReleaseAsset(a)) : [];
  }

  public async deleteReleaseAsset(owner: string, repo: string, assetId: number): Promise<void> {
    await this._request(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/assets/${assetId}`,
      { method: "DELETE" }
    );
  }

  private static _isProhibitedIp(ip: string): boolean {
    if (net.isIPv4(ip)) {
      const parts = ip.split(".").map(Number);
      if (parts.length !== 4) return true;
      const [a, b] = parts as [number, number, number, number];
      if (a === 10 || a === 127 || a === 0) return true;
      if (a === 169 && b === 254) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
      if (a >= 224) return true;
      return false;
    }
    if (net.isIPv6(ip)) {
      const lower = ip.toLowerCase();
      if (lower === "::1" || lower === "::") return true;
      if (lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80")) return true;
      if (lower.startsWith("::ffff:")) {
        return GitHubClient._isProhibitedIp(lower.slice(7));
      }
      return false;
    }
    return true;
  }

  private async _assertSafeAssetDownloadUrl(rawUrl: string): Promise<URL> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new GitHubApiError("Malformed asset download URL.", "SSRF_BLOCKED", 400, false);
    }
    if (parsed.protocol !== "https:") {
      throw new GitHubApiError(
        `Asset download URL must use HTTPS (got ${parsed.protocol}).`,
        "SSRF_BLOCKED",
        400,
        false
      );
    }
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host === "metadata.google.internal" || host.endsWith(".internal")) {
      throw new GitHubApiError(`Prohibited asset download host "${host}".`, "SSRF_BLOCKED", 400, false);
    }
    if (net.isIP(host)) {
      if (GitHubClient._isProhibitedIp(host)) {
        throw new GitHubApiError(`Prohibited IP "${host}" for asset download.`, "SSRF_BLOCKED", 400, false);
      }
      return parsed;
    }
    try {
      const addrs = await dns.promises.lookup(host, { all: true });
      for (const a of addrs) {
        if (GitHubClient._isProhibitedIp(a.address)) {
          throw new GitHubApiError(`Asset download host resolved to prohibited IP.`, "SSRF_BLOCKED", 400, false);
        }
      }
    } catch (err: unknown) {
      if (err instanceof GitHubApiError) throw err;
      // If using mocked fetchFn in offline unit tests for github.com, allow standard github domains
      if (
        host !== "github.com" &&
        host !== "api.github.com" &&
        !host.endsWith(".githubusercontent.com")
      ) {
        throw new GitHubApiError(`DNS lookup failed for asset host "${host}".`, "SSRF_BLOCKED", 400, false);
      }
    }
    return parsed;
  }

  private async _computeRemoteAssetSha256(
    assetUrl: string,
    maxBytes: number,
    sendAuth: boolean
  ): Promise<string> {
    let currentUrl = assetUrl;
    const apiOrigin = new URL(this._baseUrl).origin;

    for (let hop = 0; hop <= 5; hop++) {
      const parsed = await this._assertSafeAssetDownloadUrl(currentUrl);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this._timeoutMs);

      const headers = new Headers();
      headers.set("Accept", "application/octet-stream");
      // Only send Authorization to the trusted GitHub API origin, never to redirect CDNs
      if (sendAuth && parsed.origin === apiOrigin) {
        headers.set("Authorization", `Bearer ${this._token}`);
      }

      try {
        const res = await this._fetch(currentUrl, {
          method: "GET",
          headers,
          redirect: "manual",
          signal: controller.signal
        });

        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get("location");
          if (!location) {
            throw new GitHubApiError("Redirect missing Location header.", "ASSET_INTEGRITY_UNVERIFIABLE", 502, false);
          }
          currentUrl = new URL(location, parsed).toString();
          continue;
        }

        if (!res.ok || !res.body) {
          throw new GitHubApiError(
            `Failed to retrieve remote asset for SHA-256 verification (HTTP ${res.status}).`,
            "ASSET_INTEGRITY_UNVERIFIABLE",
            res.status,
            false
          );
        }

        const contentLen = res.headers.get("content-length");
        if (contentLen && Number(contentLen) > maxBytes) {
          throw new GitHubApiError("Remote asset exceeds maxVerifyBytes.", "ASSET_OVERSIZED", 422, false);
        }

        const hash = crypto.createHash("sha256");
        let total = 0;
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            throw new GitHubApiError("Remote asset stream exceeds maxVerifyBytes.", "ASSET_OVERSIZED", 422, false);
          }
          hash.update(value);
        }
        return hash.digest("hex");
      } finally {
        clearTimeout(timeout);
      }
    }

    throw new GitHubApiError("Too many redirects verifying remote asset.", "SSRF_BLOCKED", 400, false);
  }

  private static _normalizeSha256Digest(rawDigest: string | undefined): string | null {
    if (!rawDigest) return null;
    const cleaned = rawDigest.trim().toLowerCase().replace(/^sha256:/, "");
    return /^[a-f0-9]{64}$/.test(cleaned) ? cleaned : null;
  }

  public async uploadReleaseAsset(options: UploadReleaseAssetOptions): Promise<GitHubReleaseAsset> {
    const fileBuf = fs.readFileSync(options.filePath);
    const fileSize = fileBuf.byteLength;
    const localSha256 = crypto.createHash("sha256").update(fileBuf).digest("hex");
    const expectedSha256 = (options.expectedSha256 ?? localSha256).toLowerCase();

    if (localSha256 !== expectedSha256) {
      throw new GitHubApiError(
        `Local file SHA-256 (${localSha256}) does not match expectedSha256 (${expectedSha256}).`,
        "ASSET_SHA256_MISMATCH",
        422,
        false
      );
    }

    const contentType = options.contentType ?? "application/vnd.android.package-archive";
    const maxVerifyBytes = options.maxVerifyBytes ?? 500 * 1024 * 1024;

    // Check existing assets to prevent duplicates, recover partial uploads, and verify SHA-256 integrity
    const existingAssets = await this.listReleaseAssets(options.owner, options.repo, options.releaseId);
    const matching = existingAssets.find((a) => a.name === options.assetName);
    if (matching) {
      if (matching.state !== "uploaded" || matching.size !== fileSize) {
        // Delete incomplete (state !== "uploaded") or size-mismatched partial asset before re-uploading
        await this.deleteReleaseAsset(options.owner, options.repo, matching.id);
      } else {
        // Verify actual SHA-256 via server-provided digest or bounded SSRF-safe download
        let remoteSha256 = GitHubClient._normalizeSha256Digest(matching.digest);
        if (!remoteSha256) {
          const downloadTarget =
            matching.browserDownloadUrl ||
            `${this._baseUrl}/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/releases/assets/${matching.id}`;
          remoteSha256 = await this._computeRemoteAssetSha256(
            downloadTarget,
            maxVerifyBytes,
            !matching.browserDownloadUrl
          );
        }

        if (remoteSha256 === expectedSha256) {
          return matching;
        }

        // SHA-256 mismatch: never silently return the mismatching asset
        if (options.allowReplaceOnMismatch) {
          await this.deleteReleaseAsset(options.owner, options.repo, matching.id);
        } else {
          throw new GitHubApiError(
            `Existing release asset "${options.assetName}" failed SHA-256 verification (expected ${expectedSha256}, got ${remoteSha256}).`,
            "ASSET_SHA256_MISMATCH",
            422,
            false
          );
        }
      }
    }

    const endpoint = `/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/releases/${options.releaseId}/assets?name=${encodeURIComponent(options.assetName)}`;
    const url = `${this._uploadsBaseUrl}${endpoint}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this._timeoutMs);

    const headers = new Headers();
    headers.set("Accept", "application/vnd.github+json");
    headers.set("X-GitHub-Api-Version", "2022-11-28");
    headers.set("Authorization", `Bearer ${this._token}`);
    headers.set("Content-Type", contentType);
    headers.set("Content-Length", String(fileSize));

    try {
      const response = await this._fetch(url, {
        method: "POST",
        headers,
        body: fileBuf,
        signal: controller.signal
      });

      if (!response.ok) {
        const errText = await response.text().catch(() => "");
        this._handleHttpError(response.status, response.headers, endpoint, errText);
      }

      const data = (await response.json()) as Record<string, unknown>;
      return this._mapReleaseAsset(data);
    } catch (err: unknown) {
      if (err instanceof GitHubApiError) throw err;
      const isAbort = err instanceof Error && err.name === "AbortError";
      if (isAbort) {
        throw new GitHubApiError(
          `GitHub asset upload timed out after ${this._timeoutMs}ms: ${options.assetName}`,
          "UNCERTAIN_NETWORK_OUTCOME",
          408,
          true,
          "Upload timed out. Reconcile release assets before retrying."
        );
      }
      const errMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      throw new GitHubApiError(
        `GitHub asset upload network error for ${options.assetName}: ${errMsg}`,
        "UNCERTAIN_NETWORK_OUTCOME",
        0,
        true
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  public async verifyRelease(
    owner: string,
    repo: string,
    releaseId: number,
    expectedAssetName: string,
    expectedSize: number
  ): Promise<GitHubReleaseRecord> {
    const { data } = await this._request<Record<string, unknown>>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/${releaseId}`
    );
    const release = this._mapReleaseRecord(data);
    const asset = release.assets.find((a) => a.name === expectedAssetName);
    if (!asset) {
      throw new GitHubApiError(
        `Release ${releaseId} is missing expected asset "${expectedAssetName}".`,
        "RELEASE_VERIFICATION_FAILED",
        422,
        false
      );
    }
    if (asset.state !== "uploaded" || asset.size !== expectedSize) {
      throw new GitHubApiError(
        `Release ${releaseId} asset "${expectedAssetName}" verification failed (state=${asset.state}, size=${asset.size}, expectedSize=${expectedSize}).`,
        "RELEASE_VERIFICATION_FAILED",
        422,
        false
      );
    }
    return release;
  }
}
