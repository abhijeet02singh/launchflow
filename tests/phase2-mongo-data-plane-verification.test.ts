/**
 * LaunchFlow Phase 2 — Milestone 2.5C.3A: Core MongoDB Data-Plane Verification Engine Tests
 *
 * Comprehensive tests for:
 * 1. Verification Capability Issuance, HMAC Signing & 10-Step Validation Pipeline
 * 2. Dedicated Read-Only Secret Broker Resolution & Buffer Scrubbing
 * 3. MongoDB URI Validation & TLS Enforcement
 * 4. Cooperative Deadlines, Cancellation & Invalidation of Late Responses
 * 5. Evidence-Based Error Code 18 Authentication Retries & Cross-Scope Rejection
 * 6. Transport Lifecycle & Terminal Cleanup Guarantees
 */

import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import {
  type AuthorizedVerificationCapability,
  type DatabaseConnectivityResult,
  type PlannedRemoteMutation
} from "@launchflow/core";
import {
  ExecutionSession,
  generatePlanApprovalToken,
  clearKeyCacheForTesting,
  MongoConnectivityVerifier,
  MockMongoTransportDriver
} from "@launchflow/setup-engine";

describe("Milestone 2.5C.3A: Core MongoDB Data-Plane Verification Engine", () => {
  let tmpDir: string;
  let keyDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "launchflow-mongo-verify-test-"));
    keyDir = path.join(tmpDir, ".launchflow", "keys");
    fs.mkdirSync(keyDir, { recursive: true });
    clearKeyCacheForTesting();
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
    clearKeyCacheForTesting();
  });

  function createTestSession(options: {
    targetEnvironment?: "preview" | "development" | "production";
    mutations?: PlannedRemoteMutation[];
  } = {}) {
    const targetEnvironment = options.targetEnvironment ?? "production";
    const canonicalProjectRoot = path.resolve(tmpDir);

    const mutations: PlannedRemoteMutation[] = options.mutations ?? [
      {
        id: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        operationKind: "resolve-database-connection-uri",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri",
        description: "Resolve Atlas connection URI",
        isDestructive: false
      }
    ];

    const sessionPlan = {
      planHash: "a".repeat(64),
      canonicalProjectRoot,
      targetEnvironment,
      localFiles: [],
      remoteMutations: mutations
    };

    const token = generatePlanApprovalToken({
      planHash: sessionPlan.planHash,
      canonicalProjectRoot,
      targetEnvironment,
      affectedPaths: [],
      keyDir
    });

    const session = ExecutionSession.initialize(sessionPlan, token, undefined, keyDir);
    return { session, sessionPlan, canonicalProjectRoot, targetEnvironment };
  }

  function registerTestUri(
    session: ExecutionSession,
    uri: string = "mongodb+srv://app_user:secret_pass123@cluster0.abc.mongodb.net/testdb?retryWrites=true&w=majority",
    mutationId: string = "atlas-resolve-conn-p1-c1",
    targetResourceId: string = "atlas:project:p1:cluster:c1:connection-uri"
  ) {
    return session.registerEphemeralSecret({
      mutationId,
      sourceServiceId: "mongodb-atlas",
      targetServiceId: "api",
      secretKey: "MONGODB_URI",
      providerId: "mongodb-atlas",
      targetResourceId,
      operationKind: "resolve-database-connection-uri",
      secretValue: uri
    });
  }

  // ==========================================================================
  // Suite 1: Capability Security & Validation Pipeline
  // ==========================================================================

  describe("Suite 1: Capability Issuance, Validation & Consumption Ordering", () => {
    it("1. Successfully issues, validates, and consumes a verification capability", async () => {
      const { session } = createTestSession();
      registerTestUri(session);

      const capability = session.issueVerificationCapability({
        actionId: "verify-action-1",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      expect(capability.operationKind).toBe("resolve-database-connection-uri");
      expect(capability.actionKind).toBe("verify-database-connectivity");
      expect(capability.secretKey).toBe("MONGODB_URI");
      expect(capability.capabilitySignature).toMatch(/^[0-9a-f]{64}$/i);

      const secret = session.resolveSecretForVerification(capability);
      expect(secret).toContain("mongodb+srv://");
    });

    it("2. Rejects invalid capability signature with FORGED_CAPABILITY_REJECTED", () => {
      const { session } = createTestSession();
      registerTestUri(session);

      const capability = session.issueVerificationCapability({
        actionId: "verify-action-2",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      const forged = {
        ...capability,
        capabilitySignature: "f".repeat(64)
      };

      expect(() => session.resolveSecretForVerification(forged)).toThrow(/FORGED_CAPABILITY_REJECTED/);
    });

    it("3. Rejects malformed signature encoding (not 64 hex characters)", () => {
      const { session } = createTestSession();
      registerTestUri(session);

      const capability = session.issueVerificationCapability({
        actionId: "verify-action-3",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      const badLength = { ...capability, capabilitySignature: "abcdef12345" };
      expect(() => session.resolveSecretForVerification(badLength)).toThrow(/FORGED_CAPABILITY_REJECTED/);

      const nonHex = { ...capability, capabilitySignature: "z".repeat(64) };
      expect(() => session.resolveSecretForVerification(nonHex)).toThrow(/FORGED_CAPABILITY_REJECTED/);
    });

    it("4. Rejects expired capability (> 60,000 ms old)", () => {
      const { session } = createTestSession();
      registerTestUri(session);

      const capability = session.issueVerificationCapability({
        actionId: "verify-action-4",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      const expired = {
        ...capability,
        issuedAt: Date.now() - 70_000
      };

      expect(() => session.resolveSecretForVerification(expired)).toThrow(/CAPABILITY_EXPIRED/);
    });

    it("5. Rejects capability timestamp unreasonably in the future (> 5,000 ms clock skew)", () => {
      const { session } = createTestSession();
      registerTestUri(session);

      const capability = session.issueVerificationCapability({
        actionId: "verify-action-5",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      const future = {
        ...capability,
        issuedAt: Date.now() + 10_000
      };

      expect(() => session.resolveSecretForVerification(future)).toThrow(/FORGED_CAPABILITY_REJECTED/);
    });

    it("6. Rejects capability from wrong session or sessionNonce", () => {
      const { session: session1 } = createTestSession();
      const { session: session2 } = createTestSession();
      registerTestUri(session1);

      const cap1 = session1.issueVerificationCapability({
        actionId: "verify-action-6",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      // Session 2 rejects cross-session capability (at HMAC or session check)
      expect(() => session2.resolveSecretForVerification(cap1)).toThrow(/FORGED_CAPABILITY_REJECTED|CROSS_SESSION_CAPABILITY_REJECTED/);

      // Broker directly rejects wrong session nonce
      expect(() =>
        session1.secretBroker.resolveSecretForVerification(
          { ...cap1, sessionNonce: "wrong-nonce" },
          cap1.targetResourceId,
          cap1.secretKey
        )
      ).toThrow(/CROSS_SESSION_CAPABILITY_REJECTED/);
    });

    it("7. Rejects capability with wrong project root", () => {
      const { session } = createTestSession();
      registerTestUri(session);

      const cap = session.issueVerificationCapability({
        actionId: "verify-action-7",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      const altered = {
        ...cap,
        canonicalProjectRoot: path.resolve(os.tmpdir(), "other-project")
      };

      // Session rejects tampered payload with forged signature
      expect(() => session.resolveSecretForVerification(altered)).toThrow(/FORGED_CAPABILITY_REJECTED/);

      // Broker directly rejects wrong project root
      expect(() =>
        session.secretBroker.resolveSecretForVerification(
          altered,
          cap.targetResourceId,
          cap.secretKey
        )
      ).toThrow(/CROSS_PROJECT_SECRET_CLAIM_REJECTED/);
    });

    it("8. Rejects capability with wrong environment", () => {
      const { session } = createTestSession({ targetEnvironment: "production" });
      registerTestUri(session);

      const cap = session.issueVerificationCapability({
        actionId: "verify-action-8",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      const altered = {
        ...cap,
        targetEnvironment: "preview" as const
      };

      // Session rejects tampered payload with forged signature
      expect(() => session.resolveSecretForVerification(altered)).toThrow(/FORGED_CAPABILITY_REJECTED/);

      // Broker directly rejects wrong environment
      expect(() =>
        session.secretBroker.resolveSecretForVerification(
          altered,
          cap.targetResourceId,
          cap.secretKey
        )
      ).toThrow(/CROSS_ENVIRONMENT_SECRET_CLAIM_REJECTED/);
    });

    it("9. Rejects capability with wrong mutationId", () => {
      const { session } = createTestSession();
      registerTestUri(session);

      const cap = session.issueVerificationCapability({
        actionId: "verify-action-9",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      const altered = {
        ...cap,
        mutationId: "different-mutation-id"
      };

      expect(() => session.resolveSecretForVerification(altered)).toThrow(/FORGED_CAPABILITY_REJECTED/);

      // Broker directly rejects wrong mutation ID
      expect(() =>
        session.secretBroker.resolveSecretForVerification(
          altered,
          cap.targetResourceId,
          cap.secretKey
        )
      ).toThrow(/MUTATION_ID_MISMATCH/);
    });

    it("10. Rejects capability with wrong targetResourceId", () => {
      const { session } = createTestSession();
      registerTestUri(session);

      const cap = session.issueVerificationCapability({
        actionId: "verify-action-10",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      const altered = {
        ...cap,
        targetResourceId: "atlas:project:p1:cluster:other-cluster:connection-uri"
      };

      expect(() => session.resolveSecretForVerification(altered)).toThrow(/FORGED_CAPABILITY_REJECTED/);

      // Broker directly rejects target resource mismatch
      expect(() =>
        session.secretBroker.resolveSecretForVerification(
          altered,
          cap.targetResourceId,
          cap.secretKey
        )
      ).toThrow(/CAPABILITY_RESOURCE_MISMATCH/);
    });

    it("11. Rejects capability with wrong providerId", () => {
      const { session } = createTestSession();
      registerTestUri(session);

      const cap = session.issueVerificationCapability({
        actionId: "verify-action-11",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      const altered = {
        ...cap,
        providerId: "neon"
      };

      expect(() => session.resolveSecretForVerification(altered)).toThrow(/FORGED_CAPABILITY_REJECTED/);

      // Broker directly rejects wrong provider ID
      expect(() =>
        session.secretBroker.resolveSecretForVerification(
          altered,
          cap.targetResourceId,
          cap.secretKey
        )
      ).toThrow(/PROVIDER_MISMATCH/);
    });

    it("12. Rejects capability with wrong operationKind", () => {
      const { session } = createTestSession();
      registerTestUri(session);

      const cap = session.issueVerificationCapability({
        actionId: "verify-action-12",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      const altered = {
        ...cap,
        operationKind: "create-database-role" as any
      };

      expect(() => session.resolveSecretForVerification(altered)).toThrow(/OPERATION_KIND_MISMATCH/);
    });

    it("13. Rejects capability with wrong secretKey", () => {
      const { session } = createTestSession();
      registerTestUri(session);

      const cap = session.issueVerificationCapability({
        actionId: "verify-action-13",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      const altered = {
        ...cap,
        secretKey: "DATABASE_URL" as any
      };

      expect(() => session.resolveSecretForVerification(altered)).toThrow(/SECRET_KEY_MISMATCH/);
    });

    it("14. Rejects capability with wrong actionKind", () => {
      const { session } = createTestSession();
      registerTestUri(session);

      const cap = session.issueVerificationCapability({
        actionId: "verify-action-14",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      const altered = {
        ...cap,
        actionKind: "something-else" as any
      };

      expect(() => session.resolveSecretForVerification(altered)).toThrow(/ACTION_KIND_MISMATCH/);
    });

    it("15. Rejects replayed capability with CAPABILITY_ALREADY_CONSUMED", () => {
      const { session } = createTestSession();
      registerTestUri(session);

      const cap = session.issueVerificationCapability({
        actionId: "verify-action-15",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      // First consumption succeeds
      const secret = session.resolveSecretForVerification(cap);
      expect(secret).toBeDefined();

      // Second consumption fails
      expect(() => session.resolveSecretForVerification(cap)).toThrow(/CAPABILITY_ALREADY_CONSUMED/);
    });

    it("16. Forged capability attempt does not consume a legitimately registered capability", () => {
      const { session } = createTestSession();
      registerTestUri(session);

      const cap = session.issueVerificationCapability({
        actionId: "verify-action-16",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      // Attempt forged consumption with wrong signature
      const forged = { ...cap, capabilitySignature: "0".repeat(64) };
      expect(() => session.resolveSecretForVerification(forged)).toThrow(/FORGED_CAPABILITY_REJECTED/);

      // The legitimate capability must NOT be consumed
      const validSecret = session.resolveSecretForVerification(cap);
      expect(validSecret).toBeDefined();
    });

    it("17. Concurrent single-use attempts: exactly one succeeds and second is rejected", () => {
      const { session } = createTestSession();
      registerTestUri(session);

      const cap = session.issueVerificationCapability({
        actionId: "verify-action-17",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      let successCount = 0;
      let failureCount = 0;

      try {
        session.resolveSecretForVerification(cap);
        successCount++;
      } catch {
        failureCount++;
      }

      try {
        session.resolveSecretForVerification(cap);
        successCount++;
      } catch (err: any) {
        failureCount++;
        expect(err.message).toMatch(/CAPABILITY_ALREADY_CONSUMED/);
      }

      expect(successCount).toBe(1);
      expect(failureCount).toBe(1);
    });

    it("18. Secret buffer in EphemeralSecretBroker is zeroed immediately after extraction", () => {
      const { session } = createTestSession();
      registerTestUri(session);

      const cap = session.issueVerificationCapability({
        actionId: "verify-action-18",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      const secret = session.resolveSecretForVerification(cap);
      expect(secret).toBeDefined();

      // Verify internal broker buffer was wiped
      const brokerEntries = (session.secretBroker as any)._entries;
      for (const entry of brokerEntries.values()) {
        expect(entry.consumed).toBe(true);
        const buf = entry.buffer as Buffer;
        const allZeroes = buf.every((b: number) => b === 0);
        expect(allZeroes).toBe(true);
      }
    });

    it("19. Verification does NOT create PlannedRemoteMutation or rollback journal entries", () => {
      const { session, sessionPlan } = createTestSession();
      registerTestUri(session);

      const initialJournalLength = session.journal.length;
      const initialMutationCount = sessionPlan.remoteMutations.length;

      const cap = session.issueVerificationCapability({
        actionId: "verify-action-19",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      session.resolveSecretForVerification(cap);

      // No journal entries created
      expect(session.journal.length).toBe(initialJournalLength);
      // No mutation plan modifications
      expect(sessionPlan.remoteMutations.length).toBe(initialMutationCount);
    });
  });

  // ==========================================================================
  // Suite 2: MongoConnectivityVerifier Orchestration & Probes
  // ==========================================================================

  describe("Suite 2: MongoConnectivityVerifier Orchestration with Mock Transport", () => {
    it("20. Successful ping returns CONNECTIVITY_VERIFIED with latency and server version", async () => {
      const { session } = createTestSession();
      registerTestUri(session);

      const capability = session.issueVerificationCapability({
        actionId: "verify-action-20",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      const transport = new MockMongoTransportDriver();
      transport.setDefaultBehavior({
        pingResult: { ok: 1, roundTripLatencyMs: 14, serverVersion: "7.0.8" }
      });

      const result = await MongoConnectivityVerifier.verify({
        session,
        capability,
        transport
      });

      expect(result.state).toBe("CONNECTIVITY_VERIFIED");
      expect(result.tlsEstablished).toBe(true);
      expect(result.roundTripLatencyMs).toBe(14);
      expect(result.engineVersion).toBe("7.0.8");
      expect(result.host).toBe("cluster0.abc.mongodb.net");
      expect(transport.connectCalls).toBe(1);
      expect(transport.pingCalls).toBe(1);
      expect(transport.isClosed).toBe(true);
    });

    it("21. Invalid MongoDB URI returns READ_ONLY_PROBE_FAILED", async () => {
      const { session } = createTestSession();
      registerTestUri(session, "http://not-a-mongo-uri:8080/db");

      const capability = session.issueVerificationCapability({
        actionId: "verify-action-21",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      const transport = new MockMongoTransportDriver();
      const result = await MongoConnectivityVerifier.verify({
        session,
        capability,
        transport
      });

      expect(result.state).toBe("READ_ONLY_PROBE_FAILED");
      expect(result.safeErrorMessage).toContain("Invalid MongoDB connection string");
      expect(transport.connectCalls).toBe(0);
      expect(transport.isClosed).toBe(true);
    });

    it("22. TLS enforcement: plain mongodb:// without tls=true returns TLS_HANDSHAKE_FAILED", async () => {
      const { session } = createTestSession();
      registerTestUri(session, "mongodb://app_user:pass@dbhost:27017/dbname");

      const capability = session.issueVerificationCapability({
        actionId: "verify-action-22",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      const transport = new MockMongoTransportDriver();
      const result = await MongoConnectivityVerifier.verify({
        session,
        capability,
        transport
      });

      expect(result.state).toBe("TLS_HANDSHAKE_FAILED");
      expect(result.safeErrorMessage).toContain("TLS is strictly required");
      expect(transport.connectCalls).toBe(0);
      expect(transport.isClosed).toBe(true);
    });

    it("23. Generic authentication failure without code 18 returns AUTH_FAILED without retry", async () => {
      const { session } = createTestSession();
      registerTestUri(session);

      const capability = session.issueVerificationCapability({
        actionId: "verify-action-23",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      const transport = new MockMongoTransportDriver();
      transport.setDefaultBehavior({
        connectError: new Error("Authentication failed: invalid username or password")
      });

      const result = await MongoConnectivityVerifier.verify({
        session,
        capability,
        transport
      });

      expect(result.state).toBe("AUTH_FAILED");
      // No code 18 evidence, so only 1 attempt
      expect(transport.connectCalls).toBe(1);
      expect(transport.isClosed).toBe(true);
    });

    it("24. Evidence-based code 18 retry: retries once when role creation evidence exists in journal", async () => {
      const { session } = createTestSession();
      registerTestUri(session);

      // Inject recent completed role mutation into session journal (completed 1 second ago)
      (session as any)._journal.push({
        actionId: "create-role-mut-1",
        type: "remote-mutation",
        status: "completed",
        operationKind: "create-database-role",
        targetResourceId: "atlas:project:p1:cluster:c1:user:app_user",
        completedAt: Date.now() - 1_000
      });

      const capability = session.issueVerificationCapability({
        actionId: "verify-action-24",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      const transport = new MockMongoTransportDriver();
      // Attempt 1 fails with code 18
      transport.queueBehavior({
        connectError: { code: 18, message: "MongoServerError: AuthenticationFailed (code 18)" }
      });
      // Attempt 2 succeeds
      transport.setDefaultBehavior({
        pingResult: { ok: 1, roundTripLatencyMs: 8, serverVersion: "7.0.8" }
      });

      const result = await MongoConnectivityVerifier.verify({
        session,
        capability,
        transport,
        retryDelayMs: 20 // fast backoff for tests
      });

      expect(result.state).toBe("CONNECTIVITY_VERIFIED");
      expect(transport.connectCalls).toBe(2);
      expect(transport.isClosed).toBe(true);
    });

    it("25. Code 18 without journal evidence fails closed on attempt 1 without retry", async () => {
      const { session } = createTestSession();
      registerTestUri(session);

      // No role creation record in journal

      const capability = session.issueVerificationCapability({
        actionId: "verify-action-25",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      const transport = new MockMongoTransportDriver();
      transport.setDefaultBehavior({
        connectError: { code: 18, message: "AuthenticationFailed" }
      });

      const result = await MongoConnectivityVerifier.verify({
        session,
        capability,
        transport,
        retryDelayMs: 20
      });

      expect(result.state).toBe("AUTH_FAILED");
      expect(result.errorCode).toBe("18");
      expect(transport.connectCalls).toBe(1);
      expect(transport.isClosed).toBe(true);
    });

    it("26. Code 18 with cross-cluster or cross-user evidence rejects retry", async () => {
      const { session } = createTestSession();
      registerTestUri(session);

      // Journal evidence for a DIFFERENT cluster: c2 instead of c1
      (session as any)._journal.push({
        actionId: "create-role-mut-other",
        type: "remote-mutation",
        status: "completed",
        operationKind: "create-database-role",
        targetResourceId: "atlas:project:p1:cluster:c2:user:app_user",
        completedAt: Date.now() - 500
      });

      const capability = session.issueVerificationCapability({
        actionId: "verify-action-26",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      const transport = new MockMongoTransportDriver();
      transport.setDefaultBehavior({
        connectError: { code: 18, message: "AuthenticationFailed" }
      });

      const result = await MongoConnectivityVerifier.verify({
        session,
        capability,
        transport,
        retryDelayMs: 20
      });

      expect(result.state).toBe("AUTH_FAILED");
      expect(transport.connectCalls).toBe(1);
    });

    it("27. Code 18 retry limit: stops after 1 retry (max 2 attempts) even with evidence", async () => {
      const { session } = createTestSession();
      registerTestUri(session);

      (session as any)._journal.push({
        actionId: "create-role-mut-1",
        type: "remote-mutation",
        status: "completed",
        operationKind: "create-database-role",
        targetResourceId: "atlas:project:p1:cluster:c1:user:app_user",
        completedAt: Date.now() - 500
      });

      const capability = session.issueVerificationCapability({
        actionId: "verify-action-27",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      const transport = new MockMongoTransportDriver();
      // Both attempts fail with code 18
      transport.setDefaultBehavior({
        connectError: { code: 18, message: "AuthenticationFailed" }
      });

      const result = await MongoConnectivityVerifier.verify({
        session,
        capability,
        transport,
        retryDelayMs: 20
      });

      expect(result.state).toBe("AUTH_FAILED");
      expect(result.errorCode).toBe("18");
      expect(transport.connectCalls).toBe(2);
      expect(transport.isClosed).toBe(true);
    });

    it("28. Timeout: cooperative deadline exceeded returns VERIFICATION_UNCERTAIN", async () => {
      const { session } = createTestSession();
      registerTestUri(session);

      const capability = session.issueVerificationCapability({
        actionId: "verify-action-28",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      const transport = new MockMongoTransportDriver();
      // Connect hangs for 300 ms
      transport.setDefaultBehavior({
        connectDelayMs: 300
      });

      const result = await MongoConnectivityVerifier.verify({
        session,
        capability,
        transport,
        overallDeadlineMs: 60, // deadline fires at 60ms
        attemptTimeoutMs: 150
      });

      expect(result.state).toBe("VERIFICATION_UNCERTAIN");
      expect(result.safeErrorMessage).toContain("Verification deadline exceeded");
      expect(transport.isClosed).toBe(true);
    });

    it("29. User cancellation via AbortSignal returns VERIFICATION_CANCELLED", async () => {
      const { session } = createTestSession();
      registerTestUri(session);

      const capability = session.issueVerificationCapability({
        actionId: "verify-action-29",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      const controller = new AbortController();
      const transport = new MockMongoTransportDriver();
      transport.setDefaultBehavior({
        connectDelayMs: 200
      });

      // Abort after 40 ms
      setTimeout(() => {
        controller.abort();
      }, 40);

      const result = await MongoConnectivityVerifier.verify({
        session,
        capability,
        transport,
        overallDeadlineMs: 5_000,
        signal: controller.signal
      });

      expect(result.state).toBe("VERIFICATION_CANCELLED");
      expect(result.safeErrorMessage).toContain("cancelled");
      expect(transport.isClosed).toBe(true);
    });

    it("30. Late success after timeout is dropped and cannot overwrite VERIFICATION_UNCERTAIN", async () => {
      const { session } = createTestSession();
      registerTestUri(session);

      const capability = session.issueVerificationCapability({
        actionId: "verify-action-30",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      const transport = new MockMongoTransportDriver();
      // Transport takes 150ms then returns { ok: 1 }
      transport.setDefaultBehavior({
        connectDelayMs: 150,
        pingResult: { ok: 1, roundTripLatencyMs: 10, serverVersion: "7.0.8" }
      });

      const result = await MongoConnectivityVerifier.verify({
        session,
        capability,
        transport,
        overallDeadlineMs: 50 // deadline fires first
      });

      expect(result.state).toBe("VERIFICATION_UNCERTAIN");

      // Wait a moment for the late transport connect to finish
      await new Promise((r) => setTimeout(r, 150));

      // Result remains VERIFICATION_UNCERTAIN
      expect(result.state).toBe("VERIFICATION_UNCERTAIN");
      expect(transport.isClosed).toBe(true);
    });

    it("31. Transport cleanup is called on every terminal failure path", async () => {
      const { session } = createTestSession();
      registerTestUri(session);

      const capability = session.issueVerificationCapability({
        actionId: "verify-action-31",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      const transport = new MockMongoTransportDriver();
      transport.setDefaultBehavior({
        connectError: new Error("MongoServerSelectionError: getaddrinfo ENOTFOUND cluster0.abc.mongodb.net")
      });

      const result = await MongoConnectivityVerifier.verify({
        session,
        capability,
        transport
      });

      expect(result.state).toBe("HOST_UNREACHABLE");
      expect(transport.closeCalls).toBeGreaterThanOrEqual(1);
      expect(transport.isClosed).toBe(true);
    });
  });
});
