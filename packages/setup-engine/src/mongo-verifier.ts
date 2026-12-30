/**
 * LaunchFlow Phase 2 — Milestone 2.5C.3A: Core MongoDB Data-Plane Verification Engine
 *
 * Implements provider-aware MongoDB data-plane connectivity verification orchestration
 * using abstract transport drivers, cooperative timeouts, single-attempt evidence-based
 * authentication retry, and deterministic mock harness.
 */

import {
  LaunchFlowError,
  parseMongoConnectionUri,
  type AuthorizedVerificationCapability,
  type DatabaseConnectivityResult,
  type DatabaseConnectivityState,
  type MongoPingResult,
  type MongoTransportDriver,
  type MongoTransportOptions
} from "@launchflow/core";
import { type ExecutionSession } from "./execution-session.js";

// ============================================================================
// 1. Verifier Options & Contracts
// ============================================================================

export interface MongoConnectivityVerifierOptions {
  readonly session: ExecutionSession;
  readonly capability: AuthorizedVerificationCapability;
  readonly transport: MongoTransportDriver;
  readonly overallDeadlineMs?: number | undefined; // default: 15,000 ms
  readonly attemptTimeoutMs?: number | undefined; // default: 5,000 ms
  readonly retryDelayMs?: number | undefined; // default: 2,000 ms
  readonly signal?: AbortSignal | undefined;
}

// ============================================================================
// 2. Mock Mongo Transport Driver
// ============================================================================

export interface MockMongoTransportBehavior {
  readonly connectDelayMs?: number | undefined;
  readonly pingDelayMs?: number | undefined;
  readonly connectError?: Error | { code?: number | string; message: string; name?: string } | undefined;
  readonly pingError?: Error | { code?: number | string; message: string; name?: string } | undefined;
  readonly pingResult?: MongoPingResult | undefined;
}

/**
 * Deterministic in-memory mock transport driver for MongoDB verification testing.
 * Records call invocations and lifecycle states without opening real network sockets.
 */
export class MockMongoTransportDriver implements MongoTransportDriver {
  public connectCalls = 0;
  public pingCalls = 0;
  public closeCalls = 0;
  public isClosed = false;
  public lastConnectedUri?: string | undefined;

  private readonly _behaviorQueue: MockMongoTransportBehavior[] = [];
  private _defaultBehavior: MockMongoTransportBehavior = {
    pingResult: { ok: 1, roundTripLatencyMs: 12, serverVersion: "7.0.5" }
  };

  public queueBehavior(behavior: MockMongoTransportBehavior): void {
    this._behaviorQueue.push(behavior);
  }

  public setDefaultBehavior(behavior: MockMongoTransportBehavior): void {
    this._defaultBehavior = behavior;
  }

  public async connect(uri: string, options?: MongoTransportOptions): Promise<void> {
    this.connectCalls++;
    this.isClosed = false;
    this.lastConnectedUri = uri;

    const behavior = this._behaviorQueue.length > 0
      ? this._behaviorQueue.shift()!
      : this._defaultBehavior;

    if (behavior.connectDelayMs && behavior.connectDelayMs > 0) {
      await this._sleepWithSignal(behavior.connectDelayMs, options?.signal);
    }

    if (options?.signal?.aborted) {
      throw new LaunchFlowError("Connection aborted by signal.", "VERIFICATION_CANCELLED");
    }

    if (behavior.connectError) {
      const err = behavior.connectError instanceof Error
        ? behavior.connectError
        : Object.assign(new Error(behavior.connectError.message), behavior.connectError);
      throw err;
    }
  }

  public async ping(options?: MongoTransportOptions): Promise<MongoPingResult> {
    this.pingCalls++;

    const behavior = this._defaultBehavior;

    if (behavior.pingDelayMs && behavior.pingDelayMs > 0) {
      await this._sleepWithSignal(behavior.pingDelayMs, options?.signal);
    }

    if (options?.signal?.aborted) {
      throw new LaunchFlowError("Ping aborted by signal.", "VERIFICATION_CANCELLED");
    }

    if (behavior.pingError) {
      const err = behavior.pingError instanceof Error
        ? behavior.pingError
        : Object.assign(new Error(behavior.pingError.message), behavior.pingError);
      throw err;
    }

    return behavior.pingResult ?? { ok: 1, roundTripLatencyMs: 10, serverVersion: "7.0.5" };
  }

  public async close(_force?: boolean): Promise<void> {
    this.closeCalls++;
    this.isClosed = true;
  }

  private _sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        return reject(new LaunchFlowError("Aborted before delay.", "VERIFICATION_CANCELLED"));
      }
      const timer = setTimeout(() => {
        resolve();
      }, ms);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(new LaunchFlowError("Aborted during delay.", "VERIFICATION_CANCELLED"));
        },
        { once: true }
      );
    });
  }
}

// ============================================================================
// 3. Mongo Connectivity Verifier Orchestration
// ============================================================================

export class MongoConnectivityVerifier {
  /**
   * Orchestrates provider-aware data-plane connectivity verification against MongoDB.
   */
  public static async verify(
    options: MongoConnectivityVerifierOptions
  ): Promise<DatabaseConnectivityResult> {
    const overallDeadlineMs = options.overallDeadlineMs ?? 15_000;
    const attemptTimeoutMs = options.attemptTimeoutMs ?? 5_000;
    const retryDelayMs = options.retryDelayMs ?? 2_000;

    let settled = false;
    let extractedHost = "unknown";
    let extractedPort = 27017;
    let transportClosed = false;

    const safeCloseTransport = async (force: boolean = false): Promise<void> => {
      if (!transportClosed) {
        transportClosed = true;
        try {
          await options.transport.close(force);
        } catch {
          // ignore cleanup errors
        }
      }
    };

    // Pre-flight check: immediate caller abort
    if (options.signal?.aborted) {
      settled = true;
      await safeCloseTransport(true);
      return {
        state: "VERIFICATION_CANCELLED",
        verifiedAt: new Date().toISOString(),
        host: extractedHost,
        port: extractedPort,
        tlsEstablished: false,
        safeErrorMessage: "Verification was cancelled by user before execution."
      };
    }

    // Cooperative deadline promise
    let deadlineHandle: NodeJS.Timeout | undefined;
    const deadlinePromise = new Promise<DatabaseConnectivityResult>((resolve) => {
      deadlineHandle = setTimeout(async () => {
        if (!settled) {
          settled = true;
          await safeCloseTransport(true);
          resolve({
            state: "VERIFICATION_UNCERTAIN",
            verifiedAt: new Date().toISOString(),
            host: extractedHost,
            port: extractedPort,
            tlsEstablished: false,
            safeErrorMessage: `Verification deadline exceeded (${overallDeadlineMs}ms). Database connectivity status uncertain.`
          });
        }
      }, overallDeadlineMs);
    });

    // Abort listener for caller cancellation
    const abortPromise = new Promise<DatabaseConnectivityResult>((resolve) => {
      options.signal?.addEventListener(
        "abort",
        async () => {
          if (!settled) {
            settled = true;
            if (deadlineHandle) clearTimeout(deadlineHandle);
            await safeCloseTransport(true);
            resolve({
              state: "VERIFICATION_CANCELLED",
              verifiedAt: new Date().toISOString(),
              host: extractedHost,
              port: extractedPort,
              tlsEstablished: false,
              safeErrorMessage: "Verification was cancelled by caller signal."
            });
          }
        },
        { once: true }
      );
    });

    const executionPromise = (async (): Promise<DatabaseConnectivityResult> => {
      // 1. Validate & consume capability, and resolve MONGODB_URI
      let rawUri: string | null = null;
      try {
        rawUri = options.session.resolveSecretForVerification(options.capability);
      } catch (err: unknown) {
        settled = true;
        if (deadlineHandle) clearTimeout(deadlineHandle);
        await safeCloseTransport(true);
        throw err;
      }

      if (!rawUri || typeof rawUri !== "string" || !rawUri.trim()) {
        settled = true;
        if (deadlineHandle) clearTimeout(deadlineHandle);
        await safeCloseTransport(true);
        return {
          state: "AUTH_FAILED",
          verifiedAt: new Date().toISOString(),
          host: extractedHost,
          port: extractedPort,
          tlsEstablished: false,
          safeErrorMessage: "Failed to resolve connection URI secret from broker."
        };
      }

      // 2. Validate connection URI using MongoDB URI parser
      let parsedUri: ReturnType<typeof parseMongoConnectionUri>;
      try {
        parsedUri = parseMongoConnectionUri(rawUri);
      } catch (err: unknown) {
        settled = true;
        if (deadlineHandle) clearTimeout(deadlineHandle);
        await safeCloseTransport(true);
        const errMsg = err instanceof Error ? err.message : String(err);
        return {
          state: "READ_ONLY_PROBE_FAILED",
          verifiedAt: new Date().toISOString(),
          host: extractedHost,
          port: extractedPort,
          tlsEstablished: false,
          safeErrorMessage: `Invalid MongoDB connection string: ${errMsg}`
        };
      }

      // Extract host and port for reporting
      const firstHost = parsedUri.hostList.split(",")[0] ?? "unknown";
      if (firstHost.includes(":")) {
        const [h, p] = firstHost.split(":");
        extractedHost = h ?? "unknown";
        const parsedPort = parseInt(p ?? "27017", 10);
        extractedPort = isNaN(parsedPort) ? 27017 : parsedPort;
      } else {
        extractedHost = firstHost;
        extractedPort = 27017;
      }

      // 3. Enforce TLS and Certificate Validation
      // mongodb+srv:// implicitly requires TLS by MongoDB specification
      // mongodb:// requires tls=true or ssl=true query parameter
      const isSrv = parsedUri.scheme === "mongodb+srv";
      const tlsParam = parsedUri.queryParams.get("tls");
      const sslParam = parsedUri.queryParams.get("ssl");
      const hasExplicitTls =
        tlsParam === "true" ||
        sslParam === "true" ||
        (Array.isArray(tlsParam) && tlsParam.includes("true")) ||
        (Array.isArray(sslParam) && sslParam.includes("true"));

      const isTlsRejected =
        tlsParam === "false" ||
        sslParam === "false" ||
        (Array.isArray(tlsParam) && tlsParam.includes("false")) ||
        (Array.isArray(sslParam) && sslParam.includes("false"));

      if (isTlsRejected || (!isSrv && !hasExplicitTls)) {
        settled = true;
        if (deadlineHandle) clearTimeout(deadlineHandle);
        await safeCloseTransport(true);
        return {
          state: "TLS_HANDSHAKE_FAILED",
          verifiedAt: new Date().toISOString(),
          host: extractedHost,
          port: extractedPort,
          tlsEstablished: false,
          safeErrorMessage: "TLS is strictly required for database connectivity verification. Connection string must use 'mongodb+srv://' or specify 'tls=true'."
        };
      }

      // 4. Execution loop: max 2 attempts (max 1 retry for code 18 with journal evidence)
      const maxAttempts = 2;
      let attempt = 0;

      while (attempt < maxAttempts && !settled) {
        if (settled) break;

        const attemptController = new AbortController();
        const attemptTimer = setTimeout(() => {
          attemptController.abort();
        }, attemptTimeoutMs);

        const onCallerAbort = () => {
          attemptController.abort();
        };
        options.signal?.addEventListener("abort", onCallerAbort, { once: true });

        try {
          // Connect to MongoDB
          await options.transport.connect(rawUri, {
            timeoutMs: attemptTimeoutMs,
            signal: attemptController.signal
          });

          if (settled) {
            clearTimeout(attemptTimer);
            await safeCloseTransport(true);
            return {
              state: "VERIFICATION_UNCERTAIN",
              verifiedAt: new Date().toISOString(),
              host: extractedHost,
              port: extractedPort,
              tlsEstablished: false,
              safeErrorMessage: "Verification finished after deadline expired. Result dropped."
            };
          }

          // Execute read-only ping command: { ping: 1 }
          const pingResult = await options.transport.ping({
            timeoutMs: attemptTimeoutMs,
            signal: attemptController.signal
          });

          clearTimeout(attemptTimer);
          options.signal?.removeEventListener("abort", onCallerAbort);

          if (settled) {
            await safeCloseTransport(true);
            return {
              state: "VERIFICATION_UNCERTAIN",
              verifiedAt: new Date().toISOString(),
              host: extractedHost,
              port: extractedPort,
              tlsEstablished: false,
              safeErrorMessage: "Verification ping succeeded after deadline expired. Result dropped."
            };
          }

          if (pingResult && pingResult.ok === 1) {
            settled = true;
            if (deadlineHandle) clearTimeout(deadlineHandle);
            await safeCloseTransport(false);
            return {
              state: "CONNECTIVITY_VERIFIED",
              verifiedAt: new Date().toISOString(),
              host: extractedHost,
              port: extractedPort,
              tlsEstablished: true,
              roundTripLatencyMs: pingResult.roundTripLatencyMs,
              engineVersion: pingResult.serverVersion
            };
          } else {
            settled = true;
            if (deadlineHandle) clearTimeout(deadlineHandle);
            await safeCloseTransport(true);
            return {
              state: "READ_ONLY_PROBE_FAILED",
              verifiedAt: new Date().toISOString(),
              host: extractedHost,
              port: extractedPort,
              tlsEstablished: true,
              safeErrorMessage: "MongoDB ping command returned non-success response."
            };
          }
        } catch (err: unknown) {
          clearTimeout(attemptTimer);
          options.signal?.removeEventListener("abort", onCallerAbort);

          if (settled) {
            await safeCloseTransport(true);
            return {
              state: "VERIFICATION_UNCERTAIN",
              verifiedAt: new Date().toISOString(),
              host: extractedHost,
              port: extractedPort,
              tlsEstablished: false,
              safeErrorMessage: "Error occurred after deadline expired."
            };
          }

          if (options.signal?.aborted) {
            settled = true;
            if (deadlineHandle) clearTimeout(deadlineHandle);
            await safeCloseTransport(true);
            return {
              state: "VERIFICATION_CANCELLED",
              verifiedAt: new Date().toISOString(),
              host: extractedHost,
              port: extractedPort,
              tlsEstablished: false,
              safeErrorMessage: "Verification cancelled by caller during execution."
            };
          }

          // Check for Authentication Error Code 18
          const isAuthError = MongoConnectivityVerifier._isAuthenticationErrorCode18(err);

          if (isAuthError) {
            // Check if we are permitted to retry
            const isAttemptZero = attempt === 0;
            const hasRemainingAttempt = attempt + 1 < maxAttempts;

            if (isAttemptZero && hasRemainingAttempt) {
              // Journal evidence check
              const decodedUser = parsedUri.username ?? "";
              const parts = options.capability.targetResourceId.split(":");
              const projectIdx = parts.indexOf("project");
              const clusterIdx = parts.indexOf("cluster");
              const projectId = projectIdx !== -1 ? parts[projectIdx + 1] ?? "" : "";
              const clusterName = clusterIdx !== -1 ? parts[clusterIdx + 1] ?? "" : "";
              const expectedRoleResourceId = `atlas:project:${projectId}:cluster:${clusterName}:user:${decodedUser}`;

              const hasEvidence = options.session.hasRecentRoleProvisioningEvidence(
                expectedRoleResourceId,
                10_000
              );

              if (hasEvidence) {
                // Evidence confirmed: retry permitted once with backoff delay
                await safeCloseTransport(true);
                transportClosed = false; // Reset for next attempt

                try {
                  await MongoConnectivityVerifier._sleepWithAbort(retryDelayMs, options.signal);
                } catch {
                  settled = true;
                  if (deadlineHandle) clearTimeout(deadlineHandle);
                  await safeCloseTransport(true);
                  return {
                    state: "VERIFICATION_CANCELLED",
                    verifiedAt: new Date().toISOString(),
                    host: extractedHost,
                    port: extractedPort,
                    tlsEstablished: false,
                    safeErrorMessage: "Verification cancelled during retry backoff."
                  };
                }

                attempt++;
                continue;
              }
            }

            // Code 18 without evidence, or on attempt 2: fail closed
            settled = true;
            if (deadlineHandle) clearTimeout(deadlineHandle);
            await safeCloseTransport(true);
            return {
              state: "AUTH_FAILED",
              verifiedAt: new Date().toISOString(),
              host: extractedHost,
              port: extractedPort,
              tlsEstablished: true,
              errorCode: "18",
              safeErrorMessage: "Database authentication failed. Verify database user credentials."
            };
          }

          // Non-auth error classification
          settled = true;
          if (deadlineHandle) clearTimeout(deadlineHandle);
          await safeCloseTransport(true);

          const errMessage = err instanceof Error ? err.message : String(err);
          const state = MongoConnectivityVerifier._classifyDriverError(err);

          return {
            state,
            verifiedAt: new Date().toISOString(),
            host: extractedHost,
            port: extractedPort,
            tlsEstablished: state !== "TLS_HANDSHAKE_FAILED",
            safeErrorMessage: MongoConnectivityVerifier._resolveSafeErrorMessage(state, errMessage)
          };
        }
      }

      // Fallback if loop finishes without settling
      settled = true;
      if (deadlineHandle) clearTimeout(deadlineHandle);
      await safeCloseTransport(true);
      return {
        state: "READ_ONLY_PROBE_FAILED",
        verifiedAt: new Date().toISOString(),
        host: extractedHost,
        port: extractedPort,
        tlsEstablished: false,
        safeErrorMessage: "Maximum verification attempts exhausted without definitive result."
      };
    })();

    // Race between execution, deadline, and abort
    return Promise.race([executionPromise, deadlinePromise, abortPromise]);
  }

  private static _isAuthenticationErrorCode18(err: unknown): boolean {
    if (!err) return false;
    if (typeof err === "object") {
      const e = err as { code?: number | string; codeName?: string; message?: string; name?: string };
      if (e.code === 18 || e.code === "18" || e.codeName === "AuthenticationFailed") {
        return true;
      }
      if (typeof e.message === "string") {
        const msg = e.message.toLowerCase();
        if (
          msg.includes("code: 18") ||
          msg.includes("code 18") ||
          msg.includes("authenticationfailed") ||
          (msg.includes("authentication failed") && !msg.includes("tls"))
        ) {
          return true;
        }
      }
    }
    return false;
  }

  private static _classifyDriverError(err: unknown): DatabaseConnectivityState {
    if (!err) return "READ_ONLY_PROBE_FAILED";
    const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
    const name = err instanceof Error ? err.name : "";
    const code = (err as { code?: string | number }).code;

    if (
      code === "DRIVER_UNAVAILABLE" ||
      msg.includes("driver_unavailable") ||
      msg.includes("cannot find module 'mongodb'")
    ) {
      return "DRIVER_UNAVAILABLE";
    }
    if (
      code === 18 ||
      code === "18" ||
      msg.includes("authentication failed") ||
      msg.includes("authenticationfailed") ||
      msg.includes("auth_failed") ||
      msg.includes("code: 18") ||
      msg.includes("code 18")
    ) {
      return "AUTH_FAILED";
    }
    if (name === "MongoServerSelectionError" || msg.includes("enotfound") || msg.includes("econnrefused") || msg.includes("server selection timed out")) {
      return "HOST_UNREACHABLE";
    }
    if (msg.includes("tls") || msg.includes("ssl") || msg.includes("handshake") || msg.includes("certificate")) {
      return "TLS_HANDSHAKE_FAILED";
    }
    if (msg.includes("database not found") || msg.includes("unknown database")) {
      return "DATABASE_NOT_FOUND";
    }
    return "READ_ONLY_PROBE_FAILED";
  }

  private static _resolveSafeErrorMessage(state: DatabaseConnectivityState, rawMessage: string): string {
    switch (state) {
      case "AUTH_FAILED":
        return "Database authentication failed. Verify database user credentials.";
      case "HOST_UNREACHABLE":
        return "Database host is unreachable. Verify network connectivity, host address, and firewall rules.";
      case "TLS_HANDSHAKE_FAILED":
        return "Database TLS handshake failed. Verify TLS configuration and certificates.";
      case "DRIVER_UNAVAILABLE":
        if (rawMessage.startsWith("Pre-flight check failed")) {
          return MongoConnectivityVerifier._sanitizeErrorMessage(rawMessage);
        }
        return "MongoDB transport driver is unavailable. Ensure required driver dependencies are present.";
      case "VERIFICATION_UNCERTAIN":
        if (rawMessage.includes("deadline exceeded")) {
          return MongoConnectivityVerifier._sanitizeErrorMessage(rawMessage);
        }
        return "Verification deadline exceeded. Database connectivity status uncertain.";
      case "VERIFICATION_CANCELLED":
        return "Database connectivity verification was cancelled.";
      case "DATABASE_NOT_FOUND":
        return "Specified database was not found on server.";
      case "READ_ONLY_PROBE_FAILED":
        return "Database ping probe returned non-success response.";
      default:
        return "Database verification encountered an unclassified error.";
    }
  }

  private static _sanitizeErrorMessage(rawMessage: string): string {
    return rawMessage
      .replace(/mongodb(?:\+srv)?:\/\/[^@\s]+@[^\s/]+/gi, "mongodb://***:***@[REDACTED_HOST]")
      .replace(/password=[^&\s]+/gi, "password=***")
      .replace(/clientSecret=[^&\s]+/gi, "clientSecret=***")
      .replace(/for user ['"]?[^\s'"]+['"]?/gi, "for user [REDACTED_USER]")
      .replace(/user ['"]?[^\s'"]+['"]?/gi, "user [REDACTED_USER]");
  }

  private static _sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        return reject(new LaunchFlowError("Aborted before retry delay.", "VERIFICATION_CANCELLED"));
      }
      const timer = setTimeout(() => {
        resolve();
      }, ms);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(new LaunchFlowError("Aborted during retry delay.", "VERIFICATION_CANCELLED"));
        },
        { once: true }
      );
    });
  }
}

