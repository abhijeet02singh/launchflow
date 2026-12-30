import {
  CrashRecoveryError,
  type CheckpointGeneration,
  type JournalEvent,
  type PipelineId,
  type RecoveryAnalysisReport,
  type RecoveryStepDecision,
  type StepCompletedJournalEvent,
  type StepExecutionRecord,
  type StepExecutionResult,
  type StepStartedJournalEvent,
  type WorkflowExecutionPlan
} from "@launchflow/core";
import { CheckpointStore } from "../checkpoints/checkpoint-store.js";
import {
  readExecutionJournal,
  resolveJournalPath
} from "../journal/execution-journal.js";

export interface AnalyzeRecoveryOptions {
  readonly canonicalProjectRoot: string;
  readonly pipelineId: PipelineId;
  readonly plan: WorkflowExecutionPlan;
  readonly runId?: string | undefined;
  readonly allowConditionalApproval?: boolean | undefined;
}

export interface ReconciledRunState {
  readonly runId: string;
  readonly pipelineId: PipelineId;
  readonly planHash: string;
  readonly lastAppliedJournalSequence: number;
  readonly highestJournalSequence: number;
  readonly stepRecords: Map<string, StepExecutionRecord>;
  readonly stepResults: Map<string, StepExecutionResult>;
  readonly inFlightStepIds: Set<string>;
  readonly isCompleted: boolean;
}

/**
 * Reconciles the durable journal and checkpoint store into a consistent in-memory state.
 */
export function reconcileRunState(
  canonicalProjectRoot: string,
  pipelineId: PipelineId,
  runId: string
): ReconciledRunState {
  const journalPath = resolveJournalPath(canonicalProjectRoot, pipelineId, runId);
  const journalReport = readExecutionJournal(journalPath);

  if (journalReport.totalRecords === 0) {
    throw new CrashRecoveryError(
      "RUN_NOT_FOUND",
      `No journal records found for pipeline '${pipelineId}' run '${runId}'.`,
      { pipelineId, runId }
    );
  }

  // Load latest generation
  const latestGen = CheckpointStore.getLatestGeneration(canonicalProjectRoot, pipelineId, runId);

  const stepRecords = new Map<string, StepExecutionRecord>();
  const stepResults = new Map<string, StepExecutionResult>();
  const inFlightStepIds = new Set<string>();

  let planHash = "";
  let isCompleted = false;
  let lastAppliedSeq = 0;

  if (latestGen) {
    planHash = latestGen.planHash;
    lastAppliedSeq = latestGen.lastAppliedJournalSequence;
    for (const rec of latestGen.stepRecords) {
      stepRecords.set(rec.stepId, rec);
    }
    for (const [sId, res] of Object.entries(latestGen.stepResults)) {
      stepResults.set(sId, res);
    }
  }

  // Replay journal events starting from after lastAppliedSeq
  for (const event of journalReport.validEvents) {
    if (event.type === "run_started") {
      planHash = event.planHash;
    }

    if (event.seq <= lastAppliedSeq) {
      continue;
    }

    if (event.type === "step_started") {
      inFlightStepIds.add(event.stepId);
    } else if (event.type === "step_completed") {
      inFlightStepIds.delete(event.stepId);
      const res: StepExecutionResult = {
        stepId: event.stepId,
        status: event.status,
        durationMs: event.durationMs,
        attempts: event.attempts,
        exitCode: event.exitCode,
        ...(event.stdoutSummary !== undefined ? { stdout: event.stdoutSummary } : {}),
        ...(event.stderrSummary !== undefined ? { stderr: event.stderrSummary } : {}),
        ...(event.error !== undefined ? { error: event.error } : {})
      };
      stepResults.set(event.stepId, res);
    } else if (event.type === "run_completed") {
      isCompleted = true;
    }
  }

  return {
    runId,
    pipelineId,
    planHash,
    lastAppliedJournalSequence: lastAppliedSeq,
    highestJournalSequence: journalReport.highestSequence,
    stepRecords,
    stepResults,
    inFlightStepIds,
    isCompleted
  };
}

/**
 * Analyzes an interrupted pipeline run and produces step-level recovery decisions.
 */
export function analyzePipelineRecovery(
  options: AnalyzeRecoveryOptions
): RecoveryAnalysisReport {
  const {
    canonicalProjectRoot,
    pipelineId,
    plan,
    allowConditionalApproval = false
  } = options;

  let targetRunId = options.runId;
  if (!targetRunId) {
    // Discover latest run from run index
    const runs = CheckpointStore.listIndexedRuns(canonicalProjectRoot, pipelineId);
    if (runs.length === 0) {
      throw new CrashRecoveryError(
        "RUN_NOT_FOUND",
        `No prior runs found in run-index for pipeline '${pipelineId}'.`,
        { pipelineId }
      );
    }
    // Most recent run
    targetRunId = runs[runs.length - 1]!.runId;
  }

  const state = reconcileRunState(canonicalProjectRoot, pipelineId, targetRunId);

  // Validate plan hash
  if (state.planHash && state.planHash !== plan.planHash) {
    throw new CrashRecoveryError(
      "PLAN_HASH_MISMATCH",
      `Cannot resume run '${targetRunId}': recorded plan hash '${state.planHash}' does not match current plan hash '${plan.planHash}'. Project configuration or steps changed since the run was created.`,
      { pipelineId, runId: targetRunId, recordedPlanHash: state.planHash, currentPlanHash: plan.planHash }
    );
  }

  if (state.isCompleted) {
    throw new CrashRecoveryError(
      "RUN_ALREADY_COMPLETED",
      `Run '${targetRunId}' for pipeline '${pipelineId}' already completed and cannot be resumed.`,
      { pipelineId, runId: targetRunId }
    );
  }

  const stepMap = new Map(plan.orderedSteps.map((s) => [s.stepId, s]));
  const decisions: RecoveryStepDecision[] = [];
  let canResume = true;
  let blockingStepId: string | undefined;
  let failureReason = "";

  for (const stepId of plan.dag.topologicalOrder) {
    const step = stepMap.get(stepId);
    if (!step) {
      continue;
    }

    const previousResult = state.stepResults.get(stepId);
    const wasInFlight = state.inFlightStepIds.has(stepId);

    if (previousResult && previousResult.status === "success") {
      decisions.push({
        stepId,
        decision: "reuse_verified_success",
        reason: "Step verified successful in previous run; reusing cached result.",
        cachedResult: previousResult
      });
      continue;
    }

    // Step was either in-flight when crashed, failed, or timed out
    const isInterruptedOrFailed =
      wasInFlight ||
      (previousResult &&
        (previousResult.status === "failure" ||
          previousResult.status === "timeout" ||
          previousResult.status === "cancelled"));

    if (isInterruptedOrFailed) {
      if (step.idempotency === "idempotent") {
        decisions.push({
          stepId,
          decision: "rerun_idempotent",
          reason: `Step '${stepId}' was interrupted or failed but is classified idempotent. Safe to rerun automatically.`
        });
      } else if (step.idempotency === "conditionally-idempotent") {
        if (allowConditionalApproval) {
          decisions.push({
            stepId,
            decision: "rerun_idempotent",
            reason: `Step '${stepId}' is conditionally idempotent and explicit operator approval was provided.`
          });
        } else {
          canResume = false;
          blockingStepId = stepId;
          failureReason = `Step '${stepId}' is conditionally idempotent and requires explicit operator confirmation before rerun.`;
          decisions.push({
            stepId,
            decision: "require_approval_conditional",
            reason: failureReason
          });
        }
      } else {
        // non-idempotent
        canResume = false;
        blockingStepId = stepId;
        failureReason = `Step '${stepId}' was interrupted and is classified non-idempotent. Automatic recovery is forbidden to prevent duplicate external side-effects.`;
        decisions.push({
          stepId,
          decision: "abort_non_idempotent",
          reason: failureReason
        });
      }
      continue;
    }

    // Step was never attempted
    decisions.push({
      stepId,
      decision: "execute_unattempted",
      reason: "Step was not attempted in previous run; will execute normally."
    });
  }

  const reconciledStepRecords = Array.from(state.stepRecords.values());

  return {
    pipelineId,
    runId: targetRunId,
    canResume,
    reason: canResume ? "Interrupted run is safely recoverable." : failureReason,
    lastAppliedJournalSequence: state.lastAppliedJournalSequence,
    highestJournalSequence: state.highestJournalSequence,
    reconciledStepRecords,
    decisions,
    ...(blockingStepId ? { blockingStepId } : {})
  };
}
