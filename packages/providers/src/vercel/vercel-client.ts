import {
  ProviderError,
  type DeploymentTarget
} from "@launchflow/core";
import type { Logger } from "@launchflow/logger";
import {
  NodeHttpsTransport,
  type HttpRequestOptions,
  type HttpResponse,
  type HttpTransport
} from "./http-transport.js";
import {
  VercelAliasResponseSchema,
  VercelDeploymentResponseSchema,
  VercelDeploymentsListResponseSchema,
  VercelProjectResponseSchema,
  type VercelAliasResponse,
  type VercelDeploymentResponse,
  type VercelDeploymentsListResponse,
  type VercelProjectLink,
  type VercelProjectResponse
} from "./vercel-schema.js";

export interface VercelClientConfig {
  readonly token: string;
  readonly teamId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly maxRetries?: number | undefined;
  readonly initialRetryDelayMs?: number | undefined;
  readonly maxRetryDelayMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly transport?: HttpTransport | undefined;
  readonly logger?: Logger | undefined;
  readonly customSecrets?: readonly string[] | undefined;
}

export interface RequestCallOptions {
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly isIdempotent?: boolean | undefined;
}

export interface CreateDeploymentInput {
  readonly name: string;
  readonly projectId: string;
  readonly target: DeploymentTarget;
  readonly gitSource?: {
    readonly type: "github";
    readonly ref: string;
    readonly sha: string;
    readonly repoId?: number | string | undefined;
  } | undefined;
  readonly meta?: Readonly<Record<string, string>> | undefined;
  readonly projectSettings?: {
    readonly buildCommand?: string | null | undefined;
    readonly outputDirectory?: string | null | undefined;
  } | undefined;
}

export interface ListDeploymentsFilter {
  readonly projectId?: string | undefined;
  readonly limit?: number | undefined;
  readonly meta?: Readonly<Record<string, string>> | undefined;
}

/**
 * REST API client for Vercel with Bearer auth, Zod validation, bounded retries,
 * secret redaction, and strict duplicate-deployment prevention.
 */
export class VercelRestClient {
  private readonly token: string;
  private readonly teamId?: string | undefined;
  private readonly projectId?: string | undefined;
  private readonly baseUrl: string;
  private readonly maxRetries: number;
  private readonly initialRetryDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly timeoutMs: number;
  private readonly transport: HttpTransport;
  private readonly logger?: Logger | undefined;
  private readonly customSecrets: readonly string[];

  constructor(config: VercelClientConfig) {
    if (!config.token || config.token.trim().length === 0) {
      throw new ProviderError(
        "PROVIDER_CREDENTIALS_MISSING",
        "Vercel REST client requires a valid VERCEL_TOKEN.",
        {},
        "Set the VERCEL_TOKEN environment variable with a valid Vercel API token.",
        "vercel"
      );
    }

    this.token = config.token.trim();
    this.teamId = config.teamId?.trim() || undefined;
    this.projectId = config.projectId?.trim() || undefined;
    this.baseUrl = (config.baseUrl || "https://api.vercel.com").replace(/\/+$/, "");
    this.maxRetries = Math.max(0, config.maxRetries ?? 3);
    this.initialRetryDelayMs = Math.max(100, config.initialRetryDelayMs ?? 1000);
    this.maxRetryDelayMs = Math.max(this.initialRetryDelayMs, config.maxRetryDelayMs ?? 16000);
    this.timeoutMs = Math.max(1000, config.timeoutMs ?? 30000);
    this.transport = config.transport ?? new NodeHttpsTransport();
    this.logger = config.logger;
    this.customSecrets = config.customSecrets ? [...config.customSecrets] : [];
  }

  /**
   * Redacts sensitive bearer tokens and secrets from strings, URLs, and error messages.
   */
  public redact(text: string): string {
    if (!text) return text;
    let sanitized = text;

    // Redact own VERCEL_TOKEN
    if (this.token.length >= 4) {
      sanitized = sanitized.split(this.token).join("[REDACTED_VERCEL_TOKEN]");
    }

    // Redact custom secrets
    for (const secret of this.customSecrets) {
      if (secret && secret.length >= 4) {
        sanitized = sanitized.split(secret).join("[REDACTED_SECRET]");
      }
    }

    // Redact generic Authorization Bearer tokens
    sanitized = sanitized.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");

    return sanitized;
  }

  /**
   * Creates a new deployment on Vercel.
   *
   * CRITICAL INVARIANT: Deployment creation is non-idempotent and is NEVER automatically
   * retried on network drops or 5xx errors to prevent duplicate builds.
   */
  public async createDeployment(
    input: CreateDeploymentInput,
    options?: RequestCallOptions
  ): Promise<VercelDeploymentResponse> {
    const url = this.buildUrl("/v13/deployments");
    const payload = JSON.stringify({
      name: input.name,
      project: input.projectId || this.projectId,
      target: input.target,
      gitSource: input.gitSource,
      meta: input.meta,
      projectSettings: input.projectSettings
    });

    const response = await this.executeRequest(
      {
        method: "POST",
        url,
        body: payload,
        isIdempotent: false // Strictly non-idempotent: no automatic retries!
      },
      options
    );

    return this.parseResponse(response, VercelDeploymentResponseSchema, "createDeployment");
  }

  /**
   * Fetches status and metadata for a specific deployment.
   * Idempotent read: safe to retry with bounded backoff.
   */
  public async getDeployment(
    deploymentId: string,
    options?: RequestCallOptions
  ): Promise<VercelDeploymentResponse> {
    const cleanId = encodeURIComponent(deploymentId.trim());
    const url = this.buildUrl(`/v13/deployments/${cleanId}`);

    const response = await this.executeRequest(
      {
        method: "GET",
        url,
        isIdempotent: true
      },
      options
    );

    return this.parseResponse(response, VercelDeploymentResponseSchema, "getDeployment");
  }

  /**
   * Lists deployments for the project, supporting metadata filtering for intent reconciliation.
   * Idempotent read: safe to retry with bounded backoff.
   */
  public async listDeployments(
    filter: ListDeploymentsFilter = {},
    options?: RequestCallOptions
  ): Promise<VercelDeploymentsListResponse> {
    const queryParams: Record<string, string> = {};
    const effectiveProjectId = filter.projectId || this.projectId;
    if (effectiveProjectId) {
      queryParams["projectId"] = effectiveProjectId;
    }
    if (filter.limit) {
      queryParams["limit"] = String(filter.limit);
    }
    if (filter.meta) {
      for (const [key, value] of Object.entries(filter.meta)) {
        queryParams[`meta-${key}`] = value;
      }
    }

    const url = this.buildUrl("/v6/deployments", queryParams);

    const response = await this.executeRequest(
      {
        method: "GET",
        url,
        isIdempotent: true
      },
      options
    );

    return this.parseResponse(response, VercelDeploymentsListResponseSchema, "listDeployments");
  }

  /**
   * Fetches metadata for a Vercel project (including connected Git repository info).
   * Idempotent read: safe to retry with bounded backoff.
   */
  public async getProject(
    projectId?: string,
    options?: RequestCallOptions
  ): Promise<VercelProjectResponse> {
    const targetId = projectId || this.projectId;
    if (!targetId || targetId.trim().length === 0) {
      throw new ProviderError(
        "PROVIDER_CONFIG_INVALID",
        "Cannot fetch Vercel project metadata: projectId is not configured.",
        {},
        "Configure VERCEL_PROJECT_ID in the environment or provider options.",
        "vercel"
      );
    }

    const cleanId = encodeURIComponent(targetId.trim());
    const url = this.buildUrl(`/v9/projects/${cleanId}`);

    const response = await this.executeRequest(
      {
        method: "GET",
        url,
        isIdempotent: true
      },
      options
    );

    return this.parseResponse(response, VercelProjectResponseSchema, "getProject");
  }

  /**
   * Cancels an in-flight deployment.
   */
  public async cancelDeployment(
    deploymentId: string,
    options?: RequestCallOptions
  ): Promise<VercelDeploymentResponse> {
    const cleanId = encodeURIComponent(deploymentId.trim());
    const url = this.buildUrl(`/v12/deployments/${cleanId}/cancel`);

    const response = await this.executeRequest(
      {
        method: "PATCH",
        url,
        isIdempotent: true
      },
      options
    );

    return this.parseResponse(response, VercelDeploymentResponseSchema, "cancelDeployment");
  }

  /**
   * Assigns or restores an alias/domain to an existing deployment (used for rollback and promotions).
   */
  public async assignAlias(
    deploymentId: string,
    alias: string,
    options?: RequestCallOptions
  ): Promise<VercelAliasResponse> {
    const cleanId = encodeURIComponent(deploymentId.trim());
    const url = this.buildUrl(`/v2/deployments/${cleanId}/aliases`);
    const payload = JSON.stringify({ alias: alias.trim() });

    const response = await this.executeRequest(
      {
        method: "POST",
        url,
        body: payload,
        isIdempotent: true // Pointing an alias to a deployment is idempotent
      },
      options
    );

    return this.parseResponse(response, VercelAliasResponseSchema, "assignAlias");
  }

  /**
   * Executes an HTTP request with Bearer authentication, bounded backoff retries,
   * Rate Limit (429) handling, and secret redaction.
   */
  private async executeRequest(
    request: {
      method: "GET" | "POST" | "PATCH" | "DELETE";
      url: string;
      body?: string;
      isIdempotent: boolean;
    },
    options?: RequestCallOptions
  ): Promise<HttpResponse> {
    const effectiveTimeoutMs = options?.timeoutMs ?? this.timeoutMs;
    const maxAttempts = request.isIdempotent ? this.maxRetries + 1 : 1;

    let attempt = 0;
    while (attempt < maxAttempts) {
      attempt++;

      if (options?.signal?.aborted) {
        throw new ProviderError(
          "PROVIDER_TRANSIENT_ERROR",
          "Vercel API request was cancelled via AbortSignal.",
          {},
          undefined,
          "vercel"
        );
      }

      const headers: Record<string, string> = {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": "LaunchFlow-Vercel-Adapter/0.1.0"
      };

      const requestOptions: HttpRequestOptions = {
        method: request.method,
        url: request.url,
        headers,
        body: request.body,
        timeoutMs: effectiveTimeoutMs,
        signal: options?.signal
      };

      try {
        const response = await this.transport.request(requestOptions);

        // Success responses (2xx)
        if (response.statusCode >= 200 && response.statusCode < 300) {
          return response;
        }

        // Handle HTTP 429 Too Many Requests (Rate Limiting)
        if (response.statusCode === 429) {
          if (attempt >= maxAttempts || !request.isIdempotent) {
            throw this.formatHttpError(response, request.url, request.method);
          }
          const retryAfterMs = this.parseRetryAfter(response.headers);
          this.logger?.warn(
            `[vercel-client] Rate limited (429). Retrying after ${retryAfterMs}ms (attempt ${attempt}/${maxAttempts}).`
          );
          await this.sleep(retryAfterMs, options?.signal);
          continue;
        }

        // Transient Server Errors (502, 503, 504)
        if (
          (response.statusCode === 502 ||
            response.statusCode === 503 ||
            response.statusCode === 504) &&
          request.isIdempotent &&
          attempt < maxAttempts
        ) {
          const delayMs = this.calculateJitteredDelay(attempt);
          this.logger?.warn(
            `[vercel-client] Transient server error (${response.statusCode}). Retrying after ${delayMs}ms (attempt ${attempt}/${maxAttempts}).`
          );
          await this.sleep(delayMs, options?.signal);
          continue;
        }

        // Non-retryable HTTP errors (400, 401, 403, 404, 422, un-retried 5xx)
        throw this.formatHttpError(response, request.url, request.method);
      } catch (err: unknown) {
        if (err instanceof ProviderError) {
          throw err;
        }

        const isNetworkError = this.isTransientNetworkError(err);
        if (isNetworkError && request.isIdempotent && attempt < maxAttempts) {
          const delayMs = this.calculateJitteredDelay(attempt);
          this.logger?.warn(
            `[vercel-client] Network error during ${request.method} ${this.redact(request.url)}. Retrying in ${delayMs}ms (attempt ${attempt}/${maxAttempts}).`
          );
          await this.sleep(delayMs, options?.signal);
          continue;
        }

        // If non-idempotent deployment POST fails with network error, fail closed
        if (isNetworkError && !request.isIdempotent) {
          throw new ProviderError(
            "REMOTE_DEPLOYMENT_RECONCILIATION_REQUIRED",
            `Network error occurred while submitting deployment to Vercel: ${this.redact(
              err instanceof Error ? err.message : String(err)
            )}. The remote outcome is uncertain. Reconciliation is required.`,
            { originalError: this.redact(String(err)) },
            "Do not automatically re-trigger. Reconcile with `launchflow run web --resume`.",
            "vercel"
          );
        }

        throw new ProviderError(
          "PROVIDER_TRANSIENT_ERROR",
          `Vercel API request failed: ${this.redact(err instanceof Error ? err.message : String(err))}`,
          { originalError: this.redact(String(err)) },
          undefined,
          "vercel"
        );
      }
    }

    throw new ProviderError(
      "PROVIDER_TRANSIENT_ERROR",
      `Vercel API request exceeded maximum retry limit of ${this.maxRetries}.`,
      {},
      undefined,
      "vercel"
    );
  }

  private buildUrl(path: string, query?: Record<string, string>): string {
    const url = new URL(`${this.baseUrl}${path}`);
    if (this.teamId) {
      url.searchParams.set("teamId", this.teamId);
    }
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null) {
          url.searchParams.set(k, v);
        }
      }
    }
    return url.toString();
  }

  private parseResponse<T>(
    response: HttpResponse,
    schema: { parse: (val: unknown) => T },
    operationName: string
  ): T {
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(response.body);
    } catch {
      throw new ProviderError(
        "PROVIDER_TERMINAL_ERROR",
        `Vercel API returned invalid JSON for operation '${operationName}'. Status: ${response.statusCode}.`,
        { bodyPreview: this.redact(response.body.slice(0, 200)) },
        "Check Vercel API status or contact support.",
        "vercel"
      );
    }

    try {
      return schema.parse(rawJson);
    } catch (parseErr: unknown) {
      throw new ProviderError(
        "PROVIDER_CONFIG_INVALID",
        `Vercel API response did not match expected schema for operation '${operationName}'.`,
        {
          schemaError: parseErr instanceof Error ? parseErr.message : String(parseErr),
          rawJson: this.redact(JSON.stringify(rawJson).slice(0, 500))
        },
        "Verify Vercel API version compatibility.",
        "vercel"
      );
    }
  }

  private formatHttpError(
    response: HttpResponse,
    url: string,
    method: string
  ): ProviderError {
    let parsedMessage = `HTTP ${response.statusCode}`;
    let errorCode = "PROVIDER_TERMINAL_ERROR";

    try {
      const parsed = JSON.parse(response.body);
      if (parsed?.error?.message) {
        parsedMessage = parsed.error.message;
      }
    } catch {
      if (response.body.trim().length > 0) {
        parsedMessage = response.body.slice(0, 150);
      }
    }

    const sanitizedMessage = this.redact(parsedMessage);
    const sanitizedUrl = this.redact(url);

    if (response.statusCode === 401 || response.statusCode === 403) {
      return new ProviderError(
        "PROVIDER_AUTHENTICATION_FAILED",
        `Vercel API authentication failed (${response.statusCode}): ${sanitizedMessage}`,
        { statusCode: response.statusCode, method, url: sanitizedUrl },
        "Verify that VERCEL_TOKEN has valid permissions for the requested project/team.",
        "vercel"
      );
    }

    if (response.statusCode === 404) {
      return new ProviderError(
        "PROVIDER_CONFIG_INVALID",
        `Vercel resource not found (${response.statusCode}): ${sanitizedMessage}`,
        { statusCode: response.statusCode, method, url: sanitizedUrl },
        "Verify that the target project, deployment ID, or domain alias exists.",
        "vercel"
      );
    }

    if (response.statusCode >= 500) {
      errorCode = "PROVIDER_TRANSIENT_ERROR";
    }

    return new ProviderError(
      errorCode as any,
      `Vercel API request [${method} ${sanitizedUrl}] failed with status ${response.statusCode}: ${sanitizedMessage}`,
      { statusCode: response.statusCode, method, url: sanitizedUrl },
      undefined,
      "vercel"
    );
  }

  private parseRetryAfter(headers: Readonly<Record<string, string | string[] | undefined>>): number {
    const raw = headers["retry-after"] || headers["Retry-After"];
    if (!raw) {
      return this.initialRetryDelayMs;
    }
    const val = Array.isArray(raw) ? raw[0] : raw;
    if (!val) {
      return this.initialRetryDelayMs;
    }

    // Try parsing as seconds
    const seconds = parseInt(val, 10);
    if (!isNaN(seconds) && seconds >= 0) {
      return Math.min(this.maxRetryDelayMs, seconds * 1000);
    }

    // Try parsing as HTTP-date
    const dateMs = Date.parse(val);
    if (!isNaN(dateMs)) {
      const diff = dateMs - Date.now();
      return Math.max(100, Math.min(this.maxRetryDelayMs, diff));
    }

    return this.initialRetryDelayMs;
  }

  private calculateJitteredDelay(attempt: number): number {
    const exponential = Math.pow(2, Math.max(0, attempt - 1)) * this.initialRetryDelayMs;
    const bounded = Math.min(this.maxRetryDelayMs, exponential);
    // Add +/- 20% jitter
    const jitterFactor = 0.8 + Math.random() * 0.4;
    return Math.floor(bounded * jitterFactor);
  }

  private isTransientNetworkError(err: unknown): boolean {
    if (!err || typeof err !== "object") return false;
    const msg = (err as Error).message || "";
    return (
      msg.includes("ECONNRESET") ||
      msg.includes("ETIMEDOUT") ||
      msg.includes("EAI_AGAIN") ||
      msg.includes("REQUEST_TIMEOUT") ||
      msg.includes("socket hang up")
    );
  }

  private async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0 || signal?.aborted) return;
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | null = null;
      const onAbort = () => {
        if (timer) clearTimeout(timer);
        resolve();
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      timer = setTimeout(() => {
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
        resolve();
      }, ms);
    });
  }
}

