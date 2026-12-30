/**
 * LaunchFlow Phase 2 — Milestone 2.5B.4: Supabase Error Classification & Sanitization
 */

import { LaunchFlowError } from "@launchflow/core";

export type SupabaseErrorCode =
  | "SUPABASE_AUTH_FAILED"
  | "SUPABASE_RATE_LIMITED"
  | "SUPABASE_RESOURCE_LOCKED"
  | "SUPABASE_QUOTA_EXCEEDED"
  | "SUPABASE_RESOURCE_NOT_FOUND"
  | "SUPABASE_VALIDATION_FAILED"
  | "SUPABASE_UNCERTAIN_REMOTE_STATE"
  | "SUPABASE_API_ERROR"
  | "SUPABASE_NETWORK_ERROR"
  | "SUPABASE_DISCOVERY_NETWORK_FAILED"
  | "SUPABASE_DISCOVERY_AUTH_FAILED"
  | "SUPABASE_MALFORMED_RESPONSE"
  | "SUPABASE_PAGINATION_INCOMPLETE"
  | "SUPABASE_POOLER_DISABLED"
  | "SUPABASE_POOLER_HOST_MISSING"
  | "SUPABASE_POOLER_HOST_UNTRUSTED"
  | "SUPABASE_POOLER_PORT_INVALID"
  | "SUPABASE_POOLER_PORT_MISMATCH"
  | "SUPABASE_POOLER_MODE_INVALID"
  | "SUPABASE_POOLER_MODE_INCOMPATIBLE"
  | "SUPABASE_ORG_SELECTION_REQUIRED"
  | "REGION_SELECTION_REQUIRED"
  | "PLAN_SELECTION_REQUIRED"
  | "UNLINK_OWNERSHIP_UNVERIFIED"
  | "UNLINK_PROVIDER_MISMATCH"
  | "UNLINK_PROJECT_ROOT_MISMATCH"
  | "UNLINK_PROJECT_ROOT_INVALID"
  | "UNLINK_SYMLINK_REJECTED"
  | "UNLINK_INVALID_TARGET"
  | "UNLINK_INVALID_CONTAINMENT"
  | "UNLINK_PATH_TRAVERSAL_DETECTED";

export class SupabaseApiError extends LaunchFlowError {
  public readonly statusCode?: number | undefined;
  public readonly rawCode?: string | undefined;
  public readonly requestId?: string | undefined;
  public readonly recoverySuggestion?: string | undefined;

  constructor(
    message: string,
    code: SupabaseErrorCode,
    options: {
      readonly statusCode?: number | undefined;
      readonly rawCode?: string | undefined;
      readonly requestId?: string | undefined;
      readonly recoverySuggestion?: string | undefined;
    } = {}
  ) {
    super(message, code, options.recoverySuggestion);
    this.name = "SupabaseApiError";
    this.statusCode = options.statusCode;
    this.rawCode = options.rawCode;
    this.requestId = options.requestId;
    this.recoverySuggestion = options.recoverySuggestion;
  }
}

/**
 * Sanitizes arbitrary text by redacting any occurrences of the Supabase access token.
 */
export function redactSupabaseToken(text: string, token?: string): string {
  if (!text) {
    return "";
  }
  let sanitized = text;
  if (token && token.trim().length > 0) {
    sanitized = sanitized.split(token.trim()).join("[REDACTED_SUPABASE_TOKEN]");
  }
  // Also redact any Bearer sbp_... tokens found
  sanitized = sanitized.replace(/Bearer\s+sbp_[a-zA-Z0-9_-]+/gi, "Bearer [REDACTED_SUPABASE_TOKEN]");
  sanitized = sanitized.replace(/sbp_[a-zA-Z0-9_-]+/gi, "[REDACTED_SUPABASE_TOKEN]");
  // Also redact database URI credentials: postgres://user:pass@host
  sanitized = sanitized.replace(/postgres(?:ql)?:\/\/([^:]+):([^@]+)@/gi, "postgres://$1:***@");
  return sanitized;
}

/**
 * Classifies an HTTP response status and raw Supabase error message into a strongly-typed SupabaseApiError.
 */
export function classifySupabaseError(
  statusCode: number,
  bodyText: string,
  token?: string,
  requestId?: string
): SupabaseApiError {
  const sanitizedBody = redactSupabaseToken(bodyText, token);
  let parsedMessage = sanitizedBody;
  let rawCode: string | undefined = undefined;

  try {
    const json = JSON.parse(bodyText);
    if (json && typeof json === "object") {
      if (typeof json.message === "string") {
        parsedMessage = redactSupabaseToken(json.message, token);
      } else if (typeof json.error === "string") {
        parsedMessage = redactSupabaseToken(json.error, token);
      } else if (typeof json.msg === "string") {
        parsedMessage = redactSupabaseToken(json.msg, token);
      }
      if (typeof json.code === "string") {
        rawCode = json.code;
      }
    }
  } catch {
    // Keep fallback sanitized body
  }

  switch (statusCode) {
    case 401:
      return new SupabaseApiError(
        `[SUPABASE_AUTH_FAILED] Authentication failed: ${parsedMessage}`,
        "SUPABASE_AUTH_FAILED",
        {
          statusCode,
          rawCode,
          requestId,
          recoverySuggestion: "Verify your SUPABASE_ACCESS_TOKEN environment variable in the Supabase Dashboard (Account -> Access Tokens)."
        }
      );

    case 403:
      if (
        rawCode === "quota_exceeded" ||
        parsedMessage.toLowerCase().includes("quota") ||
        parsedMessage.toLowerCase().includes("limit")
      ) {
        return new SupabaseApiError(
          `[SUPABASE_QUOTA_EXCEEDED] Operation exceeded Supabase account quota: ${parsedMessage}`,
          "SUPABASE_QUOTA_EXCEEDED",
          {
            statusCode,
            rawCode,
            requestId,
            recoverySuggestion: "Check project limits or organization billing tier in the Supabase Dashboard."
          }
        );
      }
      return new SupabaseApiError(
        `[SUPABASE_AUTH_FAILED] Forbidden: ${parsedMessage}`,
        "SUPABASE_AUTH_FAILED",
        {
          statusCode,
          rawCode,
          requestId,
          recoverySuggestion: "Verify that your access token has sufficient organization and project management permissions."
        }
      );

    case 404:
      return new SupabaseApiError(
        `[SUPABASE_RESOURCE_NOT_FOUND] Supabase resource not found: ${parsedMessage}`,
        "SUPABASE_RESOURCE_NOT_FOUND",
        {
          statusCode,
          rawCode,
          requestId,
          recoverySuggestion: "Verify project reference ID or resource existence in the Supabase Dashboard."
        }
      );

    case 409:
    case 423:
      return new SupabaseApiError(
        `[SUPABASE_RESOURCE_LOCKED] Supabase resource is locked or in conflict: ${parsedMessage}`,
        "SUPABASE_RESOURCE_LOCKED",
        {
          statusCode,
          rawCode,
          requestId,
          recoverySuggestion: "Wait for the current operation or state transition on the Supabase project to finish."
        }
      );

    case 422:
      if (parsedMessage.toLowerCase().includes("quota") || parsedMessage.toLowerCase().includes("limit")) {
        return new SupabaseApiError(
          `[SUPABASE_QUOTA_EXCEEDED] Supabase project limit reached: ${parsedMessage}`,
          "SUPABASE_QUOTA_EXCEEDED",
          {
            statusCode,
            rawCode,
            requestId,
            recoverySuggestion: "Check your organization project limits or upgrade your plan."
          }
        );
      }
      return new SupabaseApiError(
        `[SUPABASE_VALIDATION_FAILED] Request validation failed: ${parsedMessage}`,
        "SUPABASE_VALIDATION_FAILED",
        {
          statusCode,
          rawCode,
          requestId,
          recoverySuggestion: "Verify project creation parameters such as region and name."
        }
      );

    case 429:
      return new SupabaseApiError(
        `[SUPABASE_RATE_LIMITED] Rate limit exceeded on Supabase Management API: ${parsedMessage}`,
        "SUPABASE_RATE_LIMITED",
        {
          statusCode,
          rawCode,
          requestId,
          recoverySuggestion: "Wait for the rate limit window to reset before retrying."
        }
      );

    default:
      if (statusCode >= 500) {
        return new SupabaseApiError(
          `[SUPABASE_API_ERROR] Supabase API server error (${statusCode}): ${parsedMessage}`,
          "SUPABASE_API_ERROR",
          {
            statusCode,
            rawCode,
            requestId,
            recoverySuggestion: "Check https://status.supabase.com or retry when the service stabilizes."
          }
        );
      }
      return new SupabaseApiError(
        `[SUPABASE_API_ERROR] Supabase API error (${statusCode}): ${parsedMessage}`,
        "SUPABASE_API_ERROR",
        {
          statusCode,
          rawCode,
          requestId
        }
      );
  }
}
