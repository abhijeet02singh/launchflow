import fs from "node:fs";
import path from "node:path";
import {
  LaunchFlowError,
  type StepExecutionResult,
  type WorkflowStepDefinition
} from "@launchflow/core";
import { buildProcessEnvironment } from "../environment-manager.js";
import { resolveExecutablePath } from "../executable-resolver.js";
import type { StepExecutionContext, StepExecutor } from "../executor-registry.js";
import { runProcess } from "../process-runner.js";

/**
 * Inspects package.json to retrieve the exact script definition for pre-execution trust review.
 */
export function inspectPackageScript(
  projectRoot: string,
  workingDirectory: string,
  args: readonly string[]
): { readonly scriptName: string | null; readonly scriptContent: string | null } {
  // Find script name from args (e.g. ["run", "lint"] -> "lint" or ["test"] -> "test")
  let scriptName: string | null = null;
  if (args[0] === "run" && args[1]) {
    scriptName = args[1];
  } else if (args[0] === "test") {
    scriptName = "test";
  }

  if (!scriptName) {
    return { scriptName: null, scriptContent: null };
  }

  const pkgCandidates = [
    path.join(workingDirectory, "package.json"),
    path.join(projectRoot, "package.json")
  ];

  for (const pkgPath of pkgCandidates) {
    try {
      if (fs.existsSync(pkgPath)) {
        const raw = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
          scripts?: Record<string, string>;
        };
        if (raw.scripts && typeof raw.scripts[scriptName] === "string") {
          return { scriptName, scriptContent: raw.scripts[scriptName]! };
        }
      }
    } catch {
      // Continue search
    }
  }

  return { scriptName, scriptContent: null };
}

/**
 * Executes approved package scripts (e.g. pnpm run lint, npm test) via process-runner.
 * Strictly enforces shell: false. Documents package scripts as trusted project code.
 */
export class PackageScriptStepExecutor implements StepExecutor {
  public readonly executorType = "package-script" as const;

  public canExecute(step: WorkflowStepDefinition): boolean {
    return step.executorType === "package-script";
  }

  public async execute(
    step: WorkflowStepDefinition,
    context: StepExecutionContext
  ): Promise<StepExecutionResult> {
    const startTime = Date.now();
    const command = step.commandSpec;
    if (!command) {
      throw new LaunchFlowError(
        `Step "${step.stepId}" of type "package-script" is missing commandSpec.`,
        "INVALID_STEP_CONFIGURATION"
      );
    }

    const { scriptName, scriptContent } = inspectPackageScript(
      context.canonicalProjectRoot,
      context.workingDirectory,
      command.args
    );

    // Document trust boundary and lifecycle-hook notice
    context.logger.info(
      `Package script "${command.executable} ${command.args.join(" ")}" [Target: ${
        scriptContent ? `"${scriptContent}"` : scriptName ?? "direct"
      }] runs on host with project authority.`
    );

    if (context.dryRun) {
      context.logger.info(
        `[dry-run] Simulating package script: ${command.executable} ${command.args.join(" ")} in "${context.workingDirectory}"`
      );
      return {
        stepId: step.stepId,
        status: "dry-run",
        durationMs: Date.now() - startTime,
        attempts: 1,
        stdout: `[dry-run] ${command.executable} ${command.args.join(" ")}`
      };
    }

    // 1. Resolve executable securely from whitelist
    const resolvedExe = resolveExecutablePath(command.executable, {
      canonicalProjectRoot: context.canonicalProjectRoot
    });

    // 2. Build sanitized environment
    const { env, collectedSecrets } = buildProcessEnvironment({
      requiredEnvVarNames: step.requiredEnvVarNames,
      ...(context.environment !== undefined ? { contextEnvironment: context.environment } : {}),
      stepId: step.stepId
    });

    const allSecrets = [
      ...(context.customSecrets ?? []),
      ...collectedSecrets
    ];

    // 3. Execute process with shell: false
    const result = await runProcess({
      executable: resolvedExe,
      args: command.args,
      workingDirectory: context.workingDirectory,
      env,
      customSecrets: allSecrets,
      timeoutMs: step.timeoutMs,
      ...(context.signal !== undefined ? { signal: context.signal } : {}),
      onStdoutChunk: (text) => context.logger.info(text),
      onStderrChunk: (text) => context.logger.warn(text)
    });

    if (result.cancelled) {
      return {
        stepId: step.stepId,
        status: "cancelled",
        durationMs: result.durationMs,
        attempts: 1,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        error: "Step execution was cancelled."
      };
    }

    if (result.timedOut) {
      return {
        stepId: step.stepId,
        status: "timeout",
        durationMs: result.durationMs,
        attempts: 1,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        error: `Step execution timed out after ${step.timeoutMs}ms.`
      };
    }

    if (result.exitCode !== 0) {
      return {
        stepId: step.stepId,
        status: "failure",
        durationMs: result.durationMs,
        attempts: 1,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        error: `Process exited with non-zero exit code ${result.exitCode}.`
      };
    }

    // 4. Verify required outputs post-execution
    for (const output of step.outputs) {
      if (output.required && (output.kind === "file" || output.kind === "directory")) {
        const outPath = path.resolve(context.canonicalProjectRoot, output.valueOrPath);
        if (!fs.existsSync(outPath)) {
          return {
            stepId: step.stepId,
            status: "failure",
            durationMs: result.durationMs,
            attempts: 1,
            exitCode: result.exitCode,
            stdout: result.stdout,
            stderr: result.stderr,
            error: `Declared required output ${output.kind} was not produced at "${outPath}".`
          };
        }
      }
    }

    return {
      stepId: step.stepId,
      status: "success",
      durationMs: result.durationMs,
      attempts: 1,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr
    };
  }
}
