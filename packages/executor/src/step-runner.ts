import {
  LaunchFlowError,
  type ProcessCommandFingerprint,
  type StepExecutionResult,
  type WorkflowStepDefinition
} from "@launchflow/core";
import { resolveExecutablePath } from "./executable-resolver.js";
import { inspectPackageScript } from "./executors/package-script-executor.js";
import {
  createDefaultExecutorRegistry,
  type StepExecutionContext,
  type StepExecutorRegistry
} from "./executor-registry.js";
import { assertProcessExecutionApproved } from "./process-approval.js";
import { calculateBackoffDelayMs, cancellableSleep } from "./retry-controller.js";

export interface StepRunnerOptions {
  readonly registry?: StepExecutorRegistry;
}

/**
 * Coordinates single-step execution:
 * - Checks process execution approval boundary before spawning
 * - Enforces mandatory maxAttempts = 1 for non-idempotent steps
 * - Manages retry policy with backoff
 * - Emits structured execution result
 */
export async function executeWorkflowStep(
  step: WorkflowStepDefinition,
  context: StepExecutionContext,
  options: StepRunnerOptions = {}
): Promise<StepExecutionResult> {
  const registry = options.registry ?? createDefaultExecutorRegistry();
  const executor = registry.resolve(step);

  // Pre-execution process approval gate for process-spawning steps
  if (step.executorType === "package-script" && step.commandSpec) {
    let resolvedExecutable = step.commandSpec.executable;
    try {
      resolvedExecutable = resolveExecutablePath(step.commandSpec.executable, {
        canonicalProjectRoot: context.canonicalProjectRoot
      });
    } catch {
      // In dry-run or if missing, use raw executable name
    }

    const { scriptContent } = inspectPackageScript(
      context.canonicalProjectRoot,
      context.workingDirectory,
      step.commandSpec.args
    );

    const fingerprint: ProcessCommandFingerprint = {
      stepId: step.stepId,
      pipelineId: step.pipelineId,
      resolvedExecutable,
      args: step.commandSpec.args,
      canonicalWorkingDirectory: context.workingDirectory,
      requiredEnvVarNames: step.requiredEnvVarNames,
      inspectedScriptDefinition: scriptContent
    };

    assertProcessExecutionApproved(step, fingerprint, {
      dryRun: context.dryRun,
      ...(context.allowProcessExecution !== undefined
        ? { allowProcessExecution: context.allowProcessExecution }
        : {}),
      ...(context.processApprovalToken !== undefined
        ? { processApprovalToken: context.processApprovalToken }
        : {}),
      canonicalProjectRoot: context.canonicalProjectRoot
    });
  }

  // Mandatory rule: non-idempotent steps must always have maxAttempts = 1
  const maxAttempts =
    step.idempotency === "non-idempotent" ? 1 : Math.max(1, step.retryPolicy.maxAttempts);

  let attempt = 1;
  let totalDurationMs = 0;
  let lastResult: StepExecutionResult;

  while (true) {
    if (context.signal?.aborted) {
      return {
        stepId: step.stepId,
        status: "cancelled",
        durationMs: totalDurationMs,
        attempts: attempt,
        error: "Step execution was cancelled before start."
      };
    }

    context.logger.info(
      `Running step "${step.stepId}" (attempt ${attempt}/${maxAttempts})...`
    );

    try {
      lastResult = await executor.execute(step, context);
    } catch (err: unknown) {
      const errorMsg =
        err instanceof LaunchFlowError
          ? `[${err.code}] ${err.message}`
          : err instanceof Error
            ? err.message
            : String(err);
      lastResult = {
        stepId: step.stepId,
        status: "failure",
        durationMs: 0,
        attempts: attempt,
        error: errorMsg
      };
    }
    totalDurationMs += lastResult.durationMs;

    // Success or cancelled or dry-run -> terminate immediately
    if (
      lastResult.status === "success" ||
      lastResult.status === "cancelled" ||
      lastResult.status === "dry-run"
    ) {
      return {
        ...lastResult,
        durationMs: totalDurationMs,
        attempts: attempt
      };
    }

    // Check if more attempts remain
    if (attempt >= maxAttempts) {
      return {
        ...lastResult,
        durationMs: totalDurationMs,
        attempts: attempt
      };
    }

    // Wait backoff delay before retry
    const delayMs = calculateBackoffDelayMs(step.retryPolicy, attempt);
    context.logger.warn(
      `Step "${step.stepId}" failed (attempt ${attempt}). Retrying in ${delayMs}ms...`
    );

    const continued = await cancellableSleep(delayMs, context.signal);
    if (!continued) {
      return {
        ...lastResult,
        status: "cancelled",
        durationMs: totalDurationMs,
        attempts: attempt,
        error: "Step execution was cancelled during retry backoff."
      };
    }

    attempt++;
  }
}
