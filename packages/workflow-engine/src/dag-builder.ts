import type {
  DagEdge,
  DagNode,
  PipelineId,
  ValidatedWorkflowDag,
  WorkflowStepDefinition
} from "@launchflow/core";
import { compareCodePoints } from "@launchflow/executor";
import { assertDependencyStageOrder } from "@launchflow/lifecycle";
import {
  duplicateStepIdError,
  emptyWorkflowStepsError,
  missingDependencyError,
  selfDependencyError
} from "./errors.js";
import { validateWorkflowStep } from "./step-validator.js";
import { sortDagDeterministically } from "./topological-sort.js";

export interface BuildWorkflowDagOptions {
  /** Additional literal secret values that must never appear in any step. */
  readonly customSecrets?: readonly string[];
}

function rawDependencies(candidate: unknown): readonly unknown[] {
  if (candidate !== null && typeof candidate === "object" && "dependencies" in candidate) {
    const deps = (candidate as { dependencies?: unknown }).dependencies;
    return Array.isArray(deps) ? deps : [];
  }
  return [];
}

/**
 * Converts raw pipeline steps into a validated, immutable, acyclic DAG.
 * Pure and read-only: no step is ever executed.
 *
 * Validation order (first failure wins, deterministic):
 * 1. non-empty step list
 * 2. per-step secret scan, schema/normalization, pipeline isolation, lifecycle rules
 * 3. unique stepIds
 * 4. self-dependencies, then missing dependencies
 * 5. dependency stage ordering
 * 6. cycle detection + deterministic topological sort
 */
export function buildWorkflowDag(
  pipelineId: PipelineId,
  rawSteps: readonly unknown[],
  options: BuildWorkflowDagOptions = {}
): ValidatedWorkflowDag {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    throw emptyWorkflowStepsError(pipelineId);
  }

  const customSecrets = options.customSecrets ?? [];
  const stepsById = new Map<string, WorkflowStepDefinition>();
  const indexById = new Map<string, number>();

  rawSteps.forEach((candidate, index) => {
    const step = validateWorkflowStep(pipelineId, candidate, customSecrets);
    const previousIndex = indexById.get(step.stepId);
    if (previousIndex !== undefined) {
      throw duplicateStepIdError(pipelineId, step.stepId, previousIndex, index);
    }
    // Self-dependency check runs against the raw list so it is reported before anything else.
    if (rawDependencies(candidate).includes(step.stepId)) {
      throw selfDependencyError(pipelineId, step.stepId);
    }
    indexById.set(step.stepId, index);
    stepsById.set(step.stepId, step);
  });

  const sortedIds = [...stepsById.keys()].sort(compareCodePoints);
  for (const stepId of sortedIds) {
    const step = stepsById.get(stepId)!;
    for (const dependencyId of step.dependencies) {
      const dependency = stepsById.get(dependencyId);
      if (!dependency) {
        throw missingDependencyError(pipelineId, stepId, dependencyId);
      }
      assertDependencyStageOrder(step, dependency);
    }
  }

  const dependentsMutable = new Map<string, string[]>(sortedIds.map((id) => [id, []]));
  const edges: DagEdge[] = [];
  for (const stepId of sortedIds) {
    for (const dependencyId of stepsById.get(stepId)!.dependencies) {
      dependentsMutable.get(dependencyId)!.push(stepId);
      edges.push({ fromStepId: dependencyId, toStepId: stepId });
    }
  }
  for (const list of dependentsMutable.values()) {
    list.sort(compareCodePoints);
  }
  edges.sort(
    (a, b) => compareCodePoints(a.fromStepId, b.fromStepId) || compareCodePoints(a.toStepId, b.toStepId)
  );

  const { topologicalOrder, executionLayers, depthByStepId } = sortDagDeterministically(
    pipelineId,
    stepsById,
    dependentsMutable
  );

  const nodesById: Record<string, DagNode> = {};
  for (const stepId of topologicalOrder) {
    const step = stepsById.get(stepId)!;
    const dependents = dependentsMutable.get(stepId) ?? [];
    nodesById[stepId] = Object.freeze({
      stepId,
      step,
      dependencies: step.dependencies,
      dependents: [...dependents],
      inDegree: step.dependencies.length,
      outDegree: dependents.length,
      depth: depthByStepId.get(stepId) ?? 0
    });
  }

  return Object.freeze({
    pipelineId,
    nodeCount: stepsById.size,
    edgeCount: edges.length,
    rootStepIds: topologicalOrder.filter((id) => stepsById.get(id)!.dependencies.length === 0),
    terminalStepIds: topologicalOrder.filter((id) => (dependentsMutable.get(id) ?? []).length === 0),
    nodesById: Object.freeze(nodesById),
    edges,
    topologicalOrder,
    executionLayers
  });
}

