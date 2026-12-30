/**
 * LaunchFlow Phase 2 — Milestone 2.5C.3B: Official MongoDB Driver Transport Tests
 *
 * Tests:
 * 1. Successful Connect & Ping Command Lifecycle
 * 2. Exact Read-Only Command Enforcement ({ ping: 1 } only)
 * 3. Lifecycle Teardown & Idempotent Close on Success, Connect Error & Ping Error
 * 4. Late Connection Completion after Cancellation Teardown
 * 5. Strict TLS Enforcement & Insecure Option Rejection (tls=false, ssl=false, tlsInsecure, tlsAllowInvalidCertificates)
 * 6. Credential & URI Redaction in Error Messages
 * 7. Error Classification (DNS, SRV, Timeout, Host Unreachable, TLS, Auth Code 18, Driver Unavailable)
 * 8. End-to-End Integration with MongoConnectivityVerifier
 * 9. Zero Live Network Calls
 */

import { describe, expect, it, vi } from "vitest";
import {
  OfficialMongoTransportDriver,
  type MongoClientLike,
  type MongoClientFactory
} from "@launchflow/mongodb-atlas-adapter";
import {
  MongoConnectivityVerifier,
  type ExecutionSession
} from "@launchflow/setup-engine";
import {
  LaunchFlowError,
  type AuthorizedVerificationCapability
} from "@launchflow/core";

describe("Milestone 2.5C.3B: Official MongoDB Driver Transport", () => {
  const validSrvUri =
    "mongodb+srv://admin_user:superSecretPass123@cluster0.abc.mongodb.net/app_db?retryWrites=true&w=majority";
  const validStandardTlsUri =
    "mongodb://admin_user:superSecretPass123@db.example.com:27017/app_db?tls=true";

  function createMockMongoClient(overrides: {
    connectImpl?: () => Promise<any>;
    commandImpl?: (cmd: Record<string, unknown>) => Promise<any>;
    closeImpl?: (force?: boolean) => Promise<void>;
  } = {}): {
    mockClient: MongoClientLike;
    commandsExecuted: Array<Record<string, unknown>>;
    stats: { connectCalls: number; closeCalls: number; closeForceValues: boolean[] };
  } {
    const commandsExecuted: Array<Record<string, unknown>> = [];
    const stats = {
      connectCalls: 0,
      closeCalls: 0,
      closeForceValues: [] as boolean[]
    };

    const mockClient: MongoClientLike = {
      connect: async function () {
        stats.connectCalls++;
        if (overrides.connectImpl) {
          await overrides.connectImpl();
        }
        return this;
      },
      db: (_dbName?: string) => ({
        command: async (cmd: Record<string, unknown>) => {
          commandsExecuted.push(cmd);
          if (overrides.commandImpl) {
            return await overrides.commandImpl(cmd);
          }
          return { ok: 1, version: "7.0.8" };
        }
      }),
      close: async (force?: boolean) => {
        stats.closeCalls++;
        stats.closeForceValues.push(Boolean(force));
        if (overrides.closeImpl) {
          await overrides.closeImpl(force);
        }
      }
    };

    return { mockClient, commandsExecuted, stats };
  }

  // ==========================================================================
  // Suite 1: Connection & Command Lifecycle
  // ==========================================================================

  describe("Suite 1: Connect & Ping Command Lifecycle", () => {
    it("1. Successfully connects and executes ping with secure defaults", async () => {
      let capturedOptions: any = null;
      const { mockClient, commandsExecuted } = createMockMongoClient();

      const factory: MongoClientFactory = (_uri, opts) => {
        capturedOptions = opts;
        return mockClient;
      };

      const transport = new OfficialMongoTransportDriver({ clientFactory: factory });

      await transport.connect(validSrvUri);
      const pingResult = await transport.ping();

      expect(pingResult.ok).toBe(1);
      expect(pingResult.serverVersion).toBe("7.0.8");
      expect(pingResult.roundTripLatencyMs).toBeGreaterThanOrEqual(0);

      // Verify exact ping command was executed
      expect(commandsExecuted).toEqual([{ ping: 1 }]);

      // Verify secure client options passed to MongoClient
      expect(capturedOptions).toBeDefined();
      expect(capturedOptions.tls).toBe(true);
      expect(capturedOptions.maxPoolSize).toBe(1);
      expect(capturedOptions.tlsInsecure).toBe(false);
      expect(capturedOptions.tlsAllowInvalidCertificates).toBe(false);
      expect(capturedOptions.tlsAllowInvalidHostnames).toBe(false);

      await transport.close();
      expect(transport.isClosed).toBe(true);
    });

    it("2. Exact read-only ping command is executed; no other database commands run", async () => {
      const { mockClient, commandsExecuted } = createMockMongoClient();
      const transport = new OfficialMongoTransportDriver({
        clientFactory: () => mockClient
      });

      await transport.connect(validSrvUri);
      await transport.ping();

      expect(commandsExecuted.length).toBe(1);
      expect(commandsExecuted[0]).toEqual({ ping: 1 });
      // Asserts no insert, update, delete, collection drop, or user creation
      expect(commandsExecuted[0]).not.toHaveProperty("insert");
      expect(commandsExecuted[0]).not.toHaveProperty("drop");
      expect(commandsExecuted[0]).not.toHaveProperty("createUser");
    });

    it("3. MongoClient closes after successful probe", async () => {
      const { mockClient, stats } = createMockMongoClient();
      const transport = new OfficialMongoTransportDriver({
        clientFactory: () => mockClient
      });

      await transport.connect(validSrvUri);
      await transport.ping();
      await transport.close();

      expect(stats.closeCalls).toBe(1);
      expect(transport.isClosed).toBe(true);
    });

    it("4. MongoClient closes on connection failure", async () => {
      const { mockClient, stats } = createMockMongoClient({
        connectImpl: async () => {
          throw new Error("Connection refused (ECONNREFUSED)");
        }
      });

      const transport = new OfficialMongoTransportDriver({
        clientFactory: () => mockClient
      });

      await expect(transport.connect(validSrvUri)).rejects.toThrow(/HOST_UNREACHABLE/);
      expect(stats.closeCalls).toBeGreaterThanOrEqual(1);
    });

    it("5. MongoClient closes on ping command failure", async () => {
      const { mockClient, stats } = createMockMongoClient({
        commandImpl: async () => {
          throw new Error("Server selection timed out");
        }
      });

      const transport = new OfficialMongoTransportDriver({
        clientFactory: () => mockClient
      });

      await transport.connect(validSrvUri);
      await expect(transport.ping()).rejects.toThrow(/CONNECTION_TIMEOUT|HOST_UNREACHABLE/);

      await transport.close();
      expect(stats.closeCalls).toBeGreaterThanOrEqual(1);
    });

    it("6. Close is idempotent: multiple close calls do not throw or duplicate teardown", async () => {
      const { mockClient, stats } = createMockMongoClient();
      const transport = new OfficialMongoTransportDriver({
        clientFactory: () => mockClient
      });

      await transport.connect(validSrvUri);
      await transport.close();
      await transport.close();
      await transport.close();

      // Only first close call delegates to underlying client
      expect(stats.closeCalls).toBe(1);
      expect(transport.isClosed).toBe(true);
    });

    it("7. Late connection completion after cancellation signal is closed immediately", async () => {
      const controller = new AbortController();
      let closeCalledAfterAbort = false;

      const { mockClient } = createMockMongoClient({
        connectImpl: async () => {
          // Simulate slow connect
          await new Promise((r) => setTimeout(r, 80));
        },
        closeImpl: async () => {
          closeCalledAfterAbort = true;
        }
      });

      const transport = new OfficialMongoTransportDriver({
        clientFactory: () => mockClient
      });

      // Abort after 20ms while connection is in-flight
      setTimeout(() => controller.abort(), 20);

      await expect(
        transport.connect(validSrvUri, { signal: controller.signal })
      ).rejects.toThrow(/VERIFICATION_CANCELLED/);

      expect(closeCalledAfterAbort).toBe(true);
    });

    it("8. Pre-aborted signal aborts connect immediately without calling connect()", async () => {
      const controller = new AbortController();
      controller.abort();

      const { mockClient, stats } = createMockMongoClient();
      const transport = new OfficialMongoTransportDriver({
        clientFactory: () => mockClient
      });

      await expect(
        transport.connect(validSrvUri, { signal: controller.signal })
      ).rejects.toThrow(/VERIFICATION_CANCELLED/);

      expect(stats.connectCalls).toBe(0);
    });

    it("9. Ping on closed or unconnected transport throws TRANSPORT_NOT_CONNECTED", async () => {
      const transport = new OfficialMongoTransportDriver();
      await expect(transport.ping()).rejects.toThrow(/TRANSPORT_NOT_CONNECTED/);

      const { mockClient } = createMockMongoClient();
      const transport2 = new OfficialMongoTransportDriver({ clientFactory: () => mockClient });
      await transport2.connect(validSrvUri);
      await transport2.close();

      await expect(transport2.ping()).rejects.toThrow(/TRANSPORT_NOT_CONNECTED/);
    });
  });

  // ==========================================================================
  // Suite 2: TLS and Certificate Security
  // ==========================================================================

  describe("Suite 2: Strict TLS & Certificate Security", () => {
    it("10. Accepts valid SRV URI (mongodb+srv://) with implicit TLS", async () => {
      const { mockClient } = createMockMongoClient();
      const transport = new OfficialMongoTransportDriver({ clientFactory: () => mockClient });

      await expect(transport.connect(validSrvUri)).resolves.not.toThrow();
      await transport.close();
    });

    it("11. Accepts valid standard URI (mongodb://) with explicit tls=true", async () => {
      const { mockClient } = createMockMongoClient();
      const transport = new OfficialMongoTransportDriver({ clientFactory: () => mockClient });

      await expect(transport.connect(validStandardTlsUri)).resolves.not.toThrow();
      await transport.close();
    });

    it("12. Rejects plaintext standard URI without tls=true", async () => {
      const plainUri = "mongodb://user:pass@db.example.com:27017/app_db";
      const transport = new OfficialMongoTransportDriver();

      await expect(transport.connect(plainUri)).rejects.toThrow(/INSECURE_TLS_REJECTED/);
    });

    it("13. Rejects explicit tls=false parameter", async () => {
      const insecureUri = "mongodb://user:pass@db.example.com:27017/app_db?tls=false";
      const transport = new OfficialMongoTransportDriver();

      await expect(transport.connect(insecureUri)).rejects.toThrow(/INSECURE_TLS_REJECTED/);
    });

    it("14. Rejects explicit ssl=false parameter", async () => {
      const insecureUri = "mongodb://user:pass@db.example.com:27017/app_db?ssl=false";
      const transport = new OfficialMongoTransportDriver();

      await expect(transport.connect(insecureUri)).rejects.toThrow(/INSECURE_TLS_REJECTED/);
    });

    it("15. Rejects tlsInsecure=true bypass", async () => {
      const insecureUri =
        "mongodb+srv://user:pass@cluster0.abc.mongodb.net/app_db?tlsInsecure=true";
      const transport = new OfficialMongoTransportDriver();

      await expect(transport.connect(insecureUri)).rejects.toThrow(/INSECURE_TLS_REJECTED/);
    });

    it("16. Rejects tlsAllowInvalidCertificates=true bypass", async () => {
      const insecureUri =
        "mongodb+srv://user:pass@cluster0.abc.mongodb.net/app_db?tlsAllowInvalidCertificates=true";
      const transport = new OfficialMongoTransportDriver();

      await expect(transport.connect(insecureUri)).rejects.toThrow(/INSECURE_TLS_REJECTED/);
    });

    it("17. Rejects tlsAllowInvalidHostnames=true bypass", async () => {
      const insecureUri =
        "mongodb+srv://user:pass@cluster0.abc.mongodb.net/app_db?tlsAllowInvalidHostnames=true";
      const transport = new OfficialMongoTransportDriver();

      await expect(transport.connect(insecureUri)).rejects.toThrow(/INSECURE_TLS_REJECTED/);
    });

    it("18. Rejects conflicting TLS options (e.g. tls=true & ssl=false)", async () => {
      const conflictUri =
        "mongodb://user:pass@db.example.com:27017/app_db?tls=true&ssl=false";
      const transport = new OfficialMongoTransportDriver();

      await expect(transport.connect(conflictUri)).rejects.toThrow(/TLS_CONFIGURATION_ERROR/);
    });
  });

  // ==========================================================================
  // Suite 3: Error Classification & Credential Redaction
  // ==========================================================================

  describe("Suite 3: Error Classification & Credential Redaction", () => {
    it("19. Redacts passwords and connection strings from error messages", async () => {
      const sensitivePass = "mySuperSecretPassword123!";
      const uriWithPass = `mongodb+srv://user:${sensitivePass}@cluster0.abc.mongodb.net/app_db`;

      const { mockClient } = createMockMongoClient({
        connectImpl: async () => {
          throw new Error(
            `Connection failed to mongodb+srv://user:${sensitivePass}@cluster0.abc.mongodb.net/app_db with password=${sensitivePass}`
          );
        }
      });

      const transport = new OfficialMongoTransportDriver({ clientFactory: () => mockClient });

      try {
        await transport.connect(uriWithPass);
        expect.fail("Should have thrown");
      } catch (err: any) {
        expect(err.message).not.toContain(sensitivePass);
        expect(err.message).toContain("[REDACTED_HOST]");
        expect(err.message).toContain("password=***");
      }
    });

    it("20. Classifies authentication error code 18", async () => {
      const { mockClient } = createMockMongoClient({
        connectImpl: async () => {
          const authErr: any = new Error("Authentication failed for user app_user");
          authErr.code = 18;
          authErr.codeName = "AuthenticationFailed";
          throw authErr;
        }
      });

      const transport = new OfficialMongoTransportDriver({ clientFactory: () => mockClient });

      try {
        await transport.connect(validSrvUri);
        expect.fail("Should have thrown");
      } catch (err: any) {
        expect(err.message).toContain("[AUTH_FAILED]");
        expect(err.code).toBe(18);
        expect(err.errorCode).toBe("18");
      }
    });

    it("21. Classifies DNS / SRV queryTxt ETIMEOUT failure", async () => {
      const { mockClient } = createMockMongoClient({
        connectImpl: async () => {
          const srvErr: any = new Error("queryTxt ETIMEOUT _mongodb._tcp.cluster0.abc.mongodb.net");
          srvErr.name = "MongoServerSelectionError";
          throw srvErr;
        }
      });

      const transport = new OfficialMongoTransportDriver({ clientFactory: () => mockClient });

      await expect(transport.connect(validSrvUri)).rejects.toThrow(/DNS_RESOLUTION_FAILED/);
    });

    it("22. Classifies connection timeout (MongoServerSelectionError timed out)", async () => {
      const { mockClient } = createMockMongoClient({
        connectImpl: async () => {
          const timeoutErr: any = new Error("Server selection timed out after 5000 ms");
          timeoutErr.name = "MongoServerSelectionError";
          throw timeoutErr;
        }
      });

      const transport = new OfficialMongoTransportDriver({ clientFactory: () => mockClient });

      await expect(transport.connect(validSrvUri)).rejects.toThrow(/CONNECTION_TIMEOUT/);
    });

    it("23. Classifies TLS handshake failure", async () => {
      const { mockClient } = createMockMongoClient({
        connectImpl: async () => {
          const tlsErr: any = new Error("SSL routines:ssl3_read_bytes:tlsv1 alert unknown ca");
          throw tlsErr;
        }
      });

      const transport = new OfficialMongoTransportDriver({ clientFactory: () => mockClient });

      await expect(transport.connect(validSrvUri)).rejects.toThrow(/TLS_HANDSHAKE_FAILED/);
    });

    it("24. Classifies missing or unconstructible driver as DRIVER_UNAVAILABLE", async () => {
      const transport = new OfficialMongoTransportDriver({
        clientFactory: () => {
          const err: any = new Error("Cannot find module 'mongodb'");
          err.name = "MongoDriverError";
          throw err;
        }
      });

      await expect(transport.connect(validSrvUri)).rejects.toThrow(/DRIVER_UNAVAILABLE/);
    });

    it("25. Handles close() exceptions gracefully without unhandled rejection", async () => {
      const { mockClient } = createMockMongoClient({
        closeImpl: async () => {
          throw new Error("Socket teardown error");
        }
      });

      const transport = new OfficialMongoTransportDriver({ clientFactory: () => mockClient });

      await transport.connect(validSrvUri);
      // close must not throw even if client.close() rejects
      await expect(transport.close()).resolves.not.toThrow();
      expect(transport.isClosed).toBe(true);
    });
  });

  // ==========================================================================
  // Suite 4: End-to-End Verifier Integration
  // ==========================================================================

  describe("Suite 4: Verifier Integration with OfficialMongoTransportDriver", () => {
    it("26. MongoConnectivityVerifier successfully verifies data-plane using OfficialMongoTransportDriver", async () => {
      const { mockClient, commandsExecuted } = createMockMongoClient();

      const transport = new OfficialMongoTransportDriver({
        clientFactory: () => mockClient
      });

      // Mock session that returns valid credentialed URI
      const mockSession: any = {
        resolveSecretForVerification: vi.fn().mockReturnValue(validSrvUri),
        hasRecentRoleProvisioningEvidence: vi.fn().mockReturnValue(false)
      };

      const mockCapability: AuthorizedVerificationCapability = {
        actionId: "verify-action-e2e",
        sessionId: "session-123",
        sessionNonce: "nonce-456",
        mutationId: "atlas-resolve-conn-p1-c1",
        operationKind: "resolve-database-connection-uri",
        actionKind: "verify-database-connectivity",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri",
        secretKey: "MONGODB_URI",
        canonicalProjectRoot: "/tmp/project",
        targetEnvironment: "production",
        issuedAt: Date.now(),
        capabilitySignature: "a".repeat(64)
      };

      const result = await MongoConnectivityVerifier.verify({
        session: mockSession as ExecutionSession,
        capability: mockCapability,
        transport
      });

      expect(result.state).toBe("CONNECTIVITY_VERIFIED");
      expect(result.tlsEstablished).toBe(true);
      expect(result.engineVersion).toBe("7.0.8");
      expect(commandsExecuted).toEqual([{ ping: 1 }]);
      expect(transport.isClosed).toBe(true);
    });
  });
});
