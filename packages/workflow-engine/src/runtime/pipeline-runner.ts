import crypto from "node:crypto";
import {
  CrashRecoveryError,
  type DeploymentApprovalToken,
  type PipelineId,
  type ProcessApprovalToken,
  type RecoveryAnalysisReport,
  type RecoveryStepDecision,
  type StepExecutionRecord,
  type StepExecutionResult,
  type WorkflowExecutionPlan,
  type WorkflowExecutionReport,
  type WorkflowExecutionStatus
} from "@launchflow/core";
import {
  createDefaultExecutorRegistry,
  executeWorkflowStep,
  type StepExecutionContext,
  type StepExecutorRegistry
} from "@launchflow/executor";
import { createLogger, type Logger } from "@launchflow/logger";
import { CheckpointStore } from "../checkpoints/checkpoint-store.js";
import { ExecutionJournal } from "../journal/execution-journal.js";
import {
  acquirePipelineLock,
  type PipelineLockHandle
} from "../locks/lock-manager.js";
import { analyzePipelineRecovery } from "../recovery/recovery-engine.js";

export interface PipelineExecutionContext {
  readonly canonicalProjectRoot: string;
  readonly workingDirectory: string;
  readonly dryRun: boolean;
  readonly registry?: StepExecutorRegistry | undefined;
  readonly logger?: Logger | undefined;
  readonly allowProcessExecution?: boolean | undefined;
  readonly processApprovalToken?: ProcessApprovalToken | null | undefined;
  readonly deploymentApprovalToken?: DeploymentApprovalToken | null | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly customSecrets?: readonly string[] | undefined;
  readonly environment?: Readonly<Record<string, string | undefined>> | undefined;
  readonly runId?: string | undefined;
  readonly resumeRunId?: string | undefined;
  readonly allowConditionalApproval?: boolean | undefined;
  readonly bypassLocks?: boolean | undefined;
  readonly artifacts?: Map<string, unknown> | undefined;
  readonly stateStoreOptions?: StepExecutionContext["stateStoreOptions"] | undefined;
}

/**
 * Executes a single validated WorkflowExecutionPlan deterministically.
 *
 * Traverses the DAG in topological order:
 * - Enforces atomic pipeline locking (fail-closed, heartbeats, stale takeover).
 * - Persists append-only durable journals with fsync and streaming secret redaction.
 * - Stores immutable checkpoint generations with explicit lastAppliedJournalSequence.
 * - Handles crash recovery: reuses verified successful steps and reruns idempotent steps.
 * - Skips steps whose upstream dependencies failed, timed out, were cancelled, or were skipped.
 * - Cancels unexecuted steps if AbortSignal is triggered or lock ownership is lost.
 */
export async function executePipelinePlan(
  plan: WorkflowExecutionPlan,
  context: PipelineExecutionContext
): Promise<WorkflowExecutionReport> {
  const startedAt = new Date().toISOString();
  const startTimeMs = Date.now();
  const logger = context.logger ?? createLogger({ silent: true });
  const registry = context.registry ?? createDefaultExecutorRegistry();

  logger.info(`Starting execution of pipeline '${plan.pipelineId}' (dry-run: ${context.dryRun})`);

  let targetRunId = context.runId;
  let recovery: RecoveryAnalysisReport | null = null;
  const recoveryDecisions = new Map<string, RecoveryStepDecision>();

  // Handle recovery/resume if requested and not in dry-run
  if (!context.dryRun && (context.resumeRunId || targetRunId)) {
    try {
      recovery = analyzePipelineRecovery({
        canonicalProjectRoot: context.canonicalProjectRoot,
        pipelineId: plan.pipelineId,
        plan,
        runId: context.resumeRunId ?? targetRunId,
        allowConditionalApproval: context.allowConditionalApproval
      });

      if (!recovery.canResume) {
        throw new CrashRecoveryError(
          recovery.blockingStepId
            ? "CANNOT_AUTO_RECOVER_NON_IDEMPOTENT_STEP"
            : "RUN_NOT_FOUND",
          `Pipeline '${plan.pipelineId}' run '${recovery.runId}' cannot be safely resumed: ${recovery.reason}`,
          {
            pipelineId: plan.pipelineId,
            runId: recovery.runId,
            blockingStepId: recovery.blockingStepId
          }
        );
      }

      targetRunId = recovery.runId;
      for (const d of recovery.decisions) {
        recoveryDecisions.set(d.stepId, d);
      }
      logger.info(`Resuming pipeline '${plan.pipelineId}' run '${targetRunId}' from durable checkpoint.`);
    } catch (err: unknown) {
      if (context.resumeRunId) {
        throw err;
      }
      // If it was just an auto-passed runId without previous records, proceed as fresh run
    }
  }

  if (!targetRunId) {
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    targetRunId = `run-${timestamp}-${plan.pipelineId}-${crypto.randomUUID().slice(0, 8)}`;
  }

  let lockHandle: PipelineLockHandle | null = null;
  let journal: ExecutionJournal | null = null;
  let generation = 0;

  // Initialize locking and durability if not dry-run and not bypassed
  if (!context.dryRun && !context.bypassLocks) {
    lockHandle = await acquirePipelineLock({
      canonicalProjectRoot: context.canonicalProjectRoot,
      pipelineId: plan.pipelineId,
      runId: targetRunId,
      onOwnershipLost: (reason) => {
        logger.error(`Pipeline lock lost for '${plan.pipelineId}': ${reason}`);
      }
    });

    journal = new ExecutionJournal({
      canonicalProjectRoot: context.canonicalProjectRoot,
      pipelineId: plan.pipelineId,
      runId: targetRunId,
      customSecrets: context.customSecrets,
      startingSequence: recovery ? recovery.highestJournalSequence + 1 : 1
    });

    if (!recovery) {
      journal.recordRunStarted({
        runId: targetRunId,
        pipelineId: plan.pipelineId,
        planHash: plan.planHash,
        startedAt,
        dryRun: false
      });

      CheckpointStore.appendRunIndex(context.canonicalProjectRoot, {
        runId: targetRunId,
        pipelineId: plan.pipelineId,
        startedAt,
        status: "in-progress",
        planHash: plan.planHash,
        totalSteps: plan.orderedSteps.length,
        succeededSteps: 0,
        failedSteps: 0
      });

      CheckpointStore.saveGeneration({
        canonicalProjectRoot: context.canonicalProjectRoot,
        pipelineId: plan.pipelineId,
        runId: targetRunId,
        generation: 0,
        lastAppliedJournalSequence: journal.currentSequence,
        status: "in-progress",
        planHash: plan.planHash,
        stepRecords: [],
        stepResults: {}
      });
    } else {
      generation = recovery.reconciledStepRecords.length;
    }
  }

  const stepMap = new Map(plan.orderedSteps.map((s) => [s.stepId, s]));
  const stepResults = new Map<string, StepExecutionResult>();
  const stepRecords: StepExecutionRecord[] = [];

  // Seed verified successful step results from recovery if available
  if (recovery) {
    for (const d of recovery.decisions) {
      if (d.decision === "reuse_verified_success" && d.cachedResult) {
        stepResults.set(d.stepId, d.cachedResult);
      }
    }
    for (const rec of recovery.reconciledStepRecords) {
      if (rec.status === "success") {
        stepRecords.push(rec);
      }
    }
  }

  try {
    for (const stepId of plan.dag.topologicalOrder) {
      const step = stepMap.get(stepId);
      if (!step) {
        throw new Error(`Step definition for '${stepId}' not found in plan '${plan.pipelineId}'.`);
      }

      // Pre-step ownership check
      lockHandle?.assertLockHeld();

      let result: StepExecutionResult;

      // Check if step was already verified successful in previous run
      const recoveryDecision = recoveryDecisions.get(stepId);
      if (recoveryDecision?.decision === "reuse_verified_success" && recoveryDecision.cachedResult) {
        logger.info(`Reusing verified successful result for step '${step.stepId}'`);
        result = recoveryDecision.cachedResult;
      } else if (context.signal?.aborted || lockHandle?.abortController.signal.aborted) {
        result = {
          stepId: step.stepId,
          status: "cancelled",
          durationMs: 0,
          attempts: 0,
          error: lockHandle?.abortController.signal.aborted
            ? `Execution cancelled: lock ownership lost.`
            : `Execution was cancelled by signal.`
        };
        logger.warn(`Step '${step.stepId}' cancelled: abort triggered.`);
      } else {
        // Check upstream dependencies
        const failedDep = step.dependencies.find((depId) => {
          const depResult = stepResults.get(depId);
          if (!depResult) {
            return true;
          }
          if (context.dryRun) {
            return depResult.status !== "success" && depResult.status !== "dry-run";
          }
          return depResult.status !== "success";
        });

        if (failedDep) {
          const depResult = stepResults.get(failedDep);
          result = {
            stepId: step.stepId,
            status: "skipped",
            durationMs: 0,
            attempts: 0,
            error: `Dependency '${failedDep}' did not succeed (status: ${depResult?.status ?? "unknown"}).`
          };
          logger.warn(
            `Step '${step.stepId}' skipped: upstream dependency '${failedDep}' did not succeed.`
          );
        } else {
          // Record step start in durable journal before execution
          if (journal) {
            journal.recordStepStarted({
              stepId: step.stepId,
              stage: step.stage,
              permissionLevel: step.permissionLevel,
              idempotency: step.idempotency
            });
          }

          // Execute step
          result = await executeWorkflowStep(
            step,
            {
              canonicalProjectRoot: context.canonicalProjectRoot,
              workingDirectory: context.workingDirectory,
              dryRun: context.dryRun,
              logger,
              ...(context.allowProcessExecution !== undefined
                ? { allowProcessExecution: context.allowProcessExecution }
                : {}),
              ...(context.processApprovalToken !== undefined
                ? { processApprovalToken: context.processApprovalToken }
                : {}),
              ...(context.deploymentApprovalToken !== undefined
                ? { deploymentApprovalToken: context.deploymentApprovalToken }
                : {}),
              ...(context.signal !== undefined ? { signal: context.signal } : {}),
              ...(context.customSecrets !== undefined
                ? { customSecrets: context.customSecrets }
                : {}),
              ...(context.environment !== undefined
                ? { environment: context.environment }
                : {}),
              ...(context.artifacts !== undefined ? { artifacts: context.artifacts } : {}),
              ...(context.stateStoreOptions !== undefined
                ? { stateStoreOptions: context.stateStoreOptions }
                : {})
            },
            { registry }
          );

          // Record step completion in durable journal
          if (journal) {
            journal.recordStepCompleted({
              stepId: step.stepId,
              status: result.status,
              durationMs: result.durationMs,
              attempts: result.attempts,
              exitCode: result.exitCode ?? null,
              ...(result.stdout !== undefined ? { stdoutSummary: result.stdout.slice(0, 500) } : {}),
              ...(result.stderr !== undefined ? { stderrSummary: result.stderr.slice(0, 500) } : {}),
              ...(result.error !== undefined ? { error: result.error } : {})
            });
          }
        }
      }

      stepResults.set(stepId, result);

      // Only add to stepRecords if not already present from recovery
      const existingRecIdx = stepRecords.findIndex((r) => r.stepId === step.stepId);
      const record: StepExecutionRecord = {
        stepId: step.stepId,
        name: step.name,
        stage: step.stage,
        status: result.status,
        permissionLevel: step.permissionLevel,
        idempotency: step.idempotency,
        attempts: result.attempts,
        durationMs: result.durationMs,
        exitCode: result.exitCode ?? null,
        ...(result.stdout !== undefined ? { stdoutSummary: result.stdout.slice(0, 500) } : {}),
        ...(result.stderr !== undefined ? { stderrSummary: result.stderr.slice(0, 500) } : {}),
        ...(result.error !== undefined ? { error: result.error } : {})
      };

      if (existingRecIdx >= 0) {
        stepRecords[existingRecIdx] = record;
      } else {
        stepRecords.push(record);
      }

      // Persist checkpoint generation after step execution if journal is active
      if (journal && !context.dryRun) {
        generation += 1;
        const currentGen = CheckpointStore.saveGeneration({
          canonicalProjectRoot: context.canonicalProjectRoot,
          pipelineId: plan.pipelineId,
          runId: targetRunId,
          generation,
          lastAppliedJournalSequence: journal.currentSequence,
          status: "in-progress",
          planHash: plan.planHash,
          stepRecords,
          stepResults: Object.fromEntries(stepResults.entries())
        });
        journal.recordCheckpointSaved({
          generation,
          checkpointHash: currentGen.integrityHash
        });
      }
    }

    const completedAt = new Date().toISOString();
    const durationMs = Date.now() - startTimeMs;

    const summaryCounts = {
      total: stepRecords.length,
      succeeded: stepRecords.filter((r) => r.status === "success").length,
      failed: stepRecords.filter((r) => r.status === "failure").length,
      skipped: stepRecords.filter((r) => r.status === "skipped").length,
      timedOut: stepRecords.filter((r) => r.status === "timeout").length,
      cancelled: stepRecords.filter((r) => r.status === "cancelled").length,
      dryRun: stepRecords.filter((r) => r.status === "dry-run").length
    };

    let status: WorkflowExecutionStatus;
    if (summaryCounts.cancelled > 0) {
      status = "cancelled";
    } else if (summaryCounts.failed > 0 || summaryCounts.timedOut > 0) {
      status = "failure";
    } else if (context.dryRun) {
      status = "dry-run";
    } else {
      status = "success";
    }

    // Record run completion in journal and persist final sealed checkpoint
    if (journal && !context.dryRun) {
      journal.recordRunCompleted({
        status,
        durationMs,
        summaryCounts
      });

      generation += 1;
      const finalGen = CheckpointStore.saveGeneration({
        canonicalProjectRoot: context.canonicalProjectRoot,
        pipelineId: plan.pipelineId,
        runId: targetRunId,
        generation,
        lastAppliedJournalSequence: journal.currentSequence,
        status,
        planHash: plan.planHash,
        stepRecords,
        stepResults: Object.fromEntries(stepResults.entries())
      });
      journal.recordCheckpointSaved({
        generation,
        checkpointHash: finalGen.integrityHash
      });

      CheckpointStore.appendRunIndex(context.canonicalProjectRoot, {
        runId: targetRunId,
        pipelineId: plan.pipelineId,
        startedAt,
        completedAt,
        status,
        planHash: plan.planHash,
        totalSteps: summaryCounts.total,
        succeededSteps: summaryCounts.succeeded,
        failedSteps: summaryCounts.failed
      });
    }

    logger.info(
      `Pipeline '${plan.pipelineId}' finished with status: ${status} in ${durationMs}ms (${summaryCounts.succeeded} succeeded, ${summaryCounts.failed} failed, ${summaryCounts.skipped} skipped)`
    );

    return {
      schemaVersion: "1.0",
      pipelineId: plan.pipelineId,
      planHash: plan.planHash,
      status,
      dryRun: context.dryRun,
      startedAt,
      completedAt,
      durationMs,
      stepRecords,
      summaryCounts
    };
  } finally {
    journal?.close();
    lockHandle?.release();
  }
}
