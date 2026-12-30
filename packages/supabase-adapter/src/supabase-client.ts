/**
 * LaunchFlow Phase 2 — Milestone 2.5B.4: Supabase Management API Client
 *
 * Implements a testable, injectable REST client with:
 * - Bounded GET retries only
 * - Zero blind mutation retries
 * - Strict credential sanitization (never exposes Authorization headers)
 * - Explicit discovery error classification
 * - Asynchronous project status polling
 */

import {
  classifySupabaseError,
  redactSupabaseToken,
  SupabaseApiError
} from "./errors.js";
import type {
  SupabaseClientInterface,
  SupabaseCreateProjectInput,
  SupabaseOrganization,
  SupabasePoolerConfig,
  SupabaseProject,
  SupabaseRestClientOptions
} from "./types.js";

const DEFAULT_BASE_URL = "https://api.supabase.com/v1";
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_GET_RETRIES = 3;

export class SupabaseRestClient implements SupabaseClientInterface {
  private readonly _accessToken: string;
  private readonly _baseUrl: string;
  private readonly _timeoutMs: number;
  private readonly _fetchFn: typeof fetch;

  constructor(options: SupabaseRestClientOptions) {
    this._accessToken = options.accessToken ?? "";
    this._baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
    this._timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this._fetchFn = options.fetchFn ?? globalThis.fetch;
  }

  public get accessToken(): string {
    return this._accessToken;
  }

  // ==========================================================================
  // Low-level HTTP Transport
  // ==========================================================================

  private async _request<T>(
    endpoint: string,
    options: {
      readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
      readonly body?: unknown;
      readonly retryCount?: number;
    } = {}
  ): Promise<T> {
    const method = options.method ?? "GET";
    const isMutation = method !== "GET";
    const url = `${this._baseUrl}${endpoint.startsWith("/") ? endpoint : `/${endpoint}`}`;

    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: `Bearer ${this._accessToken}`
    };

    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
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
      const response = await this._fetchFn(url, requestInit);

      clearTimeout(timer);

      const bodyText = await response.text();

      if (!response.ok) {
        // Retry bounded GET requests on transient 502/503/504
        if (
          !isMutation &&
          (response.status === 502 || response.status === 503 || response.status === 504) &&
          (options.retryCount ?? 0) < MAX_GET_RETRIES
        ) {
          const nextRetry = (options.retryCount ?? 0) + 1;
          await new Promise((resolve) => setTimeout(resolve, nextRetry * 500));
          return this._request<T>(endpoint, { ...options, retryCount: nextRetry });
        }

        const requestId = response.headers.get("cf-ray") ?? response.headers.get("x-request-id") ?? undefined;
        throw classifySupabaseError(response.status, bodyText, this._accessToken, requestId);
      }

      if (!bodyText || bodyText.trim().length === 0) {
        return {} as T;
      }

      try {
        return JSON.parse(bodyText) as T;
      } catch (err: unknown) {
        throw new SupabaseApiError(
          `[SUPABASE_MALFORMED_RESPONSE] Failed to parse JSON response from ${method} ${endpoint}: ${String(err)}`,
          "SUPABASE_MALFORMED_RESPONSE"
        );
      }
    } catch (err: unknown) {
      clearTimeout(timer);

      if (err instanceof SupabaseApiError) {
        throw err;
      }

      const isAbort =
        (err instanceof Error && err.name === "AbortError") ||
        (typeof err === "object" && err !== null && "type" in err && (err as { type: string }).type === "aborted");

      if (isMutation) {
        // Zero blind mutation retries; timeout or network drops during mutation state must preserve UNCERTAIN_REMOTE_STATE
        throw new SupabaseApiError(
          `[SUPABASE_UNCERTAIN_REMOTE_STATE] Remote mutation (${method} ${endpoint}) experienced ambiguous network failure or timeout: ${redactSupabaseToken(String(err), this._accessToken)}. State is uncertain; manual reconciliation is required.`,
          "SUPABASE_UNCERTAIN_REMOTE_STATE",
          {
            recoverySuggestion: "Inspect the Supabase Dashboard to confirm if the operation completed before retrying."
          }
        );
      }

      // Retry GET requests on transient network aborts/timeouts
      if ((options.retryCount ?? 0) < MAX_GET_RETRIES) {
        const nextRetry = (options.retryCount ?? 0) + 1;
        await new Promise((resolve) => setTimeout(resolve, nextRetry * 500));
        return this._request<T>(endpoint, { ...options, retryCount: nextRetry });
      }

      throw new SupabaseApiError(
        `[SUPABASE_NETWORK_ERROR] Network request failed for ${method} ${endpoint}: ${redactSupabaseToken(String(err), this._accessToken)}`,
        "SUPABASE_NETWORK_ERROR"
      );
    }
  }

  // ==========================================================================
  // Management API Methods
  // ==========================================================================

  public async getOrganizations(): Promise<readonly SupabaseOrganization[]> {
    const raw = await this._request<unknown>("/organizations");
    if (!Array.isArray(raw)) {
      throw new SupabaseApiError(
        "[SUPABASE_MALFORMED_RESPONSE] Expected array of organizations from Supabase API.",
        "SUPABASE_MALFORMED_RESPONSE"
      );
    }
    return raw as readonly SupabaseOrganization[];
  }

  public async listProjects(): Promise<readonly SupabaseProject[]> {
    try {
      const raw = await this._request<unknown>("/projects");
      if (!Array.isArray(raw)) {
        throw new SupabaseApiError(
          "[SUPABASE_MALFORMED_RESPONSE] Expected array of projects from Supabase API.",
          "SUPABASE_MALFORMED_RESPONSE"
        );
      }
      return raw as readonly SupabaseProject[];
    } catch (err: unknown) {
      if (err instanceof SupabaseApiError) {
        if (err.code === "SUPABASE_AUTH_FAILED") {
          throw new SupabaseApiError(
            `[SUPABASE_DISCOVERY_AUTH_FAILED] ${err.message}`,
            "SUPABASE_DISCOVERY_AUTH_FAILED",
            { statusCode: err.statusCode, recoverySuggestion: err.recoverySuggestion }
          );
        }
        if (err.code === "SUPABASE_NETWORK_ERROR" || err.code === "SUPABASE_API_ERROR") {
          throw new SupabaseApiError(
            `[SUPABASE_DISCOVERY_NETWORK_FAILED] ${err.message}`,
            "SUPABASE_DISCOVERY_NETWORK_FAILED",
            { statusCode: err.statusCode }
          );
        }
        throw err;
      }
      throw new SupabaseApiError(
        `[SUPABASE_DISCOVERY_NETWORK_FAILED] Project discovery failed: ${redactSupabaseToken(String(err), this._accessToken)}`,
        "SUPABASE_DISCOVERY_NETWORK_FAILED"
      );
    }
  }

  public async getProject(ref: string): Promise<SupabaseProject> {
    if (!ref || ref.trim().length === 0) {
      throw new SupabaseApiError(
        "[SUPABASE_VALIDATION_FAILED] Project reference is required.",
        "SUPABASE_VALIDATION_FAILED"
      );
    }
    return this._request<SupabaseProject>(`/projects/${encodeURIComponent(ref.trim())}`);
  }

  public async createProject(input: SupabaseCreateProjectInput): Promise<SupabaseProject> {
    if (!input.name || input.name.trim().length === 0) {
      throw new SupabaseApiError(
        "[SUPABASE_VALIDATION_FAILED] Project name is required.",
        "SUPABASE_VALIDATION_FAILED"
      );
    }
    if (!input.organization_id || input.organization_id.trim().length === 0) {
      throw new SupabaseApiError(
        "[SUPABASE_VALIDATION_FAILED] Organization ID is required.",
        "SUPABASE_VALIDATION_FAILED"
      );
    }
    if (!input.region || input.region.trim().length === 0) {
      throw new SupabaseApiError(
        "[REGION_SELECTION_REQUIRED] Target AWS region is required to provision Supabase project.",
        "REGION_SELECTION_REQUIRED"
      );
    }
    if (!input.db_pass || input.db_pass.trim().length === 0) {
      throw new SupabaseApiError(
        "[SUPABASE_VALIDATION_FAILED] Database password is required to create Supabase project.",
        "SUPABASE_VALIDATION_FAILED"
      );
    }

    const payload: Record<string, string> = {
      name: input.name.trim(),
      organization_id: input.organization_id.trim(),
      region: input.region.trim(),
      db_pass: input.db_pass
    };

    if (input.plan) {
      payload.plan = input.plan.trim();
    }

    return this._request<SupabaseProject>("/projects", {
      method: "POST",
      body: payload
    });
  }

  public async getPoolerConfig(ref: string): Promise<readonly SupabasePoolerConfig[]> {
    if (!ref || ref.trim().length === 0) {
      throw new SupabaseApiError(
        "[SUPABASE_VALIDATION_FAILED] Project reference is required to retrieve pooler config.",
        "SUPABASE_VALIDATION_FAILED"
      );
    }
    const raw = await this._request<unknown>(
      `/projects/${encodeURIComponent(ref.trim())}/config/database/pooler`
    );
    if (!Array.isArray(raw)) {
      throw new SupabaseApiError(
        "[SUPABASE_MALFORMED_RESPONSE] Expected array of pooler configurations from Supabase API.",
        "SUPABASE_MALFORMED_RESPONSE"
      );
    }
    return raw as readonly SupabasePoolerConfig[];
  }

  public async resetDatabasePassword(ref: string, newPassword: string): Promise<void> {
    if (!ref || ref.trim().length === 0) {
      throw new SupabaseApiError(
        "[SUPABASE_VALIDATION_FAILED] Project reference is required to reset database password.",
        "SUPABASE_VALIDATION_FAILED"
      );
    }
    if (!newPassword || newPassword.trim().length === 0) {
      throw new SupabaseApiError(
        "[SUPABASE_VALIDATION_FAILED] New password cannot be empty.",
        "SUPABASE_VALIDATION_FAILED"
      );
    }

    await this._request<void>(`/projects/${encodeURIComponent(ref.trim())}/database/password`, {
      method: "PUT",
      body: { password: newPassword }
    });
  }

  public async pollProjectUntilReady(
    ref: string,
    maxWaitMs: number = 180000,
    pollIntervalMs: number = 3000
  ): Promise<SupabaseProject> {
    const startTime = Date.now();

    while (Date.now() - startTime < maxWaitMs) {
      try {
        const project = await this.getProject(ref);
        const status = (project.status ?? "").toUpperCase();

        if (status === "ACTIVE_HEALTHY") {
          return project;
        }

        if (status === "FAILED") {
          throw new SupabaseApiError(
            `[SUPABASE_API_ERROR] Supabase project provisioning failed remotely with status: ${project.status}`,
            "SUPABASE_API_ERROR",
            {
              recoverySuggestion: "Inspect the project logs in the Supabase Dashboard."
            }
          );
        }
      } catch (err: unknown) {
        if (err instanceof SupabaseApiError && err.code === "SUPABASE_API_ERROR") {
          throw err;
        }
        // Non-fatal transient errors during status polling can be tolerated until timeout
      }

      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }

    throw new SupabaseApiError(
      `[SUPABASE_UNCERTAIN_REMOTE_STATE] Supabase project '${ref}' readiness polling timed out after ${maxWaitMs}ms. Project creation was initiated, but ACTIVE_HEALTHY state could not be verified.`,
      "SUPABASE_UNCERTAIN_REMOTE_STATE",
      {
        recoverySuggestion: "Check the Supabase Dashboard to confirm project status once background setup finishes."
      }
    );
  }
}
