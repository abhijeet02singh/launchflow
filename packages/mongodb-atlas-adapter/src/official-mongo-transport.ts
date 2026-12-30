/**
 * LaunchFlow Phase 2 — Milestone 2.5C.3B: Official MongoDB Driver Transport
 *
 * Implements the real MongoDB driver transport using the official Node.js `mongodb` package.
 * Enforces mandatory TLS, strict certificate validation, read-only ping execution,
 * cooperative timeouts, signal-aware teardown, and sanitized error classification.
 */

import { performance } from "node:perf_hooks";
import { MongoClient, type MongoClientOptions } from "mongodb";
import {
  LaunchFlowError,
  parseMongoConnectionUri,
  type MongoPingResult,
  type MongoTransportDriver,
  type MongoTransportOptions,
  type ParsedMongoUri
} from "@launchflow/core";

// ============================================================================
// 1. MongoClient Abstraction Seam for Offline Verification Testing
// ============================================================================

export interface MongoClientCommandResult {
  readonly ok?: number | boolean | unknown;
  readonly version?: string | undefined;
  [key: string]: unknown;
}

export interface MongoClientDbLike {
  command(command: Record<string, unknown>): Promise<MongoClientCommandResult>;
}

export interface MongoClientLike {
  connect(): Promise<this>;
  db(dbName?: string): MongoClientDbLike;
  close(force?: boolean): Promise<void>;
}

export type MongoClientFactory = (
  uri: string,
  options?: MongoClientOptions
) => MongoClientLike;

export interface OfficialMongoTransportDriverOptions {
  readonly clientFactory?: MongoClientFactory | undefined;
  readonly defaultTimeoutMs?: number | undefined;
  readonly monotonicClock?: (() => number) | undefined;
}

// ============================================================================
// 2. Official MongoDB Transport Driver Implementation
// ============================================================================

export class OfficialMongoTransportDriver implements MongoTransportDriver {
  private readonly _clientFactory: MongoClientFactory;
  private readonly _defaultTimeoutMs: number;
  private _monotonicClock: () => number;
  private _client: MongoClientLike | null = null;
  private _isClosed = false;
  private _isConnecting = false;

  public constructor(options?: OfficialMongoTransportDriverOptions) {
    this._clientFactory =
      options?.clientFactory ??
      ((uri: string, opts?: MongoClientOptions) => new MongoClient(uri, opts));
    this._defaultTimeoutMs = options?.defaultTimeoutMs ?? 5_000;
    this._monotonicClock = options?.monotonicClock ?? (() => performance.now());
  }

  /**
   * Testing seam: injects a deterministic monotonic clock source.
   */
  public setMonotonicClockForTesting(clock: () => number): void {
    this._monotonicClock = clock;
  }

  /**
   * Connects to MongoDB using official driver with validated secure TLS options.
   */
  public async connect(uri: string, options?: MongoTransportOptions): Promise<void> {
    if (this._isClosed) {
      throw new LaunchFlowError(
        "[TRANSPORT_CLOSED] Cannot connect: transport has already been closed.",
        "TRANSPORT_CLOSED"
      );
    }

    if (options?.signal?.aborted) {
      throw new LaunchFlowError(
        "[VERIFICATION_CANCELLED] Connection aborted by signal before execution.",
        "VERIFICATION_CANCELLED"
      );
    }

    // 1. Validate connection URI and enforce strict TLS security rules
    const parsedUri = this._validateAndAssertTlsSecurity(uri);

    // 2. Build secure driver options (strict TLS, certificate validation, timeouts)
    const timeoutMs = options?.timeoutMs ?? this._defaultTimeoutMs;
    const clientOptions = this._buildSecureClientOptions(parsedUri, timeoutMs);

    // 3. Construct client instance
    let client: MongoClientLike;
    try {
      client = this._clientFactory(uri, clientOptions);
    } catch (err: unknown) {
      throw this._classifyAndSanitizeError(err, "DRIVER_UNAVAILABLE");
    }

    this._client = client;
    this._isConnecting = true;

    // 4. Setup cancellation listener
    let onAbortListener: (() => void) | undefined;
    if (options?.signal) {
      onAbortListener = () => {
        // Asynchronously teardown the connecting client immediately
        client.close(true).catch(() => {});
      };
      options.signal.addEventListener("abort", onAbortListener, { once: true });
    }

    try {
      // Connect to server
      await client.connect();

      this._isConnecting = false;

      // Handle race condition: check if aborted or closed while connecting was in flight
      if (this._isClosed || options?.signal?.aborted) {
        await client.close(true).catch(() => {});
        this._client = null;
        throw new LaunchFlowError(
          "[VERIFICATION_CANCELLED] Connection completed after cancellation signal; connection closed.",
          "VERIFICATION_CANCELLED"
        );
      }
    } catch (err: unknown) {
      this._isConnecting = false;
      // Close client on failure
      await client.close(true).catch(() => {});
      this._client = null;

      if (options?.signal?.aborted) {
        throw new LaunchFlowError(
          "[VERIFICATION_CANCELLED] Connection aborted by caller signal.",
          "VERIFICATION_CANCELLED"
        );
      }

      throw this._classifyAndSanitizeError(err);
    } finally {
      if (options?.signal && onAbortListener) {
        options.signal.removeEventListener("abort", onAbortListener);
      }
    }
  }

  /**
   * Executes strictly read-only MongoDB ping command: { ping: 1 }.
   * No other database commands, writes, or collection access are permitted.
   */
  public async ping(options?: MongoTransportOptions): Promise<MongoPingResult> {
    if (this._isClosed || !this._client) {
      throw new LaunchFlowError(
        "[TRANSPORT_NOT_CONNECTED] Cannot ping: transport is not connected or has been closed.",
        "TRANSPORT_NOT_CONNECTED"
      );
    }

    if (options?.signal?.aborted) {
      throw new LaunchFlowError(
        "[VERIFICATION_CANCELLED] Ping aborted by signal before command execution.",
        "VERIFICATION_CANCELLED"
      );
    }

    const client = this._client;
    let onAbortListener: (() => void) | undefined;
    if (options?.signal) {
      onAbortListener = () => {
        client.close(true).catch(() => {});
      };
      options.signal.addEventListener("abort", onAbortListener, { once: true });
    }

    const startTime = this._monotonicClock();
    try {
      // Execute exclusively { ping: 1 } on the admin database
      const commandResult = await client.db("admin").command({ ping: 1 });
      const elapsed = this._monotonicClock() - startTime;
      const latencyMs = Math.max(0, Math.round(elapsed));

      if (options?.signal?.aborted || this._isClosed) {
        throw new LaunchFlowError(
          "[VERIFICATION_CANCELLED] Ping completed after cancellation signal.",
          "VERIFICATION_CANCELLED"
        );
      }

      const okValue = commandResult?.ok;
      const isOk = okValue === 1 || okValue === true || Number(okValue) === 1;

      return {
        ok: isOk ? 1 : 0,
        roundTripLatencyMs: latencyMs,
        serverVersion: typeof commandResult.version === "string" ? commandResult.version : undefined
      };
    } catch (err: unknown) {
      if (options?.signal?.aborted) {
        throw new LaunchFlowError(
          "[VERIFICATION_CANCELLED] Ping aborted by caller signal.",
          "VERIFICATION_CANCELLED"
        );
      }

      throw this._classifyAndSanitizeError(err);
    } finally {
      if (options?.signal && onAbortListener) {
        options.signal.removeEventListener("abort", onAbortListener);
      }
    }
  }

  /**
   * Closes active MongoClient resources cleanly and idempotently.
   */
  public async close(force: boolean = false): Promise<void> {
    this._isClosed = true;

    if (!this._client) {
      return;
    }

    const clientToClose = this._client;
    this._client = null;

    try {
      await clientToClose.close(force);
    } catch {
      // Best-effort cleanup: avoid unhandled promise rejection during teardown
    }
  }

  /**
   * Returns whether the transport has been closed.
   */
  public get isClosed(): boolean {
    return this._isClosed;
  }

  // ==========================================================================
  // 3. Private TLS Validation & Security Enforcement
  // ==========================================================================

  private _validateAndAssertTlsSecurity(uri: string): ParsedMongoUri {
    let parsed: ParsedMongoUri;
    try {
      parsed = parseMongoConnectionUri(uri);
    } catch (err: unknown) {
      throw this._classifyAndSanitizeError(err);
    }

    const isSrv = parsed.scheme === "mongodb+srv";
    const tlsParam = this._getFirstParam(parsed.queryParams, "tls");
    const sslParam = this._getFirstParam(parsed.queryParams, "ssl");
    const tlsInsecureParam = this._getFirstParam(parsed.queryParams, "tlsInsecure");
    const tlsAllowInvalidCerts = this._getFirstParam(parsed.queryParams, "tlsAllowInvalidCertificates");
    const tlsAllowInvalidHostnames = this._getFirstParam(parsed.queryParams, "tlsAllowInvalidHostnames");

    // 1. Detect conflicting TLS options
    if (tlsParam && sslParam && tlsParam !== sslParam) {
      throw new LaunchFlowError(
        "[TLS_CONFIGURATION_ERROR] Conflicting TLS options: both 'tls' and 'ssl' query parameters specified with differing values.",
        "TLS_CONFIGURATION_ERROR"
      );
    }

    // 2. Reject explicit disabling of TLS
    if (tlsParam === "false" || sslParam === "false") {
      throw new LaunchFlowError(
        "[INSECURE_TLS_REJECTED] Plaintext connection rejected: tls=false or ssl=false is strictly prohibited.",
        "INSECURE_TLS_REJECTED"
      );
    }

    // 3. Reject insecure bypasses
    if (
      tlsInsecureParam === "true" ||
      tlsInsecureParam === "1" ||
      tlsAllowInvalidCerts === "true" ||
      tlsAllowInvalidCerts === "1" ||
      tlsAllowInvalidHostnames === "true" ||
      tlsAllowInvalidHostnames === "1"
    ) {
      throw new LaunchFlowError(
        "[INSECURE_TLS_REJECTED] Insecure TLS options (tlsInsecure, tlsAllowInvalidCertificates, tlsAllowInvalidHostnames) are strictly prohibited.",
        "INSECURE_TLS_REJECTED"
      );
    }

    // 4. Assert TLS enablement for standard mongodb://
    // mongodb+srv:// implicitly requires TLS by MongoDB specification
    if (!isSrv) {
      const hasTls = tlsParam === "true" || sslParam === "true";
      if (!hasTls) {
        throw new LaunchFlowError(
          "[INSECURE_TLS_REJECTED] TLS is mandatory for all database connections. Standard 'mongodb://' URIs must specify 'tls=true' or 'ssl=true'.",
          "INSECURE_TLS_REJECTED"
        );
      }
    }

    return parsed;
  }

  private _buildSecureClientOptions(
    _parsedUri: ParsedMongoUri,
    timeoutMs: number
  ): MongoClientOptions {
    return {
      tls: true,
      serverSelectionTimeoutMS: timeoutMs,
      connectTimeoutMS: timeoutMs,
      socketTimeoutMS: timeoutMs,
      maxPoolSize: 1,
      minPoolSize: 0,
      // Strict certificate validation defaults (rejectUnauthorized = true)
      tlsAllowInvalidCertificates: false,
      tlsAllowInvalidHostnames: false,
      tlsInsecure: false
    };
  }

  private _getFirstParam(
    params: Map<string, string | readonly string[]>,
    key: string
  ): string | undefined {
    const val = params.get(key);
    if (Array.isArray(val)) {
      return val[0];
    }
    return typeof val === "string" ? val : undefined;
  }

  // ==========================================================================
  // 4. Error Classification & Credential Redaction
  // ==========================================================================

  private _classifyAndSanitizeError(err: unknown, fallbackCode?: string): Error {
    if (!err) {
      return new LaunchFlowError(
        "[READ_ONLY_PROBE_FAILED] Unknown probe failure occurred.",
        "READ_ONLY_PROBE_FAILED"
      );
    }

    const rawMessage = err instanceof Error ? err.message : String(err);
    const sanitizedMsg = this._sanitizeString(rawMessage);
    const errObj = typeof err === "object" && err !== null ? (err as Record<string, unknown>) : {};
    const errName = typeof errObj.name === "string" ? errObj.name : "";
    const errCode = errObj.code;
    const codeName = typeof errObj.codeName === "string" ? errObj.codeName : "";
    const lowerMsg = sanitizedMsg.toLowerCase();

    // Preserve existing LaunchFlowError if already sanitized and typed
    if (err instanceof LaunchFlowError) {
      return new LaunchFlowError(sanitizedMsg, err.code, err.actionableHint);
    }

    // 1. Authentication failure (Code 18)
    if (
      errCode === 18 ||
      errCode === "18" ||
      codeName === "AuthenticationFailed" ||
      lowerMsg.includes("authentication failed") ||
      lowerMsg.includes("code: 18") ||
      lowerMsg.includes("code 18")
    ) {
      const authErr = new LaunchFlowError(
        "[AUTH_FAILED] Database authentication failed. Verify database user credentials.",
        "AUTH_FAILED"
      );
      (authErr as any).code = 18;
      (authErr as any).errorCode = "18";
      return authErr;
    }

    // 2. DNS / SRV Resolution Failure
    if (
      lowerMsg.includes("querytxt etimeout") ||
      lowerMsg.includes("enotfound") ||
      lowerMsg.includes("eai_again") ||
      lowerMsg.includes("dns resolution") ||
      (errName === "MongoServerSelectionError" && lowerMsg.includes("getaddrinfo"))
    ) {
      return new LaunchFlowError(
        `[DNS_RESOLUTION_FAILED] DNS or SRV lookup failure: ${sanitizedMsg}`,
        "DNS_RESOLUTION_FAILED"
      );
    }

    // 3. Connection Timeout
    if (
      lowerMsg.includes("timed out") ||
      lowerMsg.includes("timeout") ||
      (errName === "MongoServerSelectionError" && lowerMsg.includes("selection"))
    ) {
      return new LaunchFlowError(
        `[CONNECTION_TIMEOUT] Connection timed out: ${sanitizedMsg}`,
        "CONNECTION_TIMEOUT"
      );
    }

    // 4. Host Unreachable
    if (
      lowerMsg.includes("econnrefused") ||
      lowerMsg.includes("ehostunreach") ||
      lowerMsg.includes("enetunreach") ||
      errName === "MongoServerSelectionError"
    ) {
      return new LaunchFlowError(
        `[HOST_UNREACHABLE] Host is unreachable: ${sanitizedMsg}`,
        "HOST_UNREACHABLE"
      );
    }

    // 5. TLS Handshake / Certificate Failure
    if (
      errName === "MongoCryptError" ||
      lowerMsg.includes("tls") ||
      lowerMsg.includes("ssl") ||
      lowerMsg.includes("certificate") ||
      lowerMsg.includes("handshake") ||
      lowerMsg.includes("self-signed") ||
      lowerMsg.includes("cert_")
    ) {
      return new LaunchFlowError(
        `[TLS_HANDSHAKE_FAILED] TLS or certificate verification failed: ${sanitizedMsg}`,
        "TLS_HANDSHAKE_FAILED"
      );
    }

    // 6. Database Not Found
    if (lowerMsg.includes("database not found") || lowerMsg.includes("unknown database")) {
      return new LaunchFlowError(
        `[DATABASE_NOT_FOUND] Database not found: ${sanitizedMsg}`,
        "DATABASE_NOT_FOUND"
      );
    }

    // 7. Driver Unavailable
    if (fallbackCode === "DRIVER_UNAVAILABLE" || errName === "MongoDriverError") {
      return new LaunchFlowError(
        `[DRIVER_UNAVAILABLE] MongoDB driver error: ${sanitizedMsg}`,
        "DRIVER_UNAVAILABLE"
      );
    }

    // 8. Fallback
    return new LaunchFlowError(
      `[READ_ONLY_PROBE_FAILED] Probe failed: ${sanitizedMsg}`,
      "READ_ONLY_PROBE_FAILED"
    );
  }

  private _sanitizeString(input: string): string {
    return input
      .replace(/mongodb(?:\+srv)?:\/\/[^@\s]+@[^\s/]+/gi, "mongodb://***:***@[REDACTED_HOST]")
      .replace(/password=[^&\s]+/gi, "password=***")
      .replace(/clientSecret=[^&\s]+/gi, "clientSecret=***")
      .replace(/for user ['"]?[^\s'"]+['"]?/gi, "for user [REDACTED_USER]")
      .replace(/user ['"]?[^\s'"]+['"]?/gi, "user [REDACTED_USER]");
  }
}
