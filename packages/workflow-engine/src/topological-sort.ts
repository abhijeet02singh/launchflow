import type { PipelineId, WorkflowStepDefinition } from "@launchflow/core";
import { compareCodePoints } from "@launchflow/executor";
import { circularDependencyError } from "./errors.js";

/**
 * Deterministic tie-breaking rule for steps that are simultaneously ready:
 * 1. lower lifecycle stage index first (prepare … finalize)
 * 2. then stepId by Unicode code point (never locale-dependent)
 */
export function compareStepPriority(a: WorkflowStepDefinition, b: WorkflowStepDefinition): number {
  if (a.stageOrderIndex !== b.stageOrderIndex) {
    return a.stageOrderIndex - b.stageOrderIndex;
  }
  return compareCodePoints(a.stepId, b.stepId);
}

export interface DeterministicSortResult {
  readonly topologicalOrder: readonly string[];
  readonly executionLayers: readonly (readonly string[])[];
  readonly depthByStepId: ReadonlyMap<string, number>;
}

function insertSorted(queue: WorkflowStepDefinition[], step: WorkflowStepDefinition): void {
  let low = 0;
  let high = queue.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (compareStepPriority(queue[mid]!, step) <= 0) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  queue.splice(low, 0, step);
}

/**
 * Finds a deterministic closed cycle among the nodes Kahn's algorithm could not process.
 * Traverses in execution direction (dependency → dependent), visiting starts and
 * neighbours in code-point order, then rotates the cycle so its smallest stepId is first.
 */
export function findDeterministicCyclePath(
  remainingStepIds: ReadonlySet<string>,
  dependentsById: ReadonlyMap<string, readonly string[]>
): string[] {
  const state = new Map<string, "visiting" | "visited">();
  const stack: string[] = [];

  const visit = (node: string): string[] | null => {
    state.set(node, "visiting");
    stack.push(node);
    const next = [...(dependentsById.get(node) ?? [])]
      .filter((id) => remainingStepIds.has(id))
      .sort(compareCodePoints);
    for (const neighbour of next) {
      const s = state.get(neighbour);
      if (s === "visiting") {
        return stack.slice(stack.indexOf(neighbour));
      }
      if (s === undefined) {
        const found = visit(neighbour);
        if (found) {
          return found;
        }
      }
    }
    stack.pop();
    state.set(node, "visited");
    return null;
  };

  for (const start of [...remainingStepIds].sort(compareCodePoints)) {
    if (state.has(start)) {
      continue;
    }
    const cycle = visit(start);
    if (cycle && cycle.length > 0) {
      let minIndex = 0;
      cycle.forEach((id, index) => {
        if (compareCodePoints(id, cycle[minIndex]!) < 0) {
          minIndex = index;
        }
      });
      const rotated = [...cycle.slice(minIndex), ...cycle.slice(0, minIndex)];
      return [...rotated, rotated[0]!];
    }
  }
  // Unreachable for a graph that failed Kahn's algorithm, but keep a deterministic fallback.
  const fallback = [...remainingStepIds].sort(compareCodePoints);
  return fallback.length > 0 ? [...fallback, fallback[0]!] : [];
}

/**
 * Deterministic Kahn's algorithm with a priority-ordered ready queue.
 * - Same graph ⇒ identical order, regardless of input order of steps or dependency arrays.
 * - Dependencies always precede dependents.
 * - Cycles throw `CIRCULAR_DEPENDENCY_DETECTED`; no partial order is ever returned.
 * Also computes longest-path depth per step and groups steps into parallel layers.
 */
export function sortDagDeterministically(
  pipelineId: PipelineId,
  stepsById: ReadonlyMap<string, WorkflowStepDefinition>,
  dependentsById: ReadonlyMap<string, readonly string[]>
): DeterministicSortResult {
  const inDegree = new Map<string, number>();
  const depthByStepId = new Map<string, number>();
  const ready: WorkflowStepDefinition[] = [];

  for (const [stepId, step] of stepsById) {
    inDegree.set(stepId, step.dependencies.length);
    if (step.dependencies.length === 0) {
      depthByStepId.set(stepId, 0);
      insertSorted(ready, step);
    }
  }

  const topologicalOrder: string[] = [];
  while (ready.length > 0) {
    const current = ready.shift()!;
    topologicalOrder.push(current.stepId);
    const currentDepth = depthByStepId.get(current.stepId) ?? 0;

    for (const dependentId of dependentsById.get(current.stepId) ?? []) {
      if ((depthByStepId.get(dependentId) ?? -1) < currentDepth + 1) {
        depthByStepId.set(dependentId, currentDepth + 1);
      }
      const remaining = (inDegree.get(dependentId) ?? 0) - 1;
      inDegree.set(dependentId, remaining);
      if (remaining === 0) {
        insertSorted(ready, stepsById.get(dependentId)!);
      }
    }
  }

  if (topologicalOrder.length !== stepsById.size) {
    const processed = new Set(topologicalOrder);
    const remainingIds = new Set([...stepsById.keys()].filter((id) => !processed.has(id)));
    throw circularDependencyError(pipelineId, findDeterministicCyclePath(remainingIds, dependentsById));
  }

  const maxDepth = Math.max(0, ...depthByStepId.values());
  const layers: string[][] = Array.from({ length: maxDepth + 1 }, () => []);
  for (const stepId of topologicalOrder) {
    layers[depthByStepId.get(stepId) ?? 0]!.push(stepId);
  }
  for (const layer of layers) {
    layer.sort((a, b) => compareStepPriority(stepsById.get(a)!, stepsById.get(b)!));
  }

  return { topologicalOrder, executionLayers: layers, depthByStepId };
}

