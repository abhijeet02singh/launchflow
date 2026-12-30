import fs from "node:fs";
import path from "node:path";
import { LaunchFlowError, type StepExecutionResult, type WorkflowStepDefinition } from "@launchflow/core";
import type { StepExecutionContext, StepExecutor } from "../executor-registry.js";

/**
 * Executes read-only workspace, configuration, and artifact checks in-process.
 * Zero child processes are spawned.
 */
export class InternalCheckStepExecutor implements StepExecutor {
  public readonly executorType = "internal-check" as const;

  public canExecute(step: WorkflowStepDefinition): boolean {
    return step.executorType === "internal-check";
  }

  public async execute(
    step: WorkflowStepDefinition,
    context: StepExecutionContext
  ): Promise<StepExecutionResult> {
    const startTime = Date.now();

    if (context.dryRun) {
      context.logger.info(`[dry-run] Internal check: ${step.name} (${step.stepId})`);
      return {
        stepId: step.stepId,
        status: "dry-run",
        durationMs: Date.now() - startTime,
        attempts: 1,
        stdout: `[dry-run] Simulated in-process check for "${step.stepId}".`
      };
    }

    try {
      // 1. Verify working directory exists
      if (!fs.existsSync(context.workingDirectory)) {
        throw new LaunchFlowError(
          `Working directory does not exist: "${context.workingDirectory}"`,
          "WORKING_DIRECTORY_NOT_FOUND"
        );
      }

      // 2. Validate declared required inputs
      for (const input of step.inputs) {
        if (!input.required) continue;

        if (input.kind === "file" || input.kind === "directory") {
          const targetPath = path.resolve(context.canonicalProjectRoot, input.valueOrPath);
          if (!fs.existsSync(targetPath)) {
            throw new LaunchFlowError(
              `Required ${input.kind} "${input.name}" was not found at "${targetPath}".`,
              "REQUIRED_INPUT_NOT_FOUND"
            );
          }
          const stat = fs.statSync(targetPath);
          if (input.kind === "file" && !stat.isFile()) {
            throw new LaunchFlowError(
              `Target "${input.name}" at "${targetPath}" is not a file.`,
              "INVALID_INPUT_TYPE"
            );
          }
          if (input.kind === "directory" && !stat.isDirectory()) {
            throw new LaunchFlowError(
              `Target "${input.name}" at "${targetPath}" is not a directory.`,
              "INVALID_INPUT_TYPE"
            );
          }
        }
      }

      return {
        stepId: step.stepId,
        status: "success",
        durationMs: Date.now() - startTime,
        attempts: 1,
        stdout: `Internal check passed: ${step.name}`
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        stepId: step.stepId,
        status: "failure",
        durationMs: Date.now() - startTime,
        attempts: 1,
        error: message,
        stderr: message
      };
    }
  }
}

