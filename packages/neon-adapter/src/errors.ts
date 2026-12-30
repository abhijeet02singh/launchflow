import { LaunchFlowError } from "@launchflow/core";

export type NeonErrorCode =
  | "NEON_AUTH_FAILED"
  | "NEON_RATE_LIMITED"
  | "NEON_RESOURCE_LOCKED"
  | "NEON_QUOTA_EXCEEDED"
  | "NEON_RESOURCE_NOT_FOUND"
  | "NEON_VALIDATION_FAILED"
  | "NEON_UNCERTAIN_REMOTE_STATE"
  | "NEON_API_ERROR"
  | "NEON_NETWORK_ERROR";

export class NeonApiError extends LaunchFlowError {
  public readonly statusCode?: number | undefined;
  public readonly rawCode?: string | undefined;
  public readonly requestId?: string | undefined;

  constructor(
    message: string,
    code: NeonErrorCode,
    options: {
      readonly statusCode?: number | undefined;
      readonly rawCode?: string | undefined;
      readonly requestId?: string | undefined;
      readonly recoverySuggestion?: string | undefined;
    } = {}
  ) {
    super(message, code, options.recoverySuggestion);
    this.name = "NeonApiError";
    this.statusCode = options.statusCode;
    this.rawCode = options.rawCode;
    this.requestId = options.requestId;
  }
}

/**
 * Sanitizes arbitrary text by redacting any occurrences of the Neon API key.
 */
export function redactNeonApiKey(text: string, apiKey?: string): string {
  if (!text || !apiKey || apiKey.trim().length === 0) {
    return text;
  }
  return text.split(apiKey.trim()).join("[REDACTED_NEON_KEY]");
}

/**
 * Classifies an HTTP response status and raw Neon error code into a strongly-typed NeonApiError.
 */
export function classifyNeonError(
  statusCode: number,
  bodyText: string,
  apiKey?: string,
  requestId?: string
): NeonApiError {
  const sanitizedBody = redactNeonApiKey(bodyText, apiKey);
  let parsedMessage = sanitizedBody;
  let rawCode: string | undefined = undefined;

  try {
    const json = JSON.parse(bodyText);
    if (json && typeof json === "object") {
      if (typeof json.message === "string") {
        parsedMessage = redactNeonApiKey(json.message, apiKey);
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
      return new NeonApiError(
        `[NEON_AUTH_FAILED] Authentication failed: ${parsedMessage}`,
        "NEON_AUTH_FAILED",
        {
          statusCode,
          rawCode,
          requestId,
          recoverySuggestion: "Verify your NEON_API_KEY environment variable or regenerate an API key in the Neon console."
        }
      );
    case 403:
      if (rawCode === "quota_exceeded" || parsedMessage.toLowerCase().includes("quota")) {
        return new NeonApiError(
          `[NEON_QUOTA_EXCEEDED] Operation exceeded Neon account quota: ${parsedMessage}`,
          "NEON_QUOTA_EXCEEDED",
          {
            statusCode,
            rawCode,
            requestId,
            recoverySuggestion: "Check project limits or subscription tier in the Neon console."
          }
        );
      }
      return new NeonApiError(
        `[NEON_AUTH_FAILED] Forbidden: ${parsedMessage}`,
        "NEON_AUTH_FAILED",
        {
          statusCode,
          rawCode,
          requestId,
          recoverySuggestion: "Ensure the active API key has permissions in the targeted organization."
        }
      );
    case 404:
      return new NeonApiError(
        `[NEON_RESOURCE_NOT_FOUND] Resource not found: ${parsedMessage}`,
        "NEON_RESOURCE_NOT_FOUND",
        {
          statusCode,
          rawCode,
          requestId,
          recoverySuggestion: "Ensure the target project ID, branch ID, or database name exists in Neon."
        }
      );
    case 423:
      return new NeonApiError(
        `[NEON_RESOURCE_LOCKED] Resource is currently locked: ${parsedMessage}`,
        "NEON_RESOURCE_LOCKED",
        {
          statusCode,
          rawCode,
          requestId,
          recoverySuggestion: "The resource is undergoing an asynchronous operation. Wait for ongoing operations to complete."
        }
      );
    case 429:
      return new NeonApiError(
        `[NEON_RATE_LIMITED] Rate limit reached: ${parsedMessage}`,
        "NEON_RATE_LIMITED",
        {
          statusCode,
          rawCode,
          requestId,
          recoverySuggestion: "Neon API rate limit reached (700 req/min). Throttle requests."
        }
      );
    case 400:
      return new NeonApiError(
        `[NEON_VALIDATION_FAILED] Invalid request parameters: ${parsedMessage}`,
        "NEON_VALIDATION_FAILED",
        {
          statusCode,
          rawCode,
          requestId,
          recoverySuggestion: "Verify project name, region ID, and compute parameters."
        }
      );
    default:
      return new NeonApiError(
        `[NEON_API_ERROR] Neon API error (${statusCode}): ${parsedMessage}`,
        "NEON_API_ERROR",
        {
          statusCode,
          rawCode,
          requestId,
          recoverySuggestion: "Retry after transient errors or check the Neon status page."
        }
      );
  }
}

