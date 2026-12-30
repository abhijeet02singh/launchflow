/**
 * @launchflow/lifecycle
 * Phase 5.1: lifecycle stage ordering, stage/permission rules, pipeline isolation rules,
 * and pure Web/Android step generators. Nothing in this package executes steps.
 */
export const PACKAGE_NAME = "@launchflow/lifecycle" as const;
export const IMPLEMENTED = true as const;

export {
  EXTERNAL_ACTION_ALLOWED_STAGES,
  PIPELINE_FORBIDDEN_COMMAND_TOKENS,
  PIPELINE_FORBIDDEN_EXECUTOR_TYPES,
  STAGE_ORDER_INDEX,
  assertDependencyStageOrder,
  assertStepBelongsToPipeline,
  assertStepLifecycleRules,
  getStageOrderIndex
} from "./stage-catalog.js";

export {
  buildWebWorkflowSteps,
  webStepInputFromSetupPlan,
  type WebPipelineStepInput
} from "./web-pipeline-steps.js";

export {
  androidStepInputFromSetupPlan,
  buildAndroidWorkflowSteps,
  type AndroidPipelineStepInput
} from "./android-pipeline-steps.js";
