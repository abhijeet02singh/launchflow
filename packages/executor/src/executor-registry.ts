import type {
  DeploymentApprovalToken,
  ExecutorType,
  ProcessApprovalToken,
  StepExecutionResult,
  WorkflowStepDefinition
} from "@launchflow/core";
import type { Logger } from "@launchflow/logger";
import type { DeploymentStoreOptions } from "@launchflow/providers";

export interface StepExecutionContext {
  readonly canonicalProjectRoot: string;
  readonly workingDirectory: string;
  readonly dryRun: boolean;
  readonly signal?: AbortSignal;
  readonly logger: Logger;
  readonly customSecrets?: readonly string[];
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly processApprovalToken?: ProcessApprovalToken | null;
  readonly deploymentApprovalToken?: DeploymentApprovalToken | null;
  readonly allowProcessExecution?: boolean;
  readonly artifacts?: Map<string, unknown>;
  readonly intentId?: string;
  readonly requestFingerprint?: string;
  readonly stateStoreOptions?: DeploymentStoreOptions;
}

export interface StepExecutor {
  readonly executorType: ExecutorType;
  canExecute(step: WorkflowStepDefinition): boolean;
  execute(
    step: WorkflowStepDefinition,
    context: StepExecutionContext
  ): Promise<StepExecutionResult>;
}

export class StepExecutorRegistry {
  private readonly executors = new Map<ExecutorType, StepExecutor>();

  public register(executor: StepExecutor): void {
    this.executors.set(executor.executorType, executor);
  }

  public get(executorType: ExecutorType): StepExecutor | undefined {
    return this.executors.get(executorType);
  }

  public resolve(step: WorkflowStepDefinition): StepExecutor {
    // If step is external-actions, external gated executor takes priority in Phase 5.2
    if (step.permissionLevel === "external-actions") {
      const gated = this.executors.get(step.executorType);
      if (gated && gated.canExecute(step)) {
        return gated;
      }
    }
    const executor = this.executors.get(step.executorType);
    if (!executor || !executor.canExecute(step)) {
      throw new Error(`No executor registered for executorType "${step.executorType}".`);
    }
    return executor;
  }
}

import { InternalCheckStepExecutor } from "./executors/internal-check-executor.js";
import { PackageScriptStepExecutor } from "./executors/package-script-executor.js";
import { LocalFileMutationStepExecutor } from "./executors/local-file-mutation-executor.js";
import { ExternalActionGatedExecutor } from "./executors/external-action-gated-executor.js";
import { ProviderStepExecutor } from "./executors/provider-step-executor.js";

export function createDefaultExecutorRegistry(): StepExecutorRegistry {
  const registry = new StepExecutorRegistry();
  registry.register(new InternalCheckStepExecutor());
  registry.register(new PackageScriptStepExecutor());
  registry.register(new LocalFileMutationStepExecutor());
  registry.register(new ProviderStepExecutor());
  registry.register(new ExternalActionGatedExecutor("github-release"));
  registry.register(new ExternalActionGatedExecutor("git-operation"));
  return registry;
}
