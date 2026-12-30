import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CrashRecoveryError,
  PipelineLockError,
  type PipelineId,
  type StepExecutionRecord,
  type WorkflowExecutionPlan
} from "@launchflow/core";
import { normalizeStepDefinition } from "@launchflow/executor";
import {
  acquirePipelineLock,
  checkProcessLiveness,
  readLeaseMetadata,
  resolvePipelineLockDir,
  setNativeWindowsReplaceAdapter,
  unlockPipeline,
  CheckpointStore,
  ExecutionJournal,
  readExecutionJournal,
  analyzePipelineRecovery,
  executePipelinePlan,
  executeWorkspacePlans
} from "@launchflow/workflow-engine";
import { runCli } from "../apps/cli/src/index.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

describe("Phase 5.3 — Pipeline Locks, Execution Journal & Crash Recovery", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "launchflow-phase5-3-test-"));
  });

  afterEach(() => {
    setNativeWindowsReplaceAdapter(null);
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  /* --------------------------------------------------------------------------
   * Substep 1: Lock Manager and Process Liveness
   * ------------------------------------------------------------------------ */
  describe("Substep 1: Lock Manager and Process Liveness", () => {
    it("successfully acquires an atomic pipeline lock directory and creates lease.json", async () => {
      const handle = await acquirePipelineLock({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        runId: "run-test-01"
      });

      expect(handle).toBeDefined();
      expect(handle.pipelineId).toBe("web");
      expect(handle.lease.pid).toBe(process.pid);
      expect(handle.lease.hostname).toBe(os.hostname());

      const lockDir = resolvePipelineLockDir(tempDir, "web");
      expect(fs.existsSync(lockDir)).toBe(true);

      const leaseFile = path.join(lockDir, "lease.json");
      expect(fs.existsSync(leaseFile)).toBe(true);

      const leaseData = JSON.parse(fs.readFileSync(leaseFile, "utf8"));
      expect(leaseData.leaseId).toBe(handle.lease.leaseId);

      // Clean release
      handle.release();
      expect(fs.existsSync(lockDir)).toBe(false);
    });

    it("rejects lock acquisition when active local process holds lock", async () => {
      const handle = await acquirePipelineLock({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        runId: "run-test-01"
      });

      await expect(
        acquirePipelineLock({
          canonicalProjectRoot: tempDir,
          pipelineId: "web",
          runId: "run-test-02"
        })
      ).rejects.toThrow(PipelineLockError);

      handle.release();
    });

    it("fails closed on cross-host locks (different hostname)", () => {
      // Liveness must return 'unknown' for remote machines
      const liveness = checkProcessLiveness(1234, "remote-machine-box", {
        currentHostname: "local-box"
      });
      expect(liveness).toBe("unknown");
    });

    it("confirms dead process for non-existent local PID (ESRCH)", () => {
      const liveness = checkProcessLiveness(99999999, os.hostname(), {
        currentHostname: os.hostname()
      });
      expect(liveness).toBe("dead");
    });

    it("confirms alive process for current process PID", () => {
      const liveness = checkProcessLiveness(process.pid, os.hostname(), {
        currentHostname: os.hostname()
      });
      expect(liveness).toBe("alive");
    });

    it("prevents automatic takeover even if lease expired when PID is still alive", async () => {
      const lockDir = resolvePipelineLockDir(tempDir, "web");
      fs.mkdirSync(lockDir, { recursive: true });

      // Expired lease, but with current living PID!
      const expiredLease = {
        schemaVersion: "1.0",
        pipelineId: "web",
        leaseId: "old-lease-123",
        runId: "run-old",
        pid: process.pid,
        hostname: os.hostname(),
        createdAt: new Date(Date.now() - 60000).toISOString(),
        expiresAt: new Date(Date.now() - 30000).toISOString(), // expired 30s ago
        heartbeatAt: new Date(Date.now() - 30000).toISOString(),
        ttlMs: 30000
      };
      fs.writeFileSync(path.join(lockDir, "lease.json"), JSON.stringify(expiredLease, null, 2));

      // Acquisition must fail because process is alive!
      await expect(
        acquirePipelineLock({
          canonicalProjectRoot: tempDir,
          pipelineId: "web",
          runId: "run-new"
        })
      ).rejects.toThrow(/is currently locked by active process/);
    });

    it("allows stale lock takeover when PID is confirmed dead and lease is expired", async () => {
      const lockDir = resolvePipelineLockDir(tempDir, "web");
      fs.mkdirSync(lockDir, { recursive: true });

      // Expired lease with confirmed dead PID
      const expiredLease = {
        schemaVersion: "1.0",
        pipelineId: "web",
        leaseId: "dead-lease-123",
        runId: "run-dead",
        pid: 99999999,
        hostname: os.hostname(),
        createdAt: new Date(Date.now() - 60000).toISOString(),
        expiresAt: new Date(Date.now() - 10000).toISOString(),
        heartbeatAt: new Date(Date.now() - 10000).toISOString(),
        ttlMs: 30000
      };
      fs.writeFileSync(path.join(lockDir, "lease.json"), JSON.stringify(expiredLease, null, 2));

      const newHandle = await acquirePipelineLock({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        runId: "run-takeover"
      });

      expect(newHandle).toBeDefined();
      expect(newHandle.lease.pid).toBe(process.pid);
      newHandle.release();
    });

    it("assertLockHeld detects lost ownership and triggers abort", async () => {
      const handle = await acquirePipelineLock({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        runId: "run-test-lost",
        ttlMs: 5000,
        heartbeatIntervalMs: 200
      });

      handle.assertLockHeld(); // valid

      // Simulate lock theft on disk
      const lockDir = resolvePipelineLockDir(tempDir, "web");
      const leaseFile = path.join(lockDir, "lease.json");
      const stolenLease = {
        schemaVersion: "1.0",
        pipelineId: "web",
        leaseId: "stolen-uuid",
        runId: "run-thief",
        pid: 1111,
        hostname: os.hostname(),
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 10000).toISOString(),
        heartbeatAt: new Date().toISOString(),
        ttlMs: 10000
      };
      fs.writeFileSync(leaseFile, JSON.stringify(stolenLease, null, 2));

      expect(() => handle.assertLockHeld()).toThrow(PipelineLockError);

      handle.release();
    });
  });

  /* --------------------------------------------------------------------------
   * Substep 1 (cont): Incomplete Lock Metadata Recovery & Operator Confirmation
   * ------------------------------------------------------------------------ */
  describe("Incomplete Lock Metadata Recovery & Operator Confirmation", () => {
    it("fails closed with INCOMPLETE_LOCK_METADATA if lease.json is missing", async () => {
      const lockDir = resolvePipelineLockDir(tempDir, "web");
      fs.mkdirSync(lockDir, { recursive: true });
      // No lease.json written!

      await expect(
        acquirePipelineLock({
          canonicalProjectRoot: tempDir,
          pipelineId: "web",
          runId: "run-incomplete"
        })
      ).rejects.toThrow(PipelineLockError);

      try {
        await acquirePipelineLock({
          canonicalProjectRoot: tempDir,
          pipelineId: "web",
          runId: "run-incomplete"
        });
      } catch (err: any) {
        expect(err.lockErrorCode).toBe("INCOMPLETE_LOCK_METADATA");
      }
    });

    it("fails closed with INCOMPLETE_LOCK_METADATA if lease.json is 0 bytes or malformed", async () => {
      const lockDir = resolvePipelineLockDir(tempDir, "web");
      fs.mkdirSync(lockDir, { recursive: true });
      fs.writeFileSync(path.join(lockDir, "lease.json"), ""); // 0 bytes

      await expect(
        acquirePipelineLock({
          canonicalProjectRoot: tempDir,
          pipelineId: "web",
          runId: "run-empty"
        })
      ).rejects.toThrow(PipelineLockError);

      // Malformed JSON
      fs.writeFileSync(path.join(lockDir, "lease.json"), "{ truncated_json: ");
      await expect(
        acquirePipelineLock({
          canonicalProjectRoot: tempDir,
          pipelineId: "web",
          runId: "run-malformed"
        })
      ).rejects.toThrow(PipelineLockError);
    });

    it("unlockPipeline requires --force-incomplete for corrupted locks", () => {
      const lockDir = resolvePipelineLockDir(tempDir, "web");
      fs.mkdirSync(lockDir, { recursive: true });

      // Unlock without force-incomplete
      expect(() =>
        unlockPipeline({
          canonicalProjectRoot: tempDir,
          pipelineId: "web",
          forceIncomplete: false
        })
      ).toThrow(PipelineLockError);
    });

    it("unlockPipeline with --force-incomplete requires explicit operator confirmation", () => {
      const lockDir = resolvePipelineLockDir(tempDir, "web");
      fs.mkdirSync(lockDir, { recursive: true });

      // Without confirmation
      expect(() =>
        unlockPipeline({
          canonicalProjectRoot: tempDir,
          pipelineId: "web",
          forceIncomplete: true,
          confirmed: false
        })
      ).toThrow(/Explicit operator confirmation is required/);

      // With confirmation
      const res = unlockPipeline({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        forceIncomplete: true,
        confirmed: true
      });

      expect(res.unlocked).toBe(true);
      expect(fs.existsSync(lockDir)).toBe(false);
    });

    it("unlockPipeline rejects --force-incomplete on an intact valid lease", async () => {
      const handle = await acquirePipelineLock({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        runId: "run-valid"
      });

      expect(() =>
        unlockPipeline({
          canonicalProjectRoot: tempDir,
          pipelineId: "web",
          forceIncomplete: true,
          confirmed: true
        })
      ).toThrow(/The '--force-incomplete' flag is only valid for corrupted or missing/);

      handle.release();
    });
  });

  /* --------------------------------------------------------------------------
   * Substep 2: Execution Journal and Durability
   * ------------------------------------------------------------------------ */
  describe("Substep 2: Execution Journal and Durability", () => {
    it("appends journal events sequentially with monotonic sequence numbers and fsync", () => {
      const journal = new ExecutionJournal({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        runId: "run-journal-01"
      });

      const e1 = journal.recordRunStarted({
        runId: "run-journal-01",
        pipelineId: "web",
        planHash: "hash123",
        startedAt: new Date().toISOString(),
        dryRun: false
      });
      expect(e1.seq).toBe(1);

      const e2 = journal.recordStepStarted({
        stepId: "step-1",
        stage: "validate",
        permissionLevel: "read-only",
        idempotency: "idempotent"
      });
      expect(e2.seq).toBe(2);

      const e3 = journal.recordStepCompleted({
        stepId: "step-1",
        status: "success",
        durationMs: 120,
        attempts: 1,
        exitCode: 0,
        stdoutSummary: "All checks passed"
      });
      expect(e3.seq).toBe(3);

      journal.close();

      const journalPath = path.join(
        tempDir,
        ".launchflow",
        "journals",
        "web",
        "run-journal-01.jsonl"
      );
      expect(fs.existsSync(journalPath)).toBe(true);

      const report = readExecutionJournal(journalPath);
      expect(report.totalRecords).toBe(3);
      expect(report.highestSequence).toBe(3);
      expect(report.isClean).toBe(true);
    });

    it("applies streaming secret redaction to journal text summaries", () => {
      const customSecret = "super-confidential-token-1234";
      const journal = new ExecutionJournal({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        runId: "run-journal-secrets",
        customSecrets: [customSecret]
      });

      journal.recordStepCompleted({
        stepId: "step-sec",
        status: "failure",
        durationMs: 50,
        attempts: 1,
        exitCode: 1,
        stdoutSummary: `Connecting with ${customSecret} and Bearer 12345678abcdefgh`,
        error: `Secret leaked: ${customSecret}`
      });

      journal.close();

      const journalPath = path.join(
        tempDir,
        ".launchflow",
        "journals",
        "web",
        "run-journal-secrets.jsonl"
      );
      const rawContent = fs.readFileSync(journalPath, "utf8");

      expect(rawContent).not.toContain(customSecret);
      expect(rawContent).toContain("[REDACTED]");
    });

    it("recovers gracefully from truncated partial EOF journal records", () => {
      const journal = new ExecutionJournal({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        runId: "run-partial-eof"
      });

      journal.recordRunStarted({
        runId: "run-partial-eof",
        pipelineId: "web",
        planHash: "hash123",
        startedAt: new Date().toISOString(),
        dryRun: false
      });
      journal.recordStepStarted({
        stepId: "step-1",
        stage: "validate",
        permissionLevel: "read-only",
        idempotency: "idempotent"
      });
      journal.close();

      const journalPath = path.join(
        tempDir,
        ".launchflow",
        "journals",
        "web",
        "run-partial-eof.jsonl"
      );
      // Simulate mid-write crash leaving partial JSON at EOF
      fs.appendFileSync(journalPath, '{"seq": 3, "type": "step_comp');

      const report = readExecutionJournal(journalPath);
      expect(report.totalRecords).toBe(2);
      expect(report.highestSequence).toBe(2);
      expect(report.truncatedLineDiscarded).toBe(true);
      expect(report.isClean).toBe(false);
    });
  });

  /* --------------------------------------------------------------------------
   * Substep 3: Checkpoint Generation Store
   * ------------------------------------------------------------------------ */
  describe("Substep 3: Checkpoint Generation Store", () => {
    it("saves immutable generations with explicit lastAppliedJournalSequence", () => {
      const gen1 = CheckpointStore.saveGeneration({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        runId: "run-gen-01",
        generation: 1,
        lastAppliedJournalSequence: 3,
        status: "in-progress",
        planHash: "plan-hash-abc",
        stepRecords: [],
        stepResults: {}
      });

      expect(gen1.generation).toBe(1);
      expect(gen1.lastAppliedJournalSequence).toBe(3);
      expect(gen1.integrityHash).toBeDefined();

      const gen2 = CheckpointStore.saveGeneration({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        runId: "run-gen-01",
        generation: 2,
        lastAppliedJournalSequence: 7,
        status: "in-progress",
        planHash: "plan-hash-abc",
        stepRecords: [
          {
            stepId: "step-1",
            name: "Lint",
            stage: "validate",
            status: "success",
            permissionLevel: "read-only",
            idempotency: "idempotent",
            attempts: 1,
            durationMs: 50,
            exitCode: 0
          }
        ],
        stepResults: {
          "step-1": { stepId: "step-1", status: "success", durationMs: 50, attempts: 1 }
        }
      });

      expect(gen2.generation).toBe(2);
      expect(gen2.lastAppliedJournalSequence).toBe(7);

      const runDir = path.join(tempDir, ".launchflow", "checkpoints", "web", "run-gen-01");
      const files = fs.readdirSync(runDir);
      // Both generations must be preserved immutably!
      expect(files.filter((f) => f.startsWith("gen-")).length).toBe(2);

      const latest = CheckpointStore.getLatestGeneration(tempDir, "web", "run-gen-01");
      expect(latest).toBeDefined();
      expect(latest?.generation).toBe(2);
      expect(latest?.lastAppliedJournalSequence).toBe(7);
      expect(latest?.stepRecords.length).toBe(1);
    });

    it("recovers latest generation even when advisory latest.json is corrupted or absent", () => {
      CheckpointStore.saveGeneration({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        runId: "run-advisory-test",
        generation: 1,
        lastAppliedJournalSequence: 2,
        status: "in-progress",
        planHash: "plan-hash",
        stepRecords: [],
        stepResults: {}
      });

      // Corrupt advisory pointer
      const latestPath = path.join(tempDir, ".launchflow", "checkpoints", "web", "latest.json");
      fs.writeFileSync(latestPath, "CORRUPTED_JSON");

      // Discovery still succeeds from generation files!
      const latest = CheckpointStore.getLatestGeneration(tempDir, "web", "run-advisory-test");
      expect(latest).toBeDefined();
      expect(latest?.generation).toBe(1);
    });

    it("maintains durable run index entries", () => {
      CheckpointStore.appendRunIndex(tempDir, {
        runId: "run-001",
        pipelineId: "web",
        startedAt: new Date().toISOString(),
        status: "in-progress",
        planHash: "plan-1",
        totalSteps: 3,
        succeededSteps: 1,
        failedSteps: 0
      });

      CheckpointStore.appendRunIndex(tempDir, {
        runId: "run-002",
        pipelineId: "web",
        startedAt: new Date().toISOString(),
        status: "success",
        planHash: "plan-1",
        totalSteps: 3,
        succeededSteps: 3,
        failedSteps: 0
      });

      const runs = CheckpointStore.listIndexedRuns(tempDir, "web");
      expect(runs.length).toBe(2);
      expect(runs[0]?.runId).toBe("run-001");
      expect(runs[1]?.runId).toBe("run-002");
    });
  });

  /* --------------------------------------------------------------------------
   * Substep 4: Crash Recovery and Decision Engine
   * ------------------------------------------------------------------------ */
  describe("Substep 4: Crash Recovery and Decision Engine", () => {
    const samplePlan: WorkflowExecutionPlan = {
      schemaVersion: "1.0",
      pipelineId: "web",
      provider: "vercel",
      trigger: { pipelineId: "web", branches: ["main"], manualTriggerOnly: false },
      planHash: "test-plan-hash-123",
      highestPermissionRequired: "local-process",
      requiredEnvVarNames: [],
      orderedSteps: [
        {
          stepId: "step-lint",
          name: "Lint",
          description: "Lint checks",
          pipelineId: "web",
          stage: "validate",
          stageOrderIndex: 0,
          permissionLevel: "read-only",
          executorType: "package-script",
          idempotency: "idempotent",
          dependencies: [],
          timeoutMs: 30000,
          retryPolicy: { maxAttempts: 1, backoffMs: 0 },
          workingDirectory: ".",
          commandSpec: null,
          requiredEnvVarNames: []
        },
        {
          stepId: "step-migrate",
          name: "Database Migration",
          description: "Database Migration",
          pipelineId: "web",
          stage: "version",
          stageOrderIndex: 1,
          permissionLevel: "local-process",
          executorType: "package-script",
          idempotency: "conditionally-idempotent",
          dependencies: ["step-lint"],
          timeoutMs: 30000,
          retryPolicy: { maxAttempts: 1, backoffMs: 0 },
          workingDirectory: ".",
          commandSpec: null,
          requiredEnvVarNames: []
        },
        {
          stepId: "step-deploy",
          name: "Deploy",
          description: "Deploy app",
          pipelineId: "web",
          stage: "publish",
          stageOrderIndex: 2,
          permissionLevel: "external-actions",
          executorType: "external-action-gated",
          idempotency: "non-idempotent",
          dependencies: ["step-migrate"],
          timeoutMs: 30000,
          retryPolicy: { maxAttempts: 1, backoffMs: 0 },
          workingDirectory: ".",
          commandSpec: null,
          requiredEnvVarNames: []
        }
      ],
      dag: {
        nodeCount: 3,
        edgeCount: 2,
        topologicalOrder: ["step-lint", "step-migrate", "step-deploy"],
        executionLayers: [["step-lint"], ["step-migrate"], ["step-deploy"]]
      }
    };

    it("reuses verified successful steps and re-runs idempotent steps", () => {
      const runId = "run-recover-01";
      const journal = new ExecutionJournal({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        runId
      });

      journal.recordRunStarted({
        runId,
        pipelineId: "web",
        planHash: samplePlan.planHash,
        startedAt: new Date().toISOString(),
        dryRun: false
      });
      // Step lint succeeded
      journal.recordStepStarted({
        stepId: "step-lint",
        stage: "validate",
        permissionLevel: "read-only",
        idempotency: "idempotent"
      });
      journal.recordStepCompleted({
        stepId: "step-lint",
        status: "success",
        durationMs: 40,
        attempts: 1,
        exitCode: 0
      });
      journal.close();

      CheckpointStore.appendRunIndex(tempDir, {
        runId,
        pipelineId: "web",
        startedAt: new Date().toISOString(),
        status: "in-progress",
        planHash: samplePlan.planHash,
        totalSteps: 3,
        succeededSteps: 1,
        failedSteps: 0
      });

      const recovery = analyzePipelineRecovery({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        plan: samplePlan,
        runId
      });

      expect(recovery.canResume).toBe(true);
      const lintDecision = recovery.decisions.find((d) => d.stepId === "step-lint");
      expect(lintDecision?.decision).toBe("reuse_verified_success");

      const migrateDecision = recovery.decisions.find((d) => d.stepId === "step-migrate");
      expect(migrateDecision?.decision).toBe("execute_unattempted");
    });

    it("requires explicit operator approval for interrupted conditionally-idempotent step", () => {
      const runId = "run-recover-conditional";
      const journal = new ExecutionJournal({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        runId
      });

      journal.recordRunStarted({
        runId,
        pipelineId: "web",
        planHash: samplePlan.planHash,
        startedAt: new Date().toISOString(),
        dryRun: false
      });
      journal.recordStepStarted({
        stepId: "step-lint",
        stage: "validate",
        permissionLevel: "read-only",
        idempotency: "idempotent"
      });
      journal.recordStepCompleted({
        stepId: "step-lint",
        status: "success",
        durationMs: 40,
        attempts: 1,
        exitCode: 0
      });
      // step-migrate started but crashed before completion!
      journal.recordStepStarted({
        stepId: "step-migrate",
        stage: "version",
        permissionLevel: "local-process",
        idempotency: "conditionally-idempotent"
      });
      journal.close();

      // Without approval -> canResume is false
      const unapproved = analyzePipelineRecovery({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        plan: samplePlan,
        runId,
        allowConditionalApproval: false
      });
      expect(unapproved.canResume).toBe(false);
      expect(unapproved.blockingStepId).toBe("step-migrate");

      // With explicit approval -> canResume is true
      const approved = analyzePipelineRecovery({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        plan: samplePlan,
        runId,
        allowConditionalApproval: true
      });
      expect(approved.canResume).toBe(true);
    });

    it("never automatically recovers interrupted non-idempotent steps", () => {
      const runId = "run-recover-non-idempotent";
      const journal = new ExecutionJournal({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        runId
      });

      journal.recordRunStarted({
        runId,
        pipelineId: "web",
        planHash: samplePlan.planHash,
        startedAt: new Date().toISOString(),
        dryRun: false
      });
      // step-deploy was in-flight when crashed
      journal.recordStepStarted({
        stepId: "step-deploy",
        stage: "publish",
        permissionLevel: "external-actions",
        idempotency: "non-idempotent"
      });
      journal.close();

      const recovery = analyzePipelineRecovery({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        plan: samplePlan,
        runId
      });

      expect(recovery.canResume).toBe(false);
      expect(recovery.blockingStepId).toBe("step-deploy");
      const deployDecision = recovery.decisions.find((d) => d.stepId === "step-deploy");
      expect(deployDecision?.decision).toBe("abort_non_idempotent");
    });
  });

  /* --------------------------------------------------------------------------
   * Substep 5: Full Pipeline Execution with Locking & Durability
   * ------------------------------------------------------------------------ */
  describe("Substep 5: Full Pipeline Execution with Locking & Durability", () => {
    it("executes pipeline, acquires lock, persists journal and checkpoints, and safely releases", async () => {
      const step = normalizeStepDefinition({
        stepId: "check-1",
        name: "Check One",
        description: "Internal check",
        pipelineId: "web",
        stage: "validate",
        permissionLevel: "read-only",
        executorType: "internal-check",
        idempotency: "idempotent",
        dependencies: []
      });

      const plan: WorkflowExecutionPlan = {
        schemaVersion: "1.0",
        pipelineId: "web",
        provider: "vercel",
        trigger: { pipelineId: "web", branches: ["main"], manualTriggerOnly: false },
        planHash: "e2e-plan-hash",
        highestPermissionRequired: "read-only",
        requiredEnvVarNames: [],
        orderedSteps: [step],
        dag: {
          nodeCount: 1,
          edgeCount: 0,
          topologicalOrder: ["check-1"],
          executionLayers: [["check-1"]]
        }
      };

      const report = await executePipelinePlan(plan, {
        canonicalProjectRoot: tempDir,
        workingDirectory: tempDir,
        dryRun: false
      });

      expect(report.status).toBe("success");

      // Verify lock was released
      const lockDir = resolvePipelineLockDir(tempDir, "web");
      expect(fs.existsSync(lockDir)).toBe(false);

      // Verify checkpoints were written
      const runs = CheckpointStore.listIndexedRuns(tempDir, "web");
      expect(runs.length).toBe(1);
      expect(runs[0]?.status).toBe("success");

      const latestGen = CheckpointStore.getLatestGeneration(tempDir, "web", runs[0]!.runId);
      expect(latestGen).toBeDefined();
      expect(latestGen?.status).toBe("success");
    });

    it("keeps Web and Android locks and checkpoints strictly independent", async () => {
      const webHandle = await acquirePipelineLock({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        runId: "web-run-01"
      });

      // Android lock must succeed even while Web is locked
      const androidHandle = await acquirePipelineLock({
        canonicalProjectRoot: tempDir,
        pipelineId: "android",
        runId: "android-run-01"
      });

      expect(webHandle).toBeDefined();
      expect(androidHandle).toBeDefined();

      expect(fs.existsSync(resolvePipelineLockDir(tempDir, "web"))).toBe(true);
      expect(fs.existsSync(resolvePipelineLockDir(tempDir, "android"))).toBe(true);

      webHandle.release();
      androidHandle.release();
    });
  });

  /* --------------------------------------------------------------------------
   * Substep 6: CLI Unlock & Dry-Run Invariants
   * ------------------------------------------------------------------------ */
  describe("Substep 6: CLI Integration & Invariants", () => {
    it("CLI unlock command removes confirmed stale lock", async () => {
      const lockDir = resolvePipelineLockDir(tempDir, "web");
      fs.mkdirSync(lockDir, { recursive: true });

      // Expired lock from dead process
      const expiredLease = {
        schemaVersion: "1.0",
        pipelineId: "web",
        leaseId: "cli-test-dead",
        runId: "run-dead",
        pid: 99999999,
        hostname: os.hostname(),
        createdAt: new Date(Date.now() - 60000).toISOString(),
        expiresAt: new Date(Date.now() - 10000).toISOString(),
        heartbeatAt: new Date(Date.now() - 10000).toISOString(),
        ttlMs: 30000
      };
      fs.writeFileSync(path.join(lockDir, "lease.json"), JSON.stringify(expiredLease, null, 2));

      const outcome = await runCli(["unlock", "web", "--yes"], { cwd: tempDir });
      expect(outcome.exitCode).toBe(0);
      expect(fs.existsSync(lockDir)).toBe(false);
    });

    it("CLI dry-run modifies zero project files and leaves zero lock directories", async () => {
      const configYaml = [
        "name: dry-run-project",
        "project:",
        "  type: web",
        "  framework: vite",
        "  packageManager: npm",
        "triggers:",
        "  ci: [push]",
        "  web:",
        "    branches: [main]",
        "web:",
        "  enabled: true",
        "  provider: netlify",
        "  targetDirectory: .",
        "  build:",
        "    command: npm run build",
        "    output: dist",
        ""
      ].join("\n");

      fs.writeFileSync(path.join(tempDir, "launchflow.yml"), configYaml);
      fs.writeFileSync(
        path.join(tempDir, "package.json"),
        JSON.stringify(
          {
            name: "dry-run-project",
            version: "1.0.0",
            scripts: {
              build: "node -e \"console.log('build ok')\""
            }
          },
          null,
          2
        )
      );

      const outcome = await runCli(["run", "--dry-run"], { cwd: tempDir });
      expect(outcome.exitCode).toBe(0);

      // Verify zero files in .launchflow
      const launchflowDir = path.join(tempDir, ".launchflow");
      expect(fs.existsSync(launchflowDir)).toBe(false);
    });
  });
});
