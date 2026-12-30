import {
  LIFECYCLE_STAGES,
  WorkflowPlanError,
  type LifecycleStage,
  type PipelineId,
  type WorkflowStepDefinition
} from "@launchflow/core";

/**
 * Deterministic rank of each lifecycle stage (prepare = 0 … finalize = 9).
 */
export const STAGE_ORDER_INDEX: Readonly<Record<LifecycleStage, number>> = Object.freeze(
  Object.fromEntries(LIFECYCLE_STAGES.map((stage, index) => [stage, index])) as Record<
    LifecycleStage,
    number
  >
);

/**
 * Stages in which `external-actions` steps are permitted. Earlier stages
 * (prepare → test) must stay local so external side effects never precede validation.
 */
export const EXTERNAL_ACTION_ALLOWED_STAGES: ReadonlySet<LifecycleStage> = new Set<LifecycleStage>([
  "build",
  "package",
  "publish",
  "finalize"
]);

/**
 * Tokens (executable or argument) that must never appear in a given pipeline.
 * Enforces strict Web ↔ Android isolation at the step level.
 */
export const PIPELINE_FORBIDDEN_COMMAND_TOKENS: Readonly<Record<PipelineId, ReadonlySet<string>>> = {
  web: new Set(["eas", "eas-cli"]),
  android: new Set(["vercel", "netlify", "netlify-cli", "railway", "@railway/cli", "render"])
};

export const PIPELINE_FORBIDDEN_EXECUTOR_TYPES: Readonly<
  Record<PipelineId, ReadonlySet<WorkflowStepDefinition["executorType"]>>
> = {
  web: new Set(["github-release"]),
  android: new Set()
};

export function getStageOrderIndex(stage: LifecycleStage): number {
  return STAGE_ORDER_INDEX[stage];
}

/**
 * Validates lifecycle-level semantic rules for a single normalized step.
 */
export function assertStepLifecycleRules(step: WorkflowStepDefinition): void {
  if (step.permissionLevel === "external-actions" && !EXTERNAL_ACTION_ALLOWED_STAGES.has(step.stage)) {
    throw new WorkflowPlanError(
      "INVALID_STEP_CONFIGURATION",
      `Step "${step.stepId}" declares "external-actions" in stage "${step.stage}". External actions are only permitted in: ${[
        ...EXTERNAL_ACTION_ALLOWED_STAGES
      ].join(", ")}.`,
      { pipelineId: step.pipelineId, stepId: step.stepId, field: "stage" },
      "Move external side effects to the build, package, publish, or finalize stage."
    );
  }
}

/**
 * A step may only depend on steps in the same or an earlier lifecycle stage.
 */
export function assertDependencyStageOrder(
  step: WorkflowStepDefinition,
  dependency: WorkflowStepDefinition
): void {
  if (dependency.stageOrderIndex > step.stageOrderIndex) {
    throw new WorkflowPlanError(
      "INVALID_STEP_CONFIGURATION",
      `Step "${step.stepId}" (stage "${step.stage}") depends on "${dependency.stepId}" from later stage "${dependency.stage}".`,
      {
        pipelineId: step.pipelineId,
        stepId: step.stepId,
        dependencyId: dependency.stepId,
        field: "dependencies"
      },
      "Dependencies must point to steps in the same or an earlier lifecycle stage."
    );
  }
}

/**
 * Enforces that a step belongs exclusively to `pipelineId`.
 */
export function assertStepBelongsToPipeline(
  step: WorkflowStepDefinition,
  pipelineId: PipelineId
): void {
  const violation = (reason: string, field: string): WorkflowPlanError =>
    new WorkflowPlanError(
      "PIPELINE_BOUNDARY_VIOLATION",
      `Step "${step.stepId}" violates the ${pipelineId} pipeline boundary: ${reason}`,
      { pipelineId, stepId: step.stepId, field },
      "Web and Android pipelines are strictly independent; move the step to its own pipeline."
    );

  if (step.pipelineId !== pipelineId) {
    throw violation(`it declares pipelineId "${step.pipelineId}".`, "pipelineId");
  }
  if (!step.stepId.startsWith(`${pipelineId}-`)) {
    throw violation(`stepId must be prefixed with "${pipelineId}-".`, "stepId");
  }
  if (PIPELINE_FORBIDDEN_EXECUTOR_TYPES[pipelineId].has(step.executorType)) {
    throw violation(`executorType "${step.executorType}" is not allowed.`, "executorType");
  }
  if (step.commandSpec) {
    const forbidden = PIPELINE_FORBIDDEN_COMMAND_TOKENS[pipelineId];
    const tokens = [step.commandSpec.executable, ...step.commandSpec.args].map((t) => t.toLowerCase());
    const hit = tokens.find((token) => forbidden.has(token));
    if (hit !== undefined) {
      throw violation(`command token "${hit}" belongs to a different pipeline.`, "commandSpec");
    }
  }
}

