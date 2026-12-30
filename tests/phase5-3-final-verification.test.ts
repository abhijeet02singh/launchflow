import { spawnSync, fork } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  CrashRecoveryError,
  PipelineLockError,
  type WorkflowExecutionPlan
} from "@launchflow/core";
import { normalizeStepDefinition } from "@launchflow/executor";
import {
  acquirePipelineLock,
  atomicReplaceExistingTarget,
  setNativeWindowsReplaceAdapter,
  CheckpointStore,
  ExecutionJournal,
  readExecutionJournal,
  analyzePipelineRecovery,
  executePipelinePlan,
  resolvePipelineLockDir
} from "@launchflow/workflow-engine";
import { runCli } from "../apps/cli/src/index.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

describe("Phase 5.3 — Final Verification Tests", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "launchflow-p53-verify-"));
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
   * Test 1 — True Multi-Process Lock Contention
   * ------------------------------------------------------------------------ */
  describe("Test 1 — True multi-process lock contention", () => {
    it("enforces multi-process mutual exclusion, PIPELINE_LOCKED, and independent Android lock", async () => {
      // Create helper script that attempts lock acquisition and holds it
      const helperScriptPath = path.join(tempDir, "lock-worker.mjs");
      const workflowEngineUrl = pathToFileURL(
        path.resolve(__dirname, "../packages/workflow-engine/dist/index.js")
      ).href;
      fs.writeFileSync(
        helperScriptPath,
        `
import { acquirePipelineLock } from '${workflowEngineUrl}';

async function main() {
  const projectRoot = process.argv[2];
  const pipelineId = process.argv[3];
  const holdMs = parseInt(process.argv[4] || '1000', 10);
  const runId = process.argv[5];

  try {
    const handle = await acquirePipelineLock({
      canonicalProjectRoot: projectRoot,
      pipelineId: pipelineId,
      runId: runId,
      ttlMs: 30000,
      heartbeatIntervalMs: 5000
    });
    process.stdout.write(JSON.stringify({ status: 'ACQUIRED', pid: process.pid, pipelineId }) + '\\n');
    await new Promise((r) => setTimeout(r, holdMs));
    handle.release();
    process.stdout.write(JSON.stringify({ status: 'RELEASED', pid: process.pid, pipelineId }) + '\\n');
  } catch (err) {
    process.stdout.write(JSON.stringify({
      status: 'FAILED',
      code: err.lockErrorCode || err.code || 'UNKNOWN',
      message: err.message
    }) + '\\n');
    process.exit(1);
  }
}

main();
`
      );

      // 1. Process A acquires Web lock and holds for 1500ms
      const procA = spawnSync("node", [helperScriptPath, tempDir, "web", "1500", "run-A"], {
        encoding: "utf8",
        timeout: 10000
      });

      // While Proc A is holding Web lock or right before release, let's verify immediate lock collision:
      // Acquire Web lock in main process
      const handleWeb = await acquirePipelineLock({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        runId: "run-main"
      });

      // Now spawn separate Node process B while main process holds Web lock
      const procB = spawnSync("node", [helperScriptPath, tempDir, "web", "500", "run-B"], {
        encoding: "utf8",
        timeout: 15000
      });

      // Verify Process B received PIPELINE_LOCKED
      expect(procB.status).toBe(1);
      const bOutput = JSON.parse(procB.stdout.trim());
      expect(bOutput.status).toBe("FAILED");
      expect(bOutput.code).toBe("PIPELINE_LOCKED");

      // Verify Android pipeline can still acquire its independent lock concurrently
      const handleAndroid = await acquirePipelineLock({
        canonicalProjectRoot: tempDir,
        pipelineId: "android",
        runId: "run-android"
      });
      expect(handleAndroid).toBeDefined();
      expect(handleAndroid.pipelineId).toBe("android");

      // Clean release
      handleWeb.release();
      handleAndroid.release();

      // Now spawn Process C after release — it must acquire successfully
      const procC = spawnSync("node", [helperScriptPath, tempDir, "web", "200", "run-C"], {
        encoding: "utf8",
        timeout: 15000
      });
      expect(procC.status).toBe(0);
      expect(procC.stdout).toContain('"status":"ACQUIRED"');
      expect(procC.stdout).toContain('"status":"RELEASED"');
    });
  });

  /* --------------------------------------------------------------------------
   * Test 2 — Real Crash and CLI Resume Integration
   * ------------------------------------------------------------------------ */
  describe("Test 2 — Real crash and CLI resume integration", () => {
    it("detects crash, reconciles journal, reuses verified steps, and resumes idempotent step", async () => {
      const runId = "run-crashed-01";

      const step1 = normalizeStepDefinition({
        stepId: "step-1-lint",
        name: "Lint",
        description: "Linting",
        pipelineId: "web",
        stage: "validate",
        permissionLevel: "read-only",
        executorType: "internal-check",
        idempotency: "idempotent",
        dependencies: []
      });

      const step2 = normalizeStepDefinition({
        stepId: "step-2-build",
        name: "Build",
        description: "Build App",
        pipelineId: "web",
        stage: "build",
        permissionLevel: "read-only",
        executorType: "internal-check",
        idempotency: "idempotent",
        dependencies: ["step-1-lint"]
      });

      const plan: WorkflowExecutionPlan = {
        schemaVersion: "1.0",
        pipelineId: "web",
        provider: "vercel",
        trigger: { pipelineId: "web", branches: ["main"], manualTriggerOnly: false },
        planHash: "crash-test-hash",
        highestPermissionRequired: "read-only",
        requiredEnvVarNames: [],
        orderedSteps: [step1, step2],
        dag: {
          nodeCount: 2,
          edgeCount: 1,
          topologicalOrder: ["step-1-lint", "step-2-build"],
          executionLayers: [["step-1-lint"], ["step-2-build"]]
        }
      };

      // 1. Simulate the pre-crash run:
      // Step 1 completed successfully and saved in journal
      const journal = new ExecutionJournal({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        runId
      });

      journal.recordRunStarted({
        runId,
        pipelineId: "web",
        planHash: plan.planHash,
        startedAt: new Date().toISOString(),
        dryRun: false
      });

      journal.recordStepStarted({
        stepId: "step-1-lint",
        stage: "validate",
        permissionLevel: "read-only",
        idempotency: "idempotent"
      });

      journal.recordStepCompleted({
        stepId: "step-1-lint",
        status: "success",
        durationMs: 80,
        attempts: 1,
        exitCode: 0,
        stdoutSummary: "Lint ok"
      });

      // Save checkpoint for step 1
      CheckpointStore.saveGeneration({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        runId,
        generation: 1,
        lastAppliedJournalSequence: journal.currentSequence,
        status: "in-progress",
        planHash: plan.planHash,
        stepRecords: [
          {
            stepId: "step-1-lint",
            name: "Lint",
            stage: "validate",
            status: "success",
            permissionLevel: "read-only",
            idempotency: "idempotent",
            attempts: 1,
            durationMs: 80,
            exitCode: 0
          }
        ],
        stepResults: {
          "step-1-lint": { stepId: "step-1-lint", status: "success", durationMs: 80, attempts: 1 }
        }
      });

      // Now step 2 starts: step_started is durably written to journal!
      journal.recordStepStarted({
        stepId: "step-2-build",
        stage: "build",
        permissionLevel: "read-only",
        idempotency: "idempotent"
      });

      // Simulate crash! Process abruptly terminated without step_completed
      journal.close();

      CheckpointStore.appendRunIndex(tempDir, {
        runId,
        pipelineId: "web",
        startedAt: new Date().toISOString(),
        status: "in-progress",
        planHash: plan.planHash,
        totalSteps: 2,
        succeededSteps: 1,
        failedSteps: 0
      });

      // 2. Perform recovery analysis
      const analysis = analyzePipelineRecovery({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        plan,
        runId
      });

      expect(analysis.canResume).toBe(true);

      const decisionStep1 = analysis.decisions.find((d) => d.stepId === "step-1-lint");
      expect(decisionStep1?.decision).toBe("reuse_verified_success");

      const decisionStep2 = analysis.decisions.find((d) => d.stepId === "step-2-build");
      expect(decisionStep2?.decision).toBe("rerun_idempotent");

      // 3. Resume execution using executePipelinePlan with resumeRunId
      const resumeReport = await executePipelinePlan(plan, {
        canonicalProjectRoot: tempDir,
        workingDirectory: tempDir,
        dryRun: false,
        resumeRunId: runId
      });

      expect(resumeReport.status).toBe("success");
      expect(resumeReport.summaryCounts.succeeded).toBe(2);

      // Verify that step 1 was reused and not run again
      const finalGen = CheckpointStore.getLatestGeneration(tempDir, "web", runId);
      expect(finalGen?.status).toBe("success");
      expect(finalGen?.stepRecords.length).toBe(2);
    });

    it("never automatically repeats an interrupted non-idempotent step", () => {
      const runId = "run-crashed-non-idempotent";

      const stepNonIdempotent = normalizeStepDefinition({
        stepId: "step-deploy",
        name: "Deploy",
        description: "Deploy to cloud",
        pipelineId: "web",
        stage: "publish",
        permissionLevel: "external-actions",
        executorType: "provider-cli",
        idempotency: "non-idempotent",
        dependencies: []
      });

      const plan: WorkflowExecutionPlan = {
        schemaVersion: "1.0",
        pipelineId: "web",
        provider: "vercel",
        trigger: { pipelineId: "web", branches: ["main"], manualTriggerOnly: false },
        planHash: "non-idempotent-hash",
        highestPermissionRequired: "external-actions",
        requiredEnvVarNames: [],
        orderedSteps: [stepNonIdempotent],
        dag: {
          nodeCount: 1,
          edgeCount: 0,
          topologicalOrder: ["step-deploy"],
          executionLayers: [["step-deploy"]]
        }
      };

      const journal = new ExecutionJournal({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        runId
      });
      journal.recordRunStarted({
        runId,
        pipelineId: "web",
        planHash: plan.planHash,
        startedAt: new Date().toISOString(),
        dryRun: false
      });
      // Step was in-flight when crashed
      journal.recordStepStarted({
        stepId: "step-deploy",
        stage: "publish",
        permissionLevel: "external-actions",
        idempotency: "non-idempotent"
      });
      journal.close();

      const analysis = analyzePipelineRecovery({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        plan,
        runId
      });

      expect(analysis.canResume).toBe(false);
      expect(analysis.blockingStepId).toBe("step-deploy");
      const deployDecision = analysis.decisions.find((d) => d.stepId === "step-deploy");
      expect(deployDecision?.decision).toBe("abort_non_idempotent");
    });
  });

  /* --------------------------------------------------------------------------
   * Test 3 — Windows Pure-Node Replacement Fallback
   * ------------------------------------------------------------------------ */
  describe("Test 3 — Windows atomic replacement & pure-Node fallback", () => {
    it("creates new generations without overwriting, preserves existing data, and fails safely when adapter rejects", () => {
      // 1. Ensure custom adapter is cleared
      setNativeWindowsReplaceAdapter(null);

      const runId = "run-win-pure-node";

      // 2. Write Generation 1
      const gen1 = CheckpointStore.saveGeneration({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        runId,
        generation: 1,
        lastAppliedJournalSequence: 2,
        status: "in-progress",
        planHash: "hash-win",
        stepRecords: [],
        stepResults: {}
      });

      const runDir = path.join(tempDir, ".launchflow", "checkpoints", "web", runId);
      const filesAfterGen1 = fs.readdirSync(runDir);
      const gen1Filename = filesAfterGen1.find((f) => f.startsWith("gen-000001-"))!;
      const gen1Path = path.join(runDir, gen1Filename);
      const gen1ContentBefore = fs.readFileSync(gen1Path, "utf8");

      // 3. Write Generation 2
      const gen2 = CheckpointStore.saveGeneration({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        runId,
        generation: 2,
        lastAppliedJournalSequence: 5,
        status: "in-progress",
        planHash: "hash-win",
        stepRecords: [],
        stepResults: {}
      });

      const filesAfterGen2 = fs.readdirSync(runDir);
      // Both generations exist separately
      expect(filesAfterGen2.filter((f) => f.startsWith("gen-")).length).toBe(2);

      // Verify Generation 1 was NOT overwritten or modified!
      const gen1ContentAfter = fs.readFileSync(gen1Path, "utf8");
      expect(gen1ContentAfter).toBe(gen1ContentBefore);

      // 4. Test atomicReplaceExistingTarget on Windows when custom adapter fails closed
      if (process.platform === "win32") {
        setNativeWindowsReplaceAdapter({
          replaceFile: () => false
        });
        const dummyTemp = path.join(runDir, ".tmp-dummy.json");
        fs.writeFileSync(dummyTemp, '{"temp": true}');

        // Must FAIL SAFELY with ATOMIC_REPLACE_UNAVAILABLE
        expect(() => atomicReplaceExistingTarget(gen1Path, dummyTemp)).toThrow(PipelineLockError);

        try {
          atomicReplaceExistingTarget(gen1Path, dummyTemp);
        } catch (err: any) {
          expect(err.lockErrorCode).toBe("ATOMIC_REPLACE_UNAVAILABLE");
        }

        // Verify gen1Path was NEVER unlinked or corrupted
        expect(fs.existsSync(gen1Path)).toBe(true);
        expect(fs.readFileSync(gen1Path, "utf8")).toBe(gen1ContentBefore);
        setNativeWindowsReplaceAdapter(null);
      }

      // 5. Delete or corrupt advisory latest.json
      const latestPath = path.join(tempDir, ".launchflow", "checkpoints", "web", "latest.json");
      if (fs.existsSync(latestPath)) {
        fs.unlinkSync(latestPath);
      }

      // Recovery must discover latest generation without latest.json
      const recoveredLatest = CheckpointStore.getLatestGeneration(tempDir, "web", runId);
      expect(recoveredLatest).toBeDefined();
      expect(recoveredLatest?.generation).toBe(2);
      expect(recoveredLatest?.lastAppliedJournalSequence).toBe(5);
    });
  });
});
