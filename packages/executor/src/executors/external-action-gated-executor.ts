import { LaunchFlowError, type StepExecutionResult, type WorkflowStepDefinition } from "@launchflow/core";
import type { StepExecutionContext, StepExecutor } from "../executor-registry.js";

/**
 * Gating executor for external-actions (deployments, publishing, EAS, GitHub Releases).
 * In dry-run mode: logs planned simulation.
 * In real execution mode: strictly blocked in Phase 5.2 to preserve the safety boundary.
 */
export class ExternalActionGatedExecutor implements StepExecutor {
  public readonly executorType: WorkflowStepDefinition["executorType"];

  constructor(executorType: WorkflowStepDefinition["executorType"]) {
    this.executorType = executorType;
  }

  public canExecute(step: WorkflowStepDefinition): boolean {
    return (
      step.executorType === this.executorType ||
      step.permissionLevel === "external-actions"
    );
  }

  public async execute(
    step: WorkflowStepDefinition,
    context: StepExecutionContext
  ): Promise<StepExecutionResult> {
    const startTime = Date.now();

    if (context.dryRun) {
      context.logger.info(
        `[dry-run] External action simulation: ${step.name} (${step.stepId}) - provider: ${
          step.commandSpec?.executable ?? "external"
        }`
      );
      return {
        stepId: step.stepId,
        status: "dry-run",
        durationMs: Date.now() - startTime,
        attempts: 1,
        stdout: `[dry-run] Simulated external action "${step.stepId}". No external deployment or release was executed.`
      };
    }

    // Real execution is strictly blocked in Phase 5.2
    throw new LaunchFlowError(
      `Step "${step.stepId}" requires "external-actions" permission (${step.executorType}), which is strictly blocked in Phase 5.2. External deployments, EAS builds, and GitHub releases are scheduled for Phase 6.`,
      "EXTERNAL_ACTIONS_BLOCKED",
      "Run with --dry-run to preview or wait for Phase 6 external adapters."
    );
  }
}

