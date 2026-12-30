/**
 * LaunchFlow Phase 2 — Milestone 2.5C.3: Time Integrity Remediation Tests
 *
 * Verifies monotonic time guarantees across:
 * 1. Official MongoDB Transport ping latency measurement under wall-clock jumps and rollbacks.
 * 2. Session-local verification capability monotonic lifetime and expiration.
 * 3. In-memory role-provisioning evidence recency and immunity to wall-clock rollback.
 * 4. Deterministic clock injection with zero real-time waiting or sleep calls.
 */

import { describe, expect, it, vi, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
  OfficialMongoTransportDriver,
  type MongoClientLike
} from "@launchflow/mongodb-atlas-adapter";
import {
  ExecutionSession,
  generatePlanApprovalToken,
  computeTokenSignature,
  type SessionPlan
} from "@launchflow/setup-engine";
import {
  LaunchFlowError,
  type AuthorizedVerificationCapability
} from "@launchflow/core";

describe("Milestone 2.5C.3: Final Time Integrity Remediation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ============================================================================
  // Suite 1: MongoDB Ping Latency Monotonic Time & Clock Skew Immunity
  // ============================================================================

  describe("Suite 1: OfficialMongoTransportDriver Ping Latency", () => {
    function createMockClientWithPing(pingHandler: () => Promise<any>): MongoClientLike {
      return {
        connect: async function () {
          return this;
        },
        db: () => ({
          command: async (cmd: Record<string, unknown>) => {
            if (cmd.ping !== 1) {
              throw new Error(`Unexpected command: ${JSON.stringify(cmd)}`);
            }
            return await pingHandler();
          }
        }),
        close: async () => {}
      };
    }

    it("1. Measures accurate ping latency using monotonic clock under simulated wall-clock rollback", async () => {
      let mockMonotonicMs = 1_000.0;
      let mockWallClockMs = 1_700_000_000_000;

      vi.spyOn(Date, "now").mockImplementation(() => mockWallClockMs);

      const driver = new OfficialMongoTransportDriver({
        clientFactory: () =>
          createMockClientWithPing(async () => {
            // Simulate wall clock stepping backward by 60,000 ms during ping execution
            mockWallClockMs -= 60_000;
            // Simulate monotonic clock advancing forward by 42 ms
            mockMonotonicMs += 42.0;
            return { ok: 1, version: "7.0.5" };
          }),
        monotonicClock: () => mockMonotonicMs
      });

      await driver.connect("mongodb+srv://admin:pass@cluster0.abc.mongodb.net/testdb");
      const result = await driver.ping();

      // Latency must measure exactly monotonic elapsed time (42 ms) and NEVER be negative
      expect(result.ok).toBe(1);
      expect(result.roundTripLatencyMs).toBe(42);
      expect(result.roundTripLatencyMs).toBeGreaterThanOrEqual(0);
      expect(result.serverVersion).toBe("7.0.5");
    });

    it("2. Measures accurate ping latency under simulated wall-clock forward jump", async () => {
      let mockMonotonicMs = 5_000.0;
      let mockWallClockMs = 1_700_000_000_000;

      vi.spyOn(Date, "now").mockImplementation(() => mockWallClockMs);

      const driver = new OfficialMongoTransportDriver({
        clientFactory: () =>
          createMockClientWithPing(async () => {
            // Simulate wall clock jumping forward by 300,000 ms (5 minutes)
            mockWallClockMs += 300_000;
            // Monotonic clock advances by 18 ms
            mockMonotonicMs += 18.0;
            return { ok: 1 };
          }),
        monotonicClock: () => mockMonotonicMs
      });

      await driver.connect("mongodb+srv://admin:pass@cluster0.abc.mongodb.net/testdb");
      const result = await driver.ping();

      // Latency must be 18 ms, completely ignoring the 5-minute wall-clock jump
      expect(result.ok).toBe(1);
      expect(result.roundTripLatencyMs).toBe(18);
    });

    it("3. Ensures ping latency is strictly non-negative even with sub-millisecond or zero elapsed delta", async () => {
      let mockMonotonicMs = 2_000.0;

      const driver = new OfficialMongoTransportDriver({
        clientFactory: () =>
          createMockClientWithPing(async () => {
            // Elapsed delta is 0
            return { ok: 1 };
          }),
        monotonicClock: () => mockMonotonicMs
      });

      await driver.connect("mongodb+srv://admin:pass@cluster0.abc.mongodb.net/testdb");
      const result = await driver.ping();

      expect(result.ok).toBe(1);
      expect(result.roundTripLatencyMs).toBe(0);
    });
  });

  // ============================================================================
  // Suite 2: Verification Capability Monotonic Expiration & Clock Shift Immunity
  // ============================================================================

  describe("Suite 2: ExecutionSession Capability Monotonic Expiration", () => {
    function createDeterministicSession(clock: {
      getEpoch: () => number;
      getMonotonic: () => number;
    }) {
      const canonicalProjectRoot = path.resolve(os.tmpdir(), `lf-time-test-${crypto.randomUUID()}`);
      fs.mkdirSync(canonicalProjectRoot, { recursive: true });
      const keyDir = path.join(canonicalProjectRoot, ".keys");
      fs.mkdirSync(keyDir, { recursive: true });

      const targetEnvironment = "development" as const;
      const sessionPlan: SessionPlan = {
        planHash: "hash-time-12345",
        canonicalProjectRoot,
        targetEnvironment,
        localFiles: [],
        remoteMutations: []
      };

      const token = generatePlanApprovalToken({
        planHash: sessionPlan.planHash,
        canonicalProjectRoot,
        targetEnvironment,
        affectedPaths: [],
        keyDir
      });

      const session = ExecutionSession.initialize(sessionPlan, token, undefined, keyDir, {
        epochClock: clock.getEpoch,
        monotonicClock: clock.getMonotonic
      });

      session.registerEphemeralSecret({
        mutationId: "atlas-resolve-conn-p1-c1",
        sourceServiceId: "mongodb-atlas",
        targetServiceId: "api",
        secretKey: "MONGODB_URI",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri",
        operationKind: "resolve-database-connection-uri",
        secretValue: "mongodb+srv://app_user:secret_pass123@cluster0.abc.mongodb.net/testdb"
      });

      return { session, canonicalProjectRoot, keyDir };
    }

    it("1. Capability remains valid when wall clock rolls back but monotonic lifetime is within bounds", () => {
      let currentEpoch = 1_700_000_000_000;
      let currentMonotonic = 10_000.0;

      const { session } = createDeterministicSession({
        getEpoch: () => currentEpoch,
        getMonotonic: () => currentMonotonic
      });

      const capability = session.issueVerificationCapability({
        actionId: "verify-action-time-1",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      // Simulate wall clock stepping backward by 10 minutes (600,000 ms)
      currentEpoch -= 600_000;
      // Monotonic clock advances by only 2,500 ms (< 60,000 ms max lifetime)
      currentMonotonic += 2_500.0;

      // Must succeed: wall clock rollback cannot falsely invalidate an otherwise valid capability
      const resolved = session.resolveSecretForVerification(capability);
      expect(resolved).toBe("mongodb+srv://app_user:secret_pass123@cluster0.abc.mongodb.net/testdb");
    });

    it("2. Capability remains valid when wall clock jumps forward but monotonic lifetime is within bounds", () => {
      let currentEpoch = 1_700_000_000_000;
      let currentMonotonic = 20_000.0;

      const { session } = createDeterministicSession({
        getEpoch: () => currentEpoch,
        getMonotonic: () => currentMonotonic
      });

      const capability = session.issueVerificationCapability({
        actionId: "verify-action-time-2",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      // Simulate wall clock jumping forward by 2 hours (7,200,000 ms)
      currentEpoch += 7_200_000;
      // Monotonic clock advances by only 5,000 ms (< 60,000 ms max lifetime)
      currentMonotonic += 5_000.0;

      // Must succeed: wall clock jump forward cannot prematurely expire a capability whose monotonic lifetime is valid
      const resolved = session.resolveSecretForVerification(capability);
      expect(resolved).toBe("mongodb+srv://app_user:secret_pass123@cluster0.abc.mongodb.net/testdb");
    });

    it("3. Capability expires after monotonic lifetime exceeds 60 seconds", () => {
      let currentEpoch = 1_700_000_000_000;
      let currentMonotonic = 30_000.0;

      const { session } = createDeterministicSession({
        getEpoch: () => currentEpoch,
        getMonotonic: () => currentMonotonic
      });

      const capability = session.issueVerificationCapability({
        actionId: "verify-action-time-3",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      // Monotonic clock advances by 61,000 ms (> 60,000 ms max lifetime)
      currentMonotonic += 61_000.0;

      expect(() => session.resolveSecretForVerification(capability)).toThrow(
        /CAPABILITY_EXPIRED/
      );
    });

    it("4. Wall-clock rollback cannot extend capability validity past monotonic 60-second lifetime", () => {
      let currentEpoch = 1_700_000_000_000;
      let currentMonotonic = 40_000.0;

      const { session } = createDeterministicSession({
        getEpoch: () => currentEpoch,
        getMonotonic: () => currentMonotonic
      });

      const capability = session.issueVerificationCapability({
        actionId: "verify-action-time-4",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      // Wall clock rolled backward by 30 minutes
      currentEpoch -= 1_800_000;
      // Monotonic time has exceeded 60 seconds (65,000 ms)
      currentMonotonic += 65_000.0;

      // Must be rejected: wall clock rollback cannot grant extended life
      expect(() => session.resolveSecretForVerification(capability)).toThrow(
        /CAPABILITY_EXPIRED/
      );
    });

    it("5. Replay protection and atomic single-use remain intact after successful validation", () => {
      let currentEpoch = 1_700_000_000_000;
      let currentMonotonic = 50_000.0;

      const { session } = createDeterministicSession({
        getEpoch: () => currentEpoch,
        getMonotonic: () => currentMonotonic
      });

      const capability = session.issueVerificationCapability({
        actionId: "verify-action-time-5",
        mutationId: "atlas-resolve-conn-p1-c1",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
      });

      // First use succeeds
      const first = session.resolveSecretForVerification(capability);
      expect(first).toBeDefined();

      // Second use must be blocked by single-use check
      expect(() => session.resolveSecretForVerification(capability)).toThrow(
        /CAPABILITY_ALREADY_CONSUMED/
      );
    });
  });

  // ============================================================================
  // Suite 3: Role Provisioning Evidence Monotonic Recency & Anti-Rollback Guards
  // ============================================================================

  describe("Suite 3: Role Provisioning Evidence Monotonic Recency", () => {
    function createSessionWithClocks(clock: {
      getEpoch: () => number;
      getMonotonic: () => number;
    }) {
      const canonicalProjectRoot = path.resolve(os.tmpdir(), `lf-evidence-test-${crypto.randomUUID()}`);
      fs.mkdirSync(canonicalProjectRoot, { recursive: true });
      const keyDir = path.join(canonicalProjectRoot, ".keys");
      fs.mkdirSync(keyDir, { recursive: true });

      const sessionPlan: SessionPlan = {
        planHash: "hash-evidence-12345",
        canonicalProjectRoot,
        targetEnvironment: "development",
        localFiles: [],
        remoteMutations: []
      };

      const token = generatePlanApprovalToken({
        planHash: sessionPlan.planHash,
        canonicalProjectRoot,
        targetEnvironment: "development",
        affectedPaths: [],
        keyDir
      });

      const session = ExecutionSession.initialize(sessionPlan, token, undefined, keyDir, {
        epochClock: clock.getEpoch,
        monotonicClock: clock.getMonotonic
      });

      return session;
    }

    it("1. Role evidence remains valid within the monotonic 10-second window", () => {
      let currentEpoch = 1_700_000_000_000;
      let currentMonotonic = 100_000.0;

      const session = createSessionWithClocks({
        getEpoch: () => currentEpoch,
        getMonotonic: () => currentMonotonic
      });

      const targetResourceId = "atlas:project:p1:cluster:c1:user:test_user";

      // Simulate a completed create-database-role mutation recorded in the journal
      // (as populated by dispatchRemoteMutation with monotonic completion timestamp)
      const journal = (session as any)._journal;
      journal.push({
        actionId: "mut-role-1",
        type: "remote-mutation",
        status: "completed",
        operationKind: "create-database-role",
        targetResourceId,
        completedAt: currentEpoch,
        completedMonotonicMs: currentMonotonic
      });

      // Advance monotonic time by 8,000 ms (< 10,000 ms)
      currentMonotonic += 8_000.0;
      currentEpoch += 8_000;

      expect(session.hasRecentRoleProvisioningEvidence(targetResourceId, 10_000)).toBe(true);
    });

    it("2. Role evidence expires after the monotonic 10-second window", () => {
      let currentEpoch = 1_700_000_000_000;
      let currentMonotonic = 200_000.0;

      const session = createSessionWithClocks({
        getEpoch: () => currentEpoch,
        getMonotonic: () => currentMonotonic
      });

      const targetResourceId = "atlas:project:p1:cluster:c1:user:test_user";

      const journal = (session as any)._journal;
      journal.push({
        actionId: "mut-role-2",
        type: "remote-mutation",
        status: "completed",
        operationKind: "create-database-role",
        targetResourceId,
        completedAt: currentEpoch,
        completedMonotonicMs: currentMonotonic
      });

      // Advance monotonic time by 11,000 ms (> 10,000 ms)
      currentMonotonic += 11_000.0;
      currentEpoch += 11_000;

      expect(session.hasRecentRoleProvisioningEvidence(targetResourceId, 10_000)).toBe(false);
    });

    it("3. Wall-clock rollback cannot keep expired role evidence eligible", () => {
      let currentEpoch = 1_700_000_000_000;
      let currentMonotonic = 300_000.0;

      const session = createSessionWithClocks({
        getEpoch: () => currentEpoch,
        getMonotonic: () => currentMonotonic
      });

      const targetResourceId = "atlas:project:p1:cluster:c1:user:test_user";

      const journal = (session as any)._journal;
      journal.push({
        actionId: "mut-role-3",
        type: "remote-mutation",
        status: "completed",
        operationKind: "create-database-role",
        targetResourceId,
        completedAt: currentEpoch,
        completedMonotonicMs: currentMonotonic
      });

      // 15 seconds have passed monotonically (evidence is genuinely expired)
      currentMonotonic += 15_000.0;
      // BUT system wall clock steps backward by 10 minutes (600,000 ms)
      // In the old buggy implementation, now - completedAt would be negative (-585,000 ms <= 10,000 ms)
      // and falsely pass. Under monotonic time, it must be FALSE.
      currentEpoch -= 600_000;

      expect(session.hasRecentRoleProvisioningEvidence(targetResourceId, 10_000)).toBe(false);
    });

    it("4. Rejects role evidence with non-matching resource ID, inactive session, or non-role operation", () => {
      let currentEpoch = 1_700_000_000_000;
      let currentMonotonic = 400_000.0;

      const session = createSessionWithClocks({
        getEpoch: () => currentEpoch,
        getMonotonic: () => currentMonotonic
      });

      const targetResourceId = "atlas:project:p1:cluster:c1:user:test_user";

      const journal = (session as any)._journal;
      journal.push({
        actionId: "mut-cluster-1",
        type: "remote-mutation",
        status: "completed",
        operationKind: "create-database-cluster", // Not a role
        targetResourceId,
        completedAt: currentEpoch,
        completedMonotonicMs: currentMonotonic
      });

      expect(session.hasRecentRoleProvisioningEvidence(targetResourceId, 10_000)).toBe(false);
      expect(session.hasRecentRoleProvisioningEvidence("atlas:project:p1:cluster:c1:user:other_user", 10_000)).toBe(false);

      // Inactive session
      session.completeSession();
      expect(session.hasRecentRoleProvisioningEvidence(targetResourceId, 10_000)).toBe(false);
    });
  });
});

