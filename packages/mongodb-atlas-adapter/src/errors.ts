/**
 * LaunchFlow Phase 2 — Milestone 2.5C.2: MongoDB Atlas Error Classes & Redaction
 */

import { LaunchFlowError } from "@launchflow/core";

export class AtlasApiError extends LaunchFlowError {
  public readonly statusCode?: number | undefined;
  public readonly atlasErrorCode?: string | undefined;

  constructor(
    message: string,
    code: string,
    options?: {
      readonly statusCode?: number | undefined;
      readonly atlasErrorCode?: string | undefined;
      readonly recoverySuggestion?: string | undefined;
      readonly cause?: unknown;
    }
  ) {
    const sanitized = redactAtlasCredentials(message);
    const formatted = sanitized.startsWith(`[${code}]`) ? sanitized : `[${code}] ${sanitized}`;
    super(formatted, code, options?.recoverySuggestion);
    this.name = "AtlasApiError";
    this.statusCode = options?.statusCode;
    this.atlasErrorCode = options?.atlasErrorCode;
  }
}

/**
 * Redacts tokens, client secrets, private keys, authorization headers,
 * and embedded passwords from messages and stack traces.
 */
export function redactAtlasCredentials(message: string): string {
  if (!message || typeof message !== "string") {
    return "";
  }

  return message
    // Redact Bearer tokens
    .replace(/Bearer\s+[A-Za-z0-9_\-\.]+/gi, "Bearer [REDACTED_ATLAS_TOKEN]")
    // Redact Digest headers
    .replace(/Digest\s+username="[^"]*"/gi, 'Digest username="[REDACTED]"')
    .replace(/response="[^"]*"/gi, 'response="[REDACTED]"')
    // Redact client_secret / privateKey in query or JSON
    .replace(/(client_secret|clientSecret|privateKey|private_key|password)["':\s=]+([^"',\s}&]+)/gi, '$1="[REDACTED]"')
    // Redact MongoDB connection string passwords: mongodb://user:pass@host or mongodb+srv://user:pass@host
    .replace(/(mongodb(?:\+srv)?:\/\/[^:]+:)([^@]+)(@)/gi, "$1[REDACTED_PASSWORD]$3");
}

/**
 * Classifies an HTTP status code and raw response into a deterministic LaunchFlow error code.
 */
export function classifyAtlasError(
  status: number,
  bodyText: string,
  defaultMessage: string
): { code: string; message: string; recoverySuggestion?: string } {
  let parsedMessage = defaultMessage;
  let atlasCode: string | undefined = undefined;

  try {
    const json = JSON.parse(bodyText);
    if (json && typeof json === "object") {
      if (typeof json.detail === "string" && json.detail.trim()) {
        parsedMessage = json.detail.trim();
      } else if (typeof json.message === "string" && json.message.trim()) {
        parsedMessage = json.message.trim();
      } else if (typeof json.error === "string" && json.error.trim()) {
        parsedMessage = json.error.trim();
      }

      if (typeof json.errorCode === "string") {
        atlasCode = json.errorCode;
      }
    }
  } catch {
    // Non-JSON response, keep default message
  }

  const safeMsg = redactAtlasCredentials(parsedMessage);

  switch (status) {
    case 400:
      return {
        code: "ATLAS_BAD_REQUEST",
        message: safeMsg || "Bad Request to MongoDB Atlas Administration API.",
        recoverySuggestion: "Check request parameters for invalid or unsupported configurations."
      };
    case 401:
      return {
        code: "ATLAS_AUTH_FAILED",
        message: safeMsg || "Authentication failed against MongoDB Atlas API.",
        recoverySuggestion: "Verify that your MONGODB_ATLAS_CLIENT_ID/SECRET or PUBLIC_KEY/PRIVATE_KEY are correct and active."
      };
    case 403:
      return {
        code: "ATLAS_INSUFFICIENT_PERMISSIONS",
        message: safeMsg || "Access forbidden. Insufficient permissions in MongoDB Atlas.",
        recoverySuggestion: "Grant the required Organization or Project role (e.g. GROUP_OWNER, GROUP_DATABASE_ACCESS_ADMIN, GROUP_NETWORK_ACCESS_MANAGER)."
      };
    case 404:
      return {
        code: "ATLAS_RESOURCE_NOT_FOUND",
        message: safeMsg || "The requested Atlas resource was not found.",
        recoverySuggestion: "Verify that the organization, project, or cluster identifier exists."
      };
    case 409:
      return {
        code: "ATLAS_RESOURCE_CONFLICT",
        message: safeMsg || "Resource conflict in MongoDB Atlas.",
        recoverySuggestion: "The resource (such as a database user or project) already exists with that name."
      };
    case 429:
      return {
        code: "ATLAS_RATE_LIMITED",
        message: safeMsg || "MongoDB Atlas API rate limit exceeded.",
        recoverySuggestion: "Wait until the rate limit window resets before making additional API calls."
      };
    default:
      if (status >= 500) {
        return {
          code: "ATLAS_SERVER_ERROR",
          message: safeMsg || "MongoDB Atlas internal server error.",
          recoverySuggestion: "Check https://status.mongodb.com or try again later."
        };
      }
      return {
        code: "ATLAS_API_ERROR",
        message: safeMsg || `Atlas API request failed with status ${status}.`
      };
  }
}
