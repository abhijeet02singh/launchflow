import { WorkflowPlanError, type WorkflowPlanErrorDetails } from "@launchflow/core";

/**
 * Typed error builders for DAG construction and plan validation.
 * Every builder identifies the affected pipeline, step, and dependency where possible.
 */

export function emptyWorkflowStepsError(pipelineId: string): WorkflowPlanError {
  return new WorkflowPlanError(
    "EMPTY_WORKFLOW_STEPS",
    `Pipeline "${pipelineId}" has no workflow steps; an empty workflow cannot produce an executable plan.`,
    { pipelineId },
    "Define at least one step for the pipeline."
  );
}

export function duplicateStepIdError(
  pipelineId: string,
  stepId: string,
  firstIndex: number,
  secondIndex: number
): WorkflowPlanError {
  return new WorkflowPlanError(
    "DUPLICATE_STEP_ID",
    `Duplicate stepId "${stepId}" in pipeline "${pipelineId}" (positions ${firstIndex} and ${secondIndex}).`,
    { pipelineId, stepId },
    "Every step within a pipeline must have a unique stepId."
  );
}

export function missingDependencyError(
  pipelineId: string,
  stepId: string,
  dependencyId: string
): WorkflowPlanError {
  return new WorkflowPlanError(
    "MISSING_STEP_DEPENDENCY",
    `Step "${stepId}" in pipeline "${pipelineId}" depends on unknown step "${dependencyId}".`,
    { pipelineId, stepId, dependencyId, field: "dependencies" },
    "Add the missing step to the same pipeline or remove the dependency reference."
  );
}

export function selfDependencyError(pipelineId: string, stepId: string): WorkflowPlanError {
  return new WorkflowPlanError(
    "SELF_DEPENDENCY_DETECTED",
    `Step "${stepId}" in pipeline "${pipelineId}" depends on itself.`,
    { pipelineId, stepId, dependencyId: stepId, field: "dependencies" },
    "Remove the step's own stepId from its dependencies."
  );
}

/**
 * `cyclePath` is a closed path in execution direction (dependency → dependent),
 * e.g. ["b", "c", "d", "b"].
 */
export function circularDependencyError(
  pipelineId: string,
  cyclePath: readonly string[]
): WorkflowPlanError {
  const [first, second] = cyclePath;
  return new WorkflowPlanError(
    "CIRCULAR_DEPENDENCY_DETECTED",
    `Circular dependency detected in pipeline "${pipelineId}": ${cyclePath.join(" -> ")}.`,
    {
      pipelineId,
      cyclePath: [...cyclePath],
      ...(second !== undefined ? { stepId: second } : {}),
      ...(first !== undefined ? { dependencyId: first } : {})
    },
    "Break the cycle by removing at least one dependency edge in the reported path."
  );
}

export function invalidPipelineTargetError(target: string): WorkflowPlanError {
  return new WorkflowPlanError(
    "INVALID_PIPELINE_TARGET",
    `Invalid pipeline target "${target}". Allowed targets: web, android, both.`,
    { target },
    "Use `web`, `android`, or `both`."
  );
}

export function invalidExecutionPlanError(
  reason: string,
  details: WorkflowPlanErrorDetails = {}
): WorkflowPlanError {
  return new WorkflowPlanError(
    "INVALID_EXECUTION_PLAN",
    `Invalid execution plan: ${reason}`,
    details,
    "Regenerate the plan from a validated pipeline definition."
  );
}

export function secretValueInPlanError(
  field: string,
  details: WorkflowPlanErrorDetails = {}
): WorkflowPlanError {
  return new WorkflowPlanError(
    "SECRET_VALUE_IN_PLAN_FORBIDDEN",
    `A raw secret value was detected at "${field}"${details.stepId ? ` in step "${details.stepId}"` : ""}. Plans may only reference environment variable NAMES.`,
    { ...details, field },
    "Remove the secret value and reference it through requiredEnvVarNames instead."
  );
}

