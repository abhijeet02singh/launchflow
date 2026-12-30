import { collectEnvironmentSecretValues, findSecretValuePath } from "@launchflow/config";
import {
  isRunTarget,
  type LaunchFlowYamlConfig,
  type PackageManagerName,
  type PipelineId,
  type PipelineTriggerSpec,
  type SetupPlan,
  type WorkflowExecutionPlan,
  type WorkflowStepDefinition,
  type WorkspaceExecutionPlanBundle
} from "@launchflow/core";
import { compareCodePoints, maxPermissionLevel } from "@launchflow/executor";
import {
  androidStepInputFromSetupPlan,
  buildAndroidWorkflowSteps,
  buildWebWorkflowSteps,
  webStepInputFromSetupPlan,
  type AndroidPipelineStepInput,
  type WebPipelineStepInput
} from "@launchflow/lifecycle";
import { buildWorkflowDag } from "./dag-builder.js";
import {
  invalidExecutionPlanError,
  invalidPipelineTargetError,
  secretValueInPlanError
} from "./errors.js";
import { computeBundleHash, computeWorkflowPlanHash } from "./plan-hasher.js";

const SAFE_BRANCH_REGEX = /^[A-Za-z0-9._/-]+$/;

export interface PlanContext {
  readonly projectName: string;
  readonly canonicalProjectRoot: string;
  /** Additional literal secret values that must never appear in a plan. */
  readonly customSecrets?: readonly string[];
  /**
   * Optional runtime environment. Values of the plan's `requiredEnvVarNames` are treated as
   * secrets for detection only; they are never copied into the plan or hash.
   */
  readonly environment?: Readonly<Record<string, string | undefined>>;
}

export interface PipelinePlanRequest {
  readonly pipelineId: PipelineId;
  readonly provider: string;
  readonly targetDirectory: string;
  readonly trigger: PipelineTriggerSpec;
  readonly steps: readonly unknown[];
}

function normalizeTargetDirectory(raw: string): string {
  const normalized = raw.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized === "" ? "." : normalized;
}

function normalizeTrigger(pipelineId: PipelineId, trigger: PipelineTriggerSpec): PipelineTriggerSpec {
  if (trigger.pipelineId !== pipelineId) {
    throw invalidExecutionPlanError(
      `trigger belongs to pipeline "${trigger.pipelineId}" but the plan is for "${pipelineId}".`,
      { pipelineId, field: "trigger.pipelineId" }
    );
  }
  if (trigger.pipelineId === "web") {
    if (trigger.triggerType !== "branch-push-or-manual") {
      throw invalidExecutionPlanError('Web pipelines must use the "branch-push-or-manual" trigger.', {
        pipelineId,
        field: "trigger.triggerType"
      });
    }
    const branches = Array.from(new Set(trigger.branches)).sort(compareCodePoints);
    if (branches.length === 0 || branches.some((b) => !SAFE_BRANCH_REGEX.test(b))) {
      throw invalidExecutionPlanError("Web trigger requires at least one safe branch name.", {
        pipelineId,
        field: "trigger.branches"
      });
    }
    return { pipelineId: "web", triggerType: "branch-push-or-manual", branches };
  }
  if (trigger.triggerType !== "explicit-release-only" || trigger.manualOnly !== true) {
    throw invalidExecutionPlanError(
      'Android pipelines must use the "explicit-release-only" trigger with manualOnly: true.',
      { pipelineId, field: "trigger" }
    );
  }
  return { pipelineId: "android", triggerType: "explicit-release-only", manualOnly: true };
}

function assertPlanContext(context: PlanContext): void {
  if (!context.projectName || !context.projectName.trim()) {
    throw invalidExecutionPlanError("projectName must be a non-empty string.", { field: "projectName" });
  }
  if (!context.canonicalProjectRoot || !context.canonicalProjectRoot.trim()) {
    throw invalidExecutionPlanError("canonicalProjectRoot must be a non-empty string.", {
      field: "canonicalProjectRoot"
    });
  }
}

function assertPlanFreeOfSecrets(
  plan: WorkflowExecutionPlan,
  context: PlanContext
): void {
  const envSecrets = context.environment
    ? collectEnvironmentSecretValues(plan.requiredEnvVarNames, context.environment)
    : [];
  const hit = findSecretValuePath(plan, [...(context.customSecrets ?? []), ...envSecrets]);
  if (hit !== null) {
    const stepMatch = /^(?:orderedSteps\[(\d+)\]|dag\.nodesById\.([a-z0-9-]+))/.exec(hit);
    const stepId =
      stepMatch?.[1] !== undefined ? plan.orderedSteps[Number(stepMatch[1])]?.stepId : stepMatch?.[2];
    throw secretValueInPlanError(hit, {
      pipelineId: plan.pipelineId,
      ...(stepId !== undefined ? { stepId } : {})
    });
  }
}

/**
 * Builds a validated, hashed execution plan for exactly ONE pipeline.
 * Read-only and pure: no step is executed, no file is written, no network is used.
 */
export function createPipelineExecutionPlan(
  request: PipelinePlanRequest,
  context: PlanContext
): WorkflowExecutionPlan {
  assertPlanContext(context);
  if (!request.provider || !request.provider.trim()) {
    throw invalidExecutionPlanError("provider must be a non-empty string.", {
      pipelineId: request.pipelineId,
      field: "provider"
    });
  }

  const trigger = normalizeTrigger(request.pipelineId, request.trigger);
  const dag = buildWorkflowDag(request.pipelineId, request.steps, {
    ...(context.customSecrets ? { customSecrets: context.customSecrets } : {})
  });
  const orderedSteps: WorkflowStepDefinition[] = dag.topologicalOrder.map(
    (stepId) => dag.nodesById[stepId]!.step
  );
  const requiredEnvVarNames = Array.from(
    new Set(orderedSteps.flatMap((s) => s.requiredEnvVarNames))
  ).sort(compareCodePoints);

  const withoutHash: Omit<WorkflowExecutionPlan, "planHash"> = {
    schemaVersion: "1.0",
    pipelineId: request.pipelineId,
    projectName: context.projectName,
    canonicalProjectRoot: context.canonicalProjectRoot,
    provider: request.provider,
    targetDirectory: normalizeTargetDirectory(request.targetDirectory),
    trigger,
    highestPermissionRequired: maxPermissionLevel(orderedSteps.map((s) => s.permissionLevel)),
    requiredEnvVarNames,
    dag,
    orderedSteps
  };

  const plan: WorkflowExecutionPlan = Object.freeze({
    ...withoutHash,
    planHash: computeWorkflowPlanHash(withoutHash)
  });
  assertPlanFreeOfSecrets(plan, context);
  return plan;
}

export function createWebExecutionPlan(
  input: WebPipelineStepInput,
  context: PlanContext
): WorkflowExecutionPlan {
  return createPipelineExecutionPlan(
    {
      pipelineId: "web",
      provider: input.provider,
      targetDirectory: input.targetDirectory,
      trigger: { pipelineId: "web", triggerType: "branch-push-or-manual", branches: input.branches },
      steps: buildWebWorkflowSteps(input)
    },
    context
  );
}

export function createAndroidExecutionPlan(
  input: AndroidPipelineStepInput,
  context: PlanContext
): WorkflowExecutionPlan {
  return createPipelineExecutionPlan(
    {
      pipelineId: "android",
      provider: input.provider,
      targetDirectory: input.targetDirectory,
      trigger: { pipelineId: "android", triggerType: "explicit-release-only", manualOnly: true },
      steps: buildAndroidWorkflowSteps(input)
    },
    context
  );
}

export interface WorkspacePlanRequest {
  readonly target: string;
  readonly web?: WebPipelineStepInput | null;
  readonly android?: AndroidPipelineStepInput | null;
}

/**
 * Plans `web`, `android`, or `both`. For `both`, two strictly independent plans are created
 * (separate DAGs, separate planHash values, no cross-pipeline edges).
 * Inputs for a pipeline that is not selected are ignored and never planned.
 */
export function createWorkspaceExecutionPlans(
  request: WorkspacePlanRequest,
  context: PlanContext
): WorkspaceExecutionPlanBundle {
  if (!isRunTarget(request.target)) {
    throw invalidPipelineTargetError(request.target);
  }
  const target = request.target;
  const wantsWeb = target === "web" || target === "both";
  const wantsAndroid = target === "android" || target === "both";

  if (wantsWeb && !request.web) {
    throw invalidExecutionPlanError(`target "${target}" requires an enabled Web pipeline definition.`, {
      pipelineId: "web",
      target
    });
  }
  if (wantsAndroid && !request.android) {
    throw invalidExecutionPlanError(`target "${target}" requires an enabled Android pipeline definition.`, {
      pipelineId: "android",
      target
    });
  }

  const webPlan = wantsWeb && request.web ? createWebExecutionPlan(request.web, context) : null;
  const androidPlan =
    wantsAndroid && request.android ? createAndroidExecutionPlan(request.android, context) : null;

  const withoutHash: Omit<WorkspaceExecutionPlanBundle, "bundleHash"> = {
    schemaVersion: "1.0",
    selectedTarget: target,
    canonicalProjectRoot: context.canonicalProjectRoot,
    projectName: context.projectName,
    webPlan,
    androidPlan
  };
  return Object.freeze({ ...withoutHash, bundleHash: computeBundleHash(withoutHash) });
}

/**
 * Plans directly from an approved Phase 3 `SetupPlan`.
 */
export function createWorkspaceExecutionPlansFromSetupPlan(
  setupPlan: SetupPlan,
  context: PlanContext
): WorkspaceExecutionPlanBundle {
  if (setupPlan.status === "cancelled" || setupPlan.status === "unsupported" || !setupPlan.selectedTarget) {
    throw invalidExecutionPlanError(
      `SetupPlan with status "${setupPlan.status}" cannot produce an execution plan.`,
      { field: "status" }
    );
  }
  const packageManager = setupPlan.projectSummary.packageManager;
  return createWorkspaceExecutionPlans(
    {
      target: setupPlan.selectedTarget,
      web: setupPlan.webPipeline ? webStepInputFromSetupPlan(setupPlan.webPipeline, packageManager) : null,
      android: setupPlan.androidPipeline ? androidStepInputFromSetupPlan(setupPlan.androidPipeline) : null
    },
    context
  );
}

/**
 * Project signals that `launchflow.yml` does not record (detected read-only by the caller).
 */
export interface ProjectPlanningSignals {
  readonly packageManager: PackageManagerName;
  readonly lintScript: string | null;
  readonly typecheckScript: string | null;
  readonly testScript: string | null;
}

/**
 * Resolves enabled pipelines from a validated `launchflow.yml` into independent planning inputs.
 */
export function pipelineInputsFromLaunchFlowConfig(
  config: LaunchFlowYamlConfig,
  signals: ProjectPlanningSignals
): { readonly web: WebPipelineStepInput | null; readonly android: AndroidPipelineStepInput | null } {
  const packageManager =
    config.project.packageManager !== "unknown" ? config.project.packageManager : signals.packageManager;

  const web: WebPipelineStepInput | null =
    config.web && config.web.enabled
      ? {
          provider: config.web.provider,
          targetDirectory: config.web.targetDirectory,
          branches: config.triggers.web?.branches ?? [],
          packageManager,
          lintScript: signals.lintScript,
          typecheckScript: signals.typecheckScript,
          testScript: signals.testScript,
          buildCommand: config.web.build.command,
          outputDirectory: config.web.build.output
        }
      : null;

  const android: AndroidPipelineStepInput | null =
    config.android && config.android.enabled
      ? {
          provider: config.android.provider,
          targetDirectory: config.android.targetDirectory,
          buildProfile: config.android.profile,
          applicationId: config.android.applicationId ?? null,
          syncReleaseMetadata: config.release?.syncMetadata ?? false,
          publishToGitHubReleases: config.release?.publishApk ?? false
        }
      : null;

  return { web, android };
}

/**
 * Re-validates a plan (e.g. one loaded from disk): recomputes the hash, rebuilds the DAG from
 * the ordered steps, and confirms ordering, isolation, and retry invariants.
 */
export function verifyWorkflowExecutionPlan(plan: WorkflowExecutionPlan): void {
  if (plan.schemaVersion !== "1.0") {
    throw invalidExecutionPlanError(`unsupported schemaVersion "${String(plan.schemaVersion)}".`, {
      field: "schemaVersion"
    });
  }
  if (computeWorkflowPlanHash(plan) !== plan.planHash) {
    throw invalidExecutionPlanError("planHash does not match the canonical plan content.", {
      pipelineId: plan.pipelineId,
      field: "planHash"
    });
  }
  if (plan.trigger.pipelineId !== plan.pipelineId || plan.dag.pipelineId !== plan.pipelineId) {
    throw invalidExecutionPlanError("trigger/DAG pipelineId does not match the plan pipelineId.", {
      pipelineId: plan.pipelineId,
      field: "pipelineId"
    });
  }

  const rebuilt = buildWorkflowDag(
    plan.pipelineId,
    plan.orderedSteps.map(({ stageOrderIndex: _rank, ...rest }) => rest)
  );
  const orderedIds = plan.orderedSteps.map((s) => s.stepId);
  if (
    JSON.stringify(rebuilt.topologicalOrder) !== JSON.stringify(plan.dag.topologicalOrder) ||
    JSON.stringify(orderedIds) !== JSON.stringify(plan.dag.topologicalOrder)
  ) {
    throw invalidExecutionPlanError("orderedSteps do not match the deterministic topological order.", {
      pipelineId: plan.pipelineId,
      field: "orderedSteps"
    });
  }
  for (const s of plan.orderedSteps) {
    if (s.idempotency === "non-idempotent" && s.retryPolicy.maxAttempts !== 1) {
      throw invalidExecutionPlanError(`non-idempotent step "${s.stepId}" must have maxAttempts = 1.`, {
        pipelineId: plan.pipelineId,
        stepId: s.stepId,
        field: "retryPolicy.maxAttempts"
      });
    }
  }
}

