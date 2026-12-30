/**
 * @launchflow/workflow-engine
 * Phase 5.1: read-only DAG builder, deterministic topological sorting,
 * canonical plan hashing, and independent Web/Android execution plan creation.
 * Nothing in this package executes steps.
 */
export const PACKAGE_NAME = "@launchflow/workflow-engine" as const;
export const IMPLEMENTED = true as const;

export {
  circularDependencyError,
  duplicateStepIdError,
  emptyWorkflowStepsError,
  invalidExecutionPlanError,
  invalidPipelineTargetError,
  missingDependencyError,
  secretValueInPlanError,
  selfDependencyError
} from "./errors.js";

export { validateWorkflowStep } from "./step-validator.js";

export {
  compareStepPriority,
  findDeterministicCyclePath,
  sortDagDeterministically,
  type DeterministicSortResult
} from "./topological-sort.js";

export { buildWorkflowDag, type BuildWorkflowDagOptions } from "./dag-builder.js";

export {
  canonicalJsonStringify,
  canonicalizeForHash,
  computeBundleHash,
  computeWorkflowPlanHash
} from "./plan-hasher.js";

export {
  createAndroidExecutionPlan,
  createPipelineExecutionPlan,
  createWebExecutionPlan,
  createWorkspaceExecutionPlans,
  createWorkspaceExecutionPlansFromSetupPlan,
  pipelineInputsFromLaunchFlowConfig,
  verifyWorkflowExecutionPlan,
  type PipelinePlanRequest,
  type PlanContext,
  type ProjectPlanningSignals,
  type WorkspacePlanRequest
} from "./plan-engine.js";

export {
  executePipelinePlan,
  type PipelineExecutionContext
} from "./runtime/pipeline-runner.js";

export {
  executeWorkspacePlans,
  type WorkspaceExecutionContext
} from "./runtime/workspace-runner.js";

export * from "./locks/index.js";
export * from "./journal/index.js";
export * from "./checkpoints/index.js";
export * from "./recovery/index.js";

