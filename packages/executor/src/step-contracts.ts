import { z } from "zod";
import {
  EXECUTOR_TYPES,
  IDEMPOTENCY_CLASSIFICATIONS,
  LIFECYCLE_STAGES,
  PIPELINE_IDS,
  RETRY_BACKOFF_STRATEGIES,
  STEP_IO_KINDS,
  STEP_PERMISSION_LEVELS,
  WorkflowPlanError,
  type ExecutorType,
  type StepIoDeclaration,
  type StepPermissionLevel,
  type StepRetryPolicy,
  type WorkflowStepDefinition,
  type WorkflowStepDefinitionInput
} from "@launchflow/core";

/**
 * Phase 5.1 declarative executor contracts.
 * This module only validates and normalizes step *descriptions*. It never spawns
 * processes, runs shell commands, applies timeouts, or performs retries.
 */

export const STEP_ID_REGEX = /^[a-z][a-z0-9-]{1,62}[a-z0-9]$/;
export const ENV_VAR_NAME_REGEX = /^[A-Z][A-Z0-9_]*$/;
export const IO_NAME_REGEX = /^[A-Za-z][A-Za-z0-9_-]*$/;
export const EXECUTABLE_REGEX = /^[A-Za-z0-9._-]+$/;
export const SAFE_RELATIVE_PATH_REGEX = /^[A-Za-z0-9._/-]+$/;
// eslint-disable-next-line no-control-regex
export const FORBIDDEN_ARG_CHARS_REGEX = /[;&|`$<>\r\n\u0000-\u001f]/;

export const DEFAULT_STEP_TIMEOUT_MS = 300_000;
export const MIN_STEP_TIMEOUT_MS = 1_000;
export const MAX_STEP_TIMEOUT_MS = 7_200_000;
export const MAX_RETRY_ATTEMPTS = 5;
export const MAX_RETRY_DELAY_MS = 600_000;
export const MAX_INITIAL_RETRY_DELAY_MS = 60_000;
export const MAX_COMMAND_ARGS = 64;

export const DEFAULT_RETRY_POLICY: StepRetryPolicy = Object.freeze({
  maxAttempts: 1,
  backoffStrategy: "none",
  initialDelayMs: 0,
  maxDelayMs: 0
});

/**
 * Rank of each step permission level (higher = more privileged).
 */
export const STEP_PERMISSION_RANK: Readonly<Record<StepPermissionLevel, number>> = Object.freeze({
  "read-only": 0,
  "local-write": 1,
  "external-actions": 2
});

/**
 * Minimum permission level each executor type must declare.
 */
export const EXECUTOR_MINIMUM_PERMISSION: Readonly<Record<ExecutorType, StepPermissionLevel>> =
  Object.freeze({
    "internal-check": "read-only",
    "package-script": "read-only",
    "local-file-mutation": "local-write",
    "provider-cli": "external-actions",
    "git-operation": "local-write",
    "github-release": "external-actions"
  });

/**
 * Locale-independent, code-point string comparison used for every deterministic sort.
 */
export function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function maxPermissionLevel(
  levels: readonly StepPermissionLevel[]
): StepPermissionLevel {
  let highest: StepPermissionLevel = "read-only";
  for (const level of levels) {
    if (STEP_PERMISSION_RANK[level] > STEP_PERMISSION_RANK[highest]) {
      highest = level;
    }
  }
  return highest;
}

function normalizeRelativePath(raw: string): string {
  let normalized = raw.replace(/\\/g, "/");
  while (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  if (normalized.startsWith("./") && normalized.length > 2) {
    normalized = normalized.slice(2);
  }
  return normalized;
}

function isSafeRelativePath(normalized: string): boolean {
  if (!normalized || !SAFE_RELATIVE_PATH_REGEX.test(normalized)) {
    return false;
  }
  if (normalized.startsWith("/")) {
    return false;
  }
  return normalized.split("/").every((seg) => seg.length > 0 && seg !== "..");
}

const StepIoDeclarationSchema = z
  .object({
    name: z.string().regex(IO_NAME_REGEX, "IO declaration name must be an identifier."),
    kind: z.enum(STEP_IO_KINDS),
    valueOrPath: z.string().min(1),
    required: z.boolean()
  })
  .strict();

const RetryPolicyInputSchema = z
  .object({
    maxAttempts: z.number().int().min(1).max(MAX_RETRY_ATTEMPTS),
    backoffStrategy: z.enum(RETRY_BACKOFF_STRATEGIES),
    initialDelayMs: z.number().int().min(0).max(MAX_INITIAL_RETRY_DELAY_MS),
    maxDelayMs: z.number().int().min(0).max(MAX_RETRY_DELAY_MS)
  })
  .partial()
  .strict();

export const WorkflowStepDefinitionInputSchema = z
  .object({
    stepId: z
      .string()
      .regex(
        STEP_ID_REGEX,
        "stepId must be 3-64 chars of lowercase letters, digits, and hyphens, starting with a letter."
      ),
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().min(1).max(500),
    pipelineId: z.enum(PIPELINE_IDS),
    stage: z.enum(LIFECYCLE_STAGES),
    executorType: z.enum(EXECUTOR_TYPES),
    dependencies: z.array(z.string().min(1)),
    permissionLevel: z.enum(STEP_PERMISSION_LEVELS),
    idempotency: z.enum(IDEMPOTENCY_CLASSIFICATIONS),
    timeoutMs: z.number().int().min(MIN_STEP_TIMEOUT_MS).max(MAX_STEP_TIMEOUT_MS).optional(),
    retryPolicy: RetryPolicyInputSchema.optional(),
    workingDirectory: z.string().min(1).optional(),
    commandSpec: z
      .object({
        executable: z.string().regex(EXECUTABLE_REGEX, "executable must be a bare program name."),
        args: z.array(z.string()).max(MAX_COMMAND_ARGS)
      })
      .strict()
      .nullable()
      .optional(),
    requiredEnvVarNames: z
      .array(
        z
          .string()
          .regex(
            ENV_VAR_NAME_REGEX,
            "requiredEnvVarNames must contain uppercase environment variable NAMES only (never values)."
          )
      )
      .optional(),
    inputs: z.array(StepIoDeclarationSchema).optional(),
    outputs: z.array(StepIoDeclarationSchema).optional()
  })
  .strict();

function invalidStep(
  stepId: string | undefined,
  field: string,
  message: string
): WorkflowPlanError {
  return new WorkflowPlanError(
    "INVALID_STEP_CONFIGURATION",
    `Invalid configuration for step "${stepId ?? "<unknown>"}" at "${field}": ${message}`,
    { ...(stepId !== undefined ? { stepId } : {}), field },
    "Correct the step definition so it satisfies the Phase 5.1 workflow step contract."
  );
}

function extractStepId(candidate: unknown): string | undefined {
  if (candidate !== null && typeof candidate === "object" && "stepId" in candidate) {
    const value = (candidate as { stepId?: unknown }).stepId;
    return typeof value === "string" ? value : undefined;
  }
  return undefined;
}

function normalizeIoList(
  stepId: string,
  field: "inputs" | "outputs",
  list: readonly StepIoDeclaration[]
): readonly StepIoDeclaration[] {
  const seenNames = new Set<string>();
  const normalized: StepIoDeclaration[] = [];
  list.forEach((entry, index) => {
    if (seenNames.has(entry.name)) {
      throw invalidStep(stepId, `${field}[${index}].name`, `duplicate IO declaration name "${entry.name}".`);
    }
    seenNames.add(entry.name);

    let valueOrPath = entry.valueOrPath;
    if (entry.kind === "env-var-name") {
      if (!ENV_VAR_NAME_REGEX.test(valueOrPath)) {
        throw invalidStep(
          stepId,
          `${field}[${index}].valueOrPath`,
          "env-var-name declarations must reference an uppercase variable NAME, never a value."
        );
      }
    } else if (entry.kind === "file" || entry.kind === "directory") {
      valueOrPath = normalizeRelativePath(valueOrPath);
      if (!isSafeRelativePath(valueOrPath)) {
        throw invalidStep(
          stepId,
          `${field}[${index}].valueOrPath`,
          "file/directory declarations must be safe project-relative paths without traversal."
        );
      }
    }
    normalized.push({ name: entry.name, kind: entry.kind, valueOrPath, required: entry.required });
  });

  return normalized.sort(
    (a, b) =>
      compareCodePoints(a.name, b.name) ||
      compareCodePoints(a.kind, b.kind) ||
      compareCodePoints(a.valueOrPath, b.valueOrPath)
  );
}

function normalizeRetryPolicy(
  stepId: string,
  input: WorkflowStepDefinitionInput
): StepRetryPolicy {
  const merged: StepRetryPolicy = {
    maxAttempts: input.retryPolicy?.maxAttempts ?? DEFAULT_RETRY_POLICY.maxAttempts,
    backoffStrategy: input.retryPolicy?.backoffStrategy ?? DEFAULT_RETRY_POLICY.backoffStrategy,
    initialDelayMs: input.retryPolicy?.initialDelayMs ?? DEFAULT_RETRY_POLICY.initialDelayMs,
    maxDelayMs: input.retryPolicy?.maxDelayMs ?? DEFAULT_RETRY_POLICY.maxDelayMs
  };

  // Mandatory rule: non-idempotent steps are always limited to a single attempt. No override exists.
  if (input.idempotency === "non-idempotent" && merged.maxAttempts !== 1) {
    throw invalidStep(
      stepId,
      "retryPolicy.maxAttempts",
      `non-idempotent steps must always have maxAttempts = 1 (received ${merged.maxAttempts}).`
    );
  }

  if (merged.maxAttempts === 1 && merged.backoffStrategy !== "none") {
    throw invalidStep(
      stepId,
      "retryPolicy.backoffStrategy",
      'a single-attempt policy must use backoffStrategy "none".'
    );
  }

  if (merged.backoffStrategy === "none") {
    if (merged.initialDelayMs !== 0 || merged.maxDelayMs !== 0) {
      throw invalidStep(
        stepId,
        "retryPolicy.initialDelayMs",
        'backoffStrategy "none" requires initialDelayMs = 0 and maxDelayMs = 0.'
      );
    }
  } else {
    if (merged.initialDelayMs < 1) {
      throw invalidStep(
        stepId,
        "retryPolicy.initialDelayMs",
        `backoffStrategy "${merged.backoffStrategy}" requires initialDelayMs >= 1.`
      );
    }
    if (merged.maxDelayMs < merged.initialDelayMs) {
      throw invalidStep(stepId, "retryPolicy.maxDelayMs", "maxDelayMs must be >= initialDelayMs.");
    }
  }

  return merged;
}

/**
 * Validates and normalizes a raw step definition into an immutable `WorkflowStepDefinition`.
 * Throws `WorkflowPlanError("INVALID_STEP_CONFIGURATION")` identifying the step and field.
 */
export function normalizeStepDefinition(candidate: unknown): WorkflowStepDefinition {
  const parsed = WorkflowStepDefinitionInputSchema.safeParse(candidate);
  const candidateStepId = extractStepId(candidate);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const field = first && first.path.length > 0 ? first.path.join(".") : "step";
    const summary = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "step"}: ${issue.message}`)
      .join("; ");
    throw invalidStep(candidateStepId, field, summary);
  }

  const input = parsed.data as WorkflowStepDefinitionInput;
  const stepId = input.stepId;

  // Executor ↔ permission contract
  const minimum = EXECUTOR_MINIMUM_PERMISSION[input.executorType];
  if (STEP_PERMISSION_RANK[input.permissionLevel] < STEP_PERMISSION_RANK[minimum]) {
    throw invalidStep(
      stepId,
      "permissionLevel",
      `executorType "${input.executorType}" requires at least "${minimum}" permission (declared "${input.permissionLevel}").`
    );
  }
  if (input.permissionLevel === "read-only" && input.idempotency !== "idempotent") {
    throw invalidStep(stepId, "idempotency", 'read-only steps must be classified as "idempotent".');
  }

  const retryPolicy = normalizeRetryPolicy(stepId, input);

  const workingDirectory = normalizeRelativePath(input.workingDirectory ?? ".");
  if (!isSafeRelativePath(workingDirectory)) {
    throw invalidStep(
      stepId,
      "workingDirectory",
      "workingDirectory must be a safe project-relative path without traversal."
    );
  }

  const commandSpec = input.commandSpec ?? null;
  if (commandSpec) {
    commandSpec.args.forEach((arg, index) => {
      if (arg.length === 0 || FORBIDDEN_ARG_CHARS_REGEX.test(arg)) {
        throw invalidStep(
          stepId,
          `commandSpec.args[${index}]`,
          "command arguments must be non-empty and must not contain shell metacharacters or control characters."
        );
      }
    });
  }

  const dependencies = Array.from(new Set(input.dependencies)).sort(compareCodePoints);
  const requiredEnvVarNames = Array.from(new Set(input.requiredEnvVarNames ?? [])).sort(
    compareCodePoints
  );

  return {
    stepId,
    name: input.name,
    description: input.description,
    pipelineId: input.pipelineId,
    stage: input.stage,
    stageOrderIndex: LIFECYCLE_STAGES.indexOf(input.stage),
    executorType: input.executorType,
    dependencies,
    timeoutMs: input.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS,
    retryPolicy,
    permissionLevel: input.permissionLevel,
    idempotency: input.idempotency,
    workingDirectory,
    commandSpec: commandSpec
      ? { executable: commandSpec.executable, args: [...commandSpec.args] }
      : null,
    requiredEnvVarNames,
    inputs: normalizeIoList(stepId, "inputs", input.inputs ?? []),
    outputs: normalizeIoList(stepId, "outputs", input.outputs ?? [])
  };
}

