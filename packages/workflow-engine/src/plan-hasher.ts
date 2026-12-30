import crypto from "node:crypto";
import type { WorkflowExecutionPlan, WorkspaceExecutionPlanBundle } from "@launchflow/core";
import { compareCodePoints } from "@launchflow/executor";
import { invalidExecutionPlanError } from "./errors.js";

/**
 * Converts a JSON-like value into a canonical form:
 * - object keys sorted by code point at every depth (insertion order never matters)
 * - `undefined` properties dropped (omitted optional fields are indistinguishable from absent)
 * - array order preserved (set-like arrays are already sorted during step normalization;
 *   order-sensitive arrays such as command args and topological order must stay ordered)
 * - non-finite numbers, functions, symbols, and bigints rejected
 */
export function canonicalizeForHash(value: unknown, path = "<root>"): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw invalidExecutionPlanError(`non-finite number at "${path}" cannot be hashed.`, { field: path });
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => canonicalizeForHash(item, `${path}[${index}]`));
  }
  if (typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort(compareCodePoints)) {
      const child = (value as Record<string, unknown>)[key];
      if (child === undefined) {
        continue;
      }
      result[key] = canonicalizeForHash(child, `${path}.${key}`);
    }
    return result;
  }
  throw invalidExecutionPlanError(`unsupported value of type "${typeof value}" at "${path}".`, {
    field: path
  });
}

export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalizeForHash(value));
}

function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Computes the deterministic SHA-256 `planHash`.
 * `planHash` itself is always excluded from the payload to avoid circular hashing.
 */
export function computeWorkflowPlanHash(
  plan: Omit<WorkflowExecutionPlan, "planHash"> | WorkflowExecutionPlan
): string {
  const { planHash: _ignored, ...payload } = plan as WorkflowExecutionPlan;
  return sha256Hex(canonicalJsonStringify(payload));
}

/**
 * Computes the bundle hash from the selected target, workspace identity, and each
 * independent plan's hash (the bundle hash itself is never part of its payload).
 */
export function computeBundleHash(
  bundle: Omit<WorkspaceExecutionPlanBundle, "bundleHash"> | WorkspaceExecutionPlanBundle
): string {
  return sha256Hex(
    canonicalJsonStringify({
      schemaVersion: bundle.schemaVersion,
      selectedTarget: bundle.selectedTarget,
      canonicalProjectRoot: bundle.canonicalProjectRoot,
      projectName: bundle.projectName,
      webPlanHash: bundle.webPlan?.planHash ?? null,
      androidPlanHash: bundle.androidPlan?.planHash ?? null
    })
  );
}

