/**
 * @launchflow/executor
 * Phase 5.1: declarative executor contracts and static step validation only.
 * Process execution, timeouts, retries, and cancellation belong to later phases.
 */
export const PACKAGE_NAME = "@launchflow/executor" as const;
export const IMPLEMENTED = true as const;

export {
  DEFAULT_RETRY_POLICY,
  DEFAULT_STEP_TIMEOUT_MS,
  ENV_VAR_NAME_REGEX,
  EXECUTABLE_REGEX,
  EXECUTOR_MINIMUM_PERMISSION,
  FORBIDDEN_ARG_CHARS_REGEX,
  IO_NAME_REGEX,
  MAX_COMMAND_ARGS,
  MAX_INITIAL_RETRY_DELAY_MS,
  MAX_RETRY_ATTEMPTS,
  MAX_RETRY_DELAY_MS,
  MAX_STEP_TIMEOUT_MS,
  MIN_STEP_TIMEOUT_MS,
  SAFE_RELATIVE_PATH_REGEX,
  STEP_ID_REGEX,
  STEP_PERMISSION_RANK,
  WorkflowStepDefinitionInputSchema,
  compareCodePoints,
  maxPermissionLevel,
  normalizeStepDefinition
} from "./step-contracts.js";

export {
  BOUNDED_BUILTIN_SECRET_PATTERNS,
  BOUNDED_PATTERN_SPECS,
  StreamingSecretRedactor,
  type BoundedPatternSpec,
  type SecretMatchInterval
} from "./streaming-redactor.js";

export {
  APPROVED_EXECUTABLE_NAMES,
  resolveExecutablePath,
  type ExecutableResolutionOptions
} from "./executable-resolver.js";

export {
  WHITELISTED_SYSTEM_ENV_VARS,
  buildProcessEnvironment,
  type BuildEnvironmentOptions,
  type BuiltProcessEnvironment
} from "./environment-manager.js";

export {
  DEFAULT_MAX_BUFFER_CHARS,
  assertGate3PackageExecutionPolicy,
  resolveWindowsInvocation,
  runProcess,
  type ProcessInvocation,
  type ProcessRunOptions,
  type ProcessRunResult,
  type WindowsInvocationResolutionOptions
} from "./process-runner.js";

export {
  StepExecutorRegistry,
  createDefaultExecutorRegistry,
  type StepExecutionContext,
  type StepExecutor
} from "./executor-registry.js";

export { InternalCheckStepExecutor } from "./executors/internal-check-executor.js";
export {
  PackageScriptStepExecutor,
  inspectPackageScript
} from "./executors/package-script-executor.js";
export { LocalFileMutationStepExecutor } from "./executors/local-file-mutation-executor.js";
export { ExternalActionGatedExecutor } from "./executors/external-action-gated-executor.js";
export { ProviderStepExecutor } from "./executors/provider-step-executor.js";

export {
  calculateBackoffDelayMs,
  cancellableSleep
} from "./retry-controller.js";

export {
  assertProcessExecutionApproved,
  computeProcessCommandFingerprint,
  issueProcessApprovalToken,
  verifyProcessApprovalToken
} from "./process-approval.js";

export {
  executeWorkflowStep,
  type StepRunnerOptions
} from "./step-runner.js";
