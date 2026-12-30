import { findSecretValuePath } from "@launchflow/config";
import type { PipelineId, WorkflowStepDefinition } from "@launchflow/core";
import { normalizeStepDefinition } from "@launchflow/executor";
import { assertStepBelongsToPipeline, assertStepLifecycleRules } from "@launchflow/lifecycle";
import { secretValueInPlanError } from "./errors.js";

function rawStepId(candidate: unknown): string | undefined {
  if (candidate !== null && typeof candidate === "object" && "stepId" in candidate) {
    const value = (candidate as { stepId?: unknown }).stepId;
    return typeof value === "string" ? value : undefined;
  }
  return undefined;
}

/**
 * Validates one raw step for a specific pipeline:
 * 1. Rejects raw secret values anywhere in the step (before any normalization or echoing).
 * 2. Validates and normalizes the step contract (`@launchflow/executor`).
 * 3. Enforces pipeline isolation and lifecycle stage/permission rules (`@launchflow/lifecycle`).
 */
export function validateWorkflowStep(
  pipelineId: PipelineId,
  candidate: unknown,
  customSecrets: readonly string[] = []
): WorkflowStepDefinition {
  const secretPath = findSecretValuePath(candidate, customSecrets);
  if (secretPath !== null) {
    const stepId = rawStepId(candidate);
    throw secretValueInPlanError(secretPath, {
      pipelineId,
      ...(stepId !== undefined ? { stepId } : {})
    });
  }

  const step = normalizeStepDefinition(candidate);
  assertStepBelongsToPipeline(step, pipelineId);
  assertStepLifecycleRules(step);
  return step;
}

