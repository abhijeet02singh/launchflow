import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "@launchflow/cli";
import {
  WorkflowPlanError,
  type WorkflowStepDefinitionInput,
  type WorkspaceExecutionPlanBundle
} from "@launchflow/core";
import {
  DEFAULT_RETRY_POLICY,
  DEFAULT_STEP_TIMEOUT_MS,
  compareCodePoints,
  normalizeStepDefinition
} from "@launchflow/executor";
import {
  STAGE_ORDER_INDEX,
  assertStepBelongsToPipeline,
  assertStepLifecycleRules,
  buildAndroidWorkflowSteps,
  buildWebWorkflowSteps,
  type AndroidPipelineStepInput,
  type WebPipelineStepInput
} from "@launchflow/lifecycle";
import { runSetupWizard } from "@launchflow/setup-engine";
import {
  buildWorkflowDag,
  canonicalJsonStringify,
  computeWorkflowPlanHash,
  createPipelineExecutionPlan,
  createWorkspaceExecutionPlans,
  createWorkspaceExecutionPlansFromSetupPlan,
  verifyWorkflowExecutionPlan,
  type PlanContext
} from "@launchflow/workflow-engine";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

function step(
  overrides: Partial<WorkflowStepDefinitionInput> & Pick<WorkflowStepDefinitionInput, "stepId">
): WorkflowStepDefinitionInput {
  return {
    name: `Step ${overrides.stepId}`,
    description: `Description for ${overrides.stepId}`,
    pipelineId: "web",
    stage: "validate",
    executorType: "internal-check",
    dependencies: [],
    permissionLevel: "read-only",
    idempotency: "idempotent",
    ...overrides
  };
}

function expectPlanError(fn: () => unknown, code: string): WorkflowPlanError {
  try {
    fn();
  } catch (err: unknown) {
    expect(err).toBeInstanceOf(WorkflowPlanError);
    const planErr = err as WorkflowPlanError;
    expect(planErr.code).toBe(code);
    return planErr;
  }
  throw new Error(`Expected WorkflowPlanError with code ${code}, but nothing was thrown.`);
}

// ---------------------------------------------------------------------------
// Substep 2 — @launchflow/executor declarative contracts
// ---------------------------------------------------------------------------

describe("Phase 5.1 — @launchflow/executor step contracts", () => {
  it("normalizes optional fields to canonical defaults and sorts set-like arrays", () => {
    const normalized = normalizeStepDefinition(
      step({
        stepId: "web-lint",
        executorType: "package-script",
        dependencies: ["web-b", "web-a", "web-b"],
        requiredEnvVarNames: ["ZED_VAR", "ALPHA_VAR"],
        workingDirectory: "apps\\site\\",
        inputs: [
          { name: "zeta", kind: "file", valueOrPath: "./b.txt", required: true },
          { name: "alpha", kind: "directory", valueOrPath: "src", required: false }
        ]
      })
    );

    expect(normalized.timeoutMs).toBe(DEFAULT_STEP_TIMEOUT_MS);
    expect(normalized.retryPolicy).toEqual(DEFAULT_RETRY_POLICY);
    expect(normalized.commandSpec).toBeNull();
    expect(normalized.outputs).toEqual([]);
    expect(normalized.dependencies).toEqual(["web-a", "web-b"]);
    expect(normalized.requiredEnvVarNames).toEqual(["ALPHA_VAR", "ZED_VAR"]);
    expect(normalized.workingDirectory).toBe("apps/site");
    expect(normalized.inputs.map((i) => i.name)).toEqual(["alpha", "zeta"]);
    expect(normalized.inputs[1]?.valueOrPath).toBe("b.txt");
    expect(normalized.stageOrderIndex).toBe(3);
  });

  it("forces non-idempotent steps to maxAttempts = 1 with no override", () => {
    const err = expectPlanError(
      () =>
        normalizeStepDefinition(
          step({
            stepId: "web-deploy",
            stage: "publish",
            executorType: "provider-cli",
            permissionLevel: "external-actions",
            idempotency: "non-idempotent",
            retryPolicy: { maxAttempts: 3, backoffStrategy: "fixed", initialDelayMs: 1000, maxDelayMs: 1000 }
          })
        ),
      "INVALID_STEP_CONFIGURATION"
    );
    expect(err.details.stepId).toBe("web-deploy");
    expect(err.details.field).toBe("retryPolicy.maxAttempts");

    // Unknown "override" style keys are rejected by the strict schema.
    expectPlanError(
      () =>
        normalizeStepDefinition({
          ...step({
            stepId: "web-deploy",
            stage: "publish",
            executorType: "provider-cli",
            permissionLevel: "external-actions",
            idempotency: "non-idempotent"
          }),
          retryPolicy: { maxAttempts: 2, allowNonIdempotentRetry: true }
        }),
      "INVALID_STEP_CONFIGURATION"
    );

    const ok = normalizeStepDefinition(
      step({
        stepId: "web-deploy",
        stage: "publish",
        executorType: "provider-cli",
        permissionLevel: "external-actions",
        idempotency: "non-idempotent"
      })
    );
    expect(ok.retryPolicy.maxAttempts).toBe(1);

    const retryable = normalizeStepDefinition(
      step({
        stepId: "web-test",
        stage: "test",
        executorType: "package-script",
        retryPolicy: { maxAttempts: 3, backoffStrategy: "exponential", initialDelayMs: 500, maxDelayMs: 4000 }
      })
    );
    expect(retryable.retryPolicy.maxAttempts).toBe(3);
  });

  it("rejects invalid step configuration with the affected step and field", () => {
    expect(
      expectPlanError(() => normalizeStepDefinition(step({ stepId: "Bad_ID" })), "INVALID_STEP_CONFIGURATION")
        .details.field
    ).toBe("stepId");
    expect(
      expectPlanError(
        () => normalizeStepDefinition(step({ stepId: "web-x", timeoutMs: 10 })),
        "INVALID_STEP_CONFIGURATION"
      ).details.field
    ).toBe("timeoutMs");
    expect(
      expectPlanError(
        () => normalizeStepDefinition(step({ stepId: "web-x", executorType: "provider-cli" })),
        "INVALID_STEP_CONFIGURATION"
      ).details.field
    ).toBe("permissionLevel");
    expect(
      expectPlanError(
        () => normalizeStepDefinition(step({ stepId: "web-x", workingDirectory: "../outside" })),
        "INVALID_STEP_CONFIGURATION"
      ).details.field
    ).toBe("workingDirectory");
    expect(
      expectPlanError(
        () =>
          normalizeStepDefinition(
            step({ stepId: "web-x", executorType: "package-script", commandSpec: { executable: "pnpm", args: ["run", "a;rm -rf /"] } })
          ),
        "INVALID_STEP_CONFIGURATION"
      ).details.field
    ).toBe("commandSpec.args[1]");
    expect(
      expectPlanError(
        () => normalizeStepDefinition(step({ stepId: "web-x", requiredEnvVarNames: ["ghp_notAName"] })),
        "INVALID_STEP_CONFIGURATION"
      ).details.field
    ).toBe("requiredEnvVarNames.0");
    expectPlanError(
      () => normalizeStepDefinition({ ...step({ stepId: "web-x" }), dependsOn: ["web-y"] }),
      "INVALID_STEP_CONFIGURATION"
    );
  });

  it("compares strings by code point, independent of locale", () => {
    expect(["b", "B", "a", "A", "_"].sort(compareCodePoints)).toEqual(["A", "B", "_", "a", "b"]);
  });
});

// ---------------------------------------------------------------------------
// Substep 3 — @launchflow/lifecycle stage rules & isolated step generators
// ---------------------------------------------------------------------------

const FULL_WEB_INPUT: WebPipelineStepInput = {
  provider: "vercel",
  targetDirectory: ".",
  branches: ["main"],
  packageManager: "pnpm",
  lintScript: "lint",
  typecheckScript: "typecheck",
  testScript: "test",
  buildCommand: "pnpm run build",
  outputDirectory: "dist"
};

const FULL_ANDROID_INPUT: AndroidPipelineStepInput = {
  provider: "eas",
  targetDirectory: ".",
  buildProfile: "production",
  applicationId: "com.example.app",
  syncReleaseMetadata: true,
  publishToGitHubReleases: true
};

describe("Phase 5.1 — @launchflow/lifecycle stage catalog & pipeline step generators", () => {
  it("orders lifecycle stages deterministically", () => {
    expect(STAGE_ORDER_INDEX.prepare).toBe(0);
    expect(STAGE_ORDER_INDEX.validate).toBe(3);
    expect(STAGE_ORDER_INDEX.publish).toBe(8);
    expect(STAGE_ORDER_INDEX.finalize).toBe(9);
  });

  it("generates Web steps with no Android, EAS, or GitHub Release steps", () => {
    const steps = buildWebWorkflowSteps(FULL_WEB_INPUT).map((s) => normalizeStepDefinition(s));
    expect(steps.map((s) => s.stepId)).toEqual([
      "web-prepare-workspace",
      "web-validate-config",
      "web-lint",
      "web-typecheck",
      "web-test",
      "web-build",
      "web-deploy-vercel"
    ]);
    for (const s of steps) {
      expect(s.pipelineId).toBe("web");
      expect(s.executorType).not.toBe("github-release");
      expect(JSON.stringify(s)).not.toMatch(/\beas\b|android|apk/i);
      expect(() => assertStepBelongsToPipeline(s, "web")).not.toThrow();
      expect(() => assertStepLifecycleRules(s)).not.toThrow();
    }
    const deploy = steps.find((s) => s.stepId === "web-deploy-vercel")!;
    expect(deploy.idempotency).toBe("non-idempotent");
    expect(deploy.retryPolicy.maxAttempts).toBe(1);
    expect(deploy.requiredEnvVarNames).toEqual(["VERCEL_ORG_ID", "VERCEL_PROJECT_ID", "VERCEL_TOKEN"]);
  });

  it("generates Android steps with no Web deployment steps", () => {
    const steps = buildAndroidWorkflowSteps(FULL_ANDROID_INPUT).map((s) => normalizeStepDefinition(s));
    expect(steps.map((s) => s.stepId)).toEqual([
      "android-prepare-release",
      "android-validate-eas-config",
      "android-verify-version-state",
      "android-create-release-plan",
      "android-request-approval",
      "android-persist-release-intent",
      "android-bump-version",
      "android-eas-build-apk",
      "android-download-apk",
      "android-verify-apk-checksum",
      "android-create-github-release",
      "android-upload-release-assets",
      "android-verify-github-release",
      "android-sync-metadata",
      "android-release-complete"
    ]);
    for (const s of steps) {
      expect(s.pipelineId).toBe("android");
      expect(JSON.stringify(s)).not.toMatch(/vercel|netlify|railway|render/i);
      expect(() => assertStepBelongsToPipeline(s, "android")).not.toThrow();
      expect(() => assertStepLifecycleRules(s)).not.toThrow();
    }
    for (const s of steps.filter((x) => x.idempotency === "non-idempotent")) {
      expect(s.retryPolicy.maxAttempts).toBe(1);
    }
  });

  it("omits optional Web/Android steps when their inputs are absent", () => {
    const minimalWeb = buildWebWorkflowSteps({
      ...FULL_WEB_INPUT,
      provider: "netlify",
      lintScript: null,
      typecheckScript: null,
      testScript: null,
      buildCommand: null
    });
    expect(minimalWeb.map((s) => s.stepId)).toEqual([
      "web-prepare-workspace",
      "web-validate-config",
      "web-deploy-netlify"
    ]);
    expect(minimalWeb[2]?.dependencies).toEqual(["web-validate-config"]);

    const minimalAndroid = buildAndroidWorkflowSteps({
      ...FULL_ANDROID_INPUT,
      syncReleaseMetadata: false,
      publishToGitHubReleases: false
    });
    expect(minimalAndroid.map((s) => s.stepId)).not.toContain("android-sync-metadata");
    expect(minimalAndroid.map((s) => s.stepId)).not.toContain("android-create-github-release");
    expect(minimalAndroid.find((s) => s.stepId === "android-eas-build-apk")?.dependencies).toEqual([
      "android-bump-version"
    ]);
  });

  it("rejects cross-pipeline steps and external actions in early stages", () => {
    const androidStep = normalizeStepDefinition(
      step({
        stepId: "android-eas-build",
        pipelineId: "android",
        stage: "build",
        executorType: "provider-cli",
        permissionLevel: "external-actions",
        idempotency: "non-idempotent"
      })
    );
    expectPlanError(() => assertStepBelongsToPipeline(androidStep, "web"), "PIPELINE_BOUNDARY_VIOLATION");

    const sneakyEas = normalizeStepDefinition(
      step({
        stepId: "web-sneaky",
        stage: "build",
        executorType: "provider-cli",
        permissionLevel: "external-actions",
        idempotency: "non-idempotent",
        commandSpec: { executable: "npx", args: ["eas-cli", "build"] }
      })
    );
    expect(
      expectPlanError(() => assertStepBelongsToPipeline(sneakyEas, "web"), "PIPELINE_BOUNDARY_VIOLATION").details
        .stepId
    ).toBe("web-sneaky");

    const earlyExternal = normalizeStepDefinition(
      step({
        stepId: "web-early",
        stage: "validate",
        executorType: "provider-cli",
        permissionLevel: "external-actions",
        idempotency: "non-idempotent"
      })
    );
    expectPlanError(() => assertStepLifecycleRules(earlyExternal), "INVALID_STEP_CONFIGURATION");

    expectPlanError(
      () => buildAndroidWorkflowSteps({ ...FULL_ANDROID_INPUT, provider: "gradle" }),
      "INVALID_EXECUTION_PLAN"
    );
  });
});

// ---------------------------------------------------------------------------
// Substep 4 — @launchflow/workflow-engine DAG builder & deterministic sort
// ---------------------------------------------------------------------------

/** Deterministic Fisher–Yates shuffle with a seeded LCG (no Math.random). */
function seededShuffle<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let state = seed >>> 0;
  for (let i = out.length - 1; i > 0; i--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function diamondSteps(): WorkflowStepDefinitionInput[] {
  return [
    step({ stepId: "web-prepare", stage: "prepare" }),
    step({ stepId: "web-validate", stage: "validate", dependencies: ["web-prepare"] }),
    step({ stepId: "web-lint", stage: "validate", executorType: "package-script", dependencies: ["web-validate"] }),
    step({ stepId: "web-typecheck", stage: "validate", executorType: "package-script", dependencies: ["web-validate"] }),
    step({ stepId: "web-test", stage: "test", executorType: "package-script", dependencies: ["web-validate"] }),
    step({
      stepId: "web-build",
      stage: "build",
      executorType: "package-script",
      permissionLevel: "local-write",
      dependencies: ["web-test", "web-lint", "web-typecheck"]
    }),
    step({
      stepId: "web-deploy",
      stage: "publish",
      executorType: "provider-cli",
      permissionLevel: "external-actions",
      idempotency: "non-idempotent",
      dependencies: ["web-build"]
    })
  ];
}

describe("Phase 5.1 — @launchflow/workflow-engine DAG builder & deterministic topological sort", () => {
  it("builds a valid linear DAG", () => {
    const dag = buildWorkflowDag("web", [
      step({ stepId: "web-prepare", stage: "prepare" }),
      step({ stepId: "web-validate", stage: "validate", dependencies: ["web-prepare"] }),
      step({ stepId: "web-build", stage: "build", executorType: "package-script", permissionLevel: "local-write", dependencies: ["web-validate"] }),
      step({
        stepId: "web-deploy",
        stage: "publish",
        executorType: "provider-cli",
        permissionLevel: "external-actions",
        idempotency: "non-idempotent",
        dependencies: ["web-build"]
      })
    ]);
    expect(dag.nodeCount).toBe(4);
    expect(dag.edgeCount).toBe(3);
    expect(dag.topologicalOrder).toEqual(["web-prepare", "web-validate", "web-build", "web-deploy"]);
    expect(dag.executionLayers).toEqual([["web-prepare"], ["web-validate"], ["web-build"], ["web-deploy"]]);
    expect(dag.rootStepIds).toEqual(["web-prepare"]);
    expect(dag.terminalStepIds).toEqual(["web-deploy"]);
  });

  it("builds a valid parallel (diamond) DAG with deterministic layers", () => {
    const dag = buildWorkflowDag("web", diamondSteps());
    expect(dag.executionLayers).toEqual([
      ["web-prepare"],
      ["web-validate"],
      ["web-lint", "web-typecheck", "web-test"],
      ["web-build"],
      ["web-deploy"]
    ]);
    expect(dag.nodesById["web-build"]?.dependencies).toEqual(["web-lint", "web-test", "web-typecheck"]);
    expect(dag.nodesById["web-validate"]?.dependents).toEqual(["web-lint", "web-test", "web-typecheck"]);
    expect(dag.nodesById["web-build"]?.depth).toBe(3);
    expect(dag.nodesById["web-build"]?.inDegree).toBe(3);
    const pos = (id: string) => dag.topologicalOrder.indexOf(id);
    for (const edge of dag.edges) {
      expect(pos(edge.fromStepId)).toBeLessThan(pos(edge.toStepId));
    }
  });

  it("orders multiple independent roots by (stage, stepId) tie-breaking", () => {
    const dag = buildWorkflowDag("web", [
      step({ stepId: "web-zeta", stage: "validate" }),
      step({ stepId: "web-alpha", stage: "validate" }),
      step({ stepId: "web-omega", stage: "prepare" }),
      step({ stepId: "web-beta", stage: "test", dependencies: ["web-alpha"] })
    ]);
    expect(dag.rootStepIds).toEqual(["web-omega", "web-alpha", "web-zeta"]);
    expect(dag.executionLayers[0]).toEqual(["web-omega", "web-alpha", "web-zeta"]);
    expect(dag.topologicalOrder).toEqual(["web-omega", "web-alpha", "web-zeta", "web-beta"]);
  });

  it("rejects duplicate step IDs", () => {
    const err = expectPlanError(
      () => buildWorkflowDag("web", [step({ stepId: "web-build" }), step({ stepId: "web-build" })]),
      "DUPLICATE_STEP_ID"
    );
    expect(err.details).toMatchObject({ pipelineId: "web", stepId: "web-build" });
    expect(err.message).toContain("web-build");
  });

  it("rejects missing dependencies naming the step and dependency", () => {
    const err = expectPlanError(
      () =>
        buildWorkflowDag("web", [
          step({ stepId: "web-prepare", stage: "prepare" }),
          step({ stepId: "web-deploy", dependencies: ["web-prepare", "web-nonexistent-step"] })
        ]),
      "MISSING_STEP_DEPENDENCY"
    );
    expect(err.details).toMatchObject({ stepId: "web-deploy", dependencyId: "web-nonexistent-step" });
  });

  it("rejects self-dependencies", () => {
    const err = expectPlanError(
      () => buildWorkflowDag("web", [step({ stepId: "web-build", dependencies: ["web-build"] })]),
      "SELF_DEPENDENCY_DETECTED"
    );
    expect(err.details).toMatchObject({ stepId: "web-build", dependencyId: "web-build" });
  });

  it("rejects 2-node and 4-node cycles with a deterministic cycle path", () => {
    const two = expectPlanError(
      () =>
        buildWorkflowDag("web", [
          step({ stepId: "web-b", dependencies: ["web-a"] }),
          step({ stepId: "web-a", dependencies: ["web-b"] })
        ]),
      "CIRCULAR_DEPENDENCY_DETECTED"
    );
    expect(two.details.cyclePath).toEqual(["web-a", "web-b", "web-a"]);

    const fourSteps = [
      step({ stepId: "web-a" }),
      step({ stepId: "web-b", dependencies: ["web-a", "web-d"] }),
      step({ stepId: "web-c", dependencies: ["web-b"] }),
      step({ stepId: "web-d", dependencies: ["web-c"] })
    ];
    for (let seed = 1; seed <= 5; seed++) {
      const four = expectPlanError(
        () => buildWorkflowDag("web", seededShuffle(fourSteps, seed)),
        "CIRCULAR_DEPENDENCY_DETECTED"
      );
      expect(four.details.cyclePath).toEqual(["web-b", "web-c", "web-d", "web-b"]);
      expect(four.message).toContain("web-b -> web-c -> web-d -> web-b");
    }
  });

  it("produces identical order across 20 shuffled permutations of steps and dependencies", () => {
    const baseline = buildWorkflowDag("web", diamondSteps());
    for (let seed = 1; seed <= 20; seed++) {
      const shuffled = seededShuffle(diamondSteps(), seed).map((s) => ({
        ...s,
        dependencies: seededShuffle(s.dependencies, seed * 31)
      }));
      const dag = buildWorkflowDag("web", shuffled);
      expect(dag.topologicalOrder).toEqual(baseline.topologicalOrder);
      expect(dag.executionLayers).toEqual(baseline.executionLayers);
      expect(dag.edges).toEqual(baseline.edges);
      expect(JSON.stringify(dag)).toBe(JSON.stringify(baseline));
    }
  });

  it("rejects empty step lists, cross-pipeline steps, and dependencies on later stages", () => {
    expectPlanError(() => buildWorkflowDag("web", []), "EMPTY_WORKFLOW_STEPS");
    expectPlanError(
      () => buildWorkflowDag("web", [step({ stepId: "android-x", pipelineId: "android" })]),
      "PIPELINE_BOUNDARY_VIOLATION"
    );
    const err = expectPlanError(
      () =>
        buildWorkflowDag("web", [
          step({ stepId: "web-test", stage: "test" }),
          step({ stepId: "web-validate", stage: "validate", dependencies: ["web-test"] })
        ]),
      "INVALID_STEP_CONFIGURATION"
    );
    expect(err.details).toMatchObject({ stepId: "web-validate", dependencyId: "web-test" });
  });
});

// ---------------------------------------------------------------------------
// Substep 5 — plan hashing, Web/Android separation, secrets, plan verification, CLI
// ---------------------------------------------------------------------------

const CTX: PlanContext = { projectName: "omni-app", canonicalProjectRoot: "/workspace/omni-app" };

function diamondPlan(steps: readonly WorkflowStepDefinitionInput[] = diamondSteps(), context: PlanContext = CTX) {
  return createPipelineExecutionPlan(
    {
      pipelineId: "web",
      provider: "vercel",
      targetDirectory: ".",
      trigger: { pipelineId: "web", triggerType: "branch-push-or-manual", branches: ["main"] },
      steps
    },
    context
  );
}

/** Rebuilds an object with keys inserted in reverse order (recursively). */
function reverseKeys<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((v) => reverseKeys(v)) as unknown as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).reverse()) {
      out[key] = reverseKeys((value as Record<string, unknown>)[key]);
    }
    return out as T;
  }
  return value;
}

describe("Phase 5.1 — plan hashing, pipeline separation, secrets & CLI", () => {
  it("produces a stable 64-char planHash independent of key order and omitted defaults", () => {
    const a = diamondPlan();
    const explicitDefaults = diamondSteps().map((s) => ({
      ...s,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      retryPolicy: { ...DEFAULT_RETRY_POLICY },
      workingDirectory: ".",
      commandSpec: null,
      requiredEnvVarNames: [],
      inputs: [],
      outputs: []
    }));
    const b = diamondPlan(reverseKeys(explicitDefaults));
    expect(a.planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(b.planHash).toBe(a.planHash);
    expect(diamondPlan(seededShuffle(diamondSteps(), 7)).planHash).toBe(a.planHash);
    expect(canonicalJsonStringify({ b: 1, a: { d: 2, c: undefined } })).toBe('{"a":{"d":2},"b":1}');
  });

  it("excludes planHash from its own payload", () => {
    const plan = diamondPlan();
    expect(computeWorkflowPlanHash(plan)).toBe(plan.planHash);
    expect(computeWorkflowPlanHash({ ...plan, planHash: "tampered" })).toBe(plan.planHash);
    expect(() => verifyWorkflowExecutionPlan(plan)).not.toThrow();
  });

  it("changes planHash after every meaningful step or plan modification", () => {
    const baseline = diamondPlan().planHash;
    const mutate = (id: string, patch: Partial<WorkflowStepDefinitionInput>) =>
      diamondSteps().map((s) => (s.stepId === id ? { ...s, ...patch } : s));

    const variants = [
      diamondPlan(mutate("web-test", { timeoutMs: 120_000 })),
      diamondPlan(mutate("web-test", { retryPolicy: { maxAttempts: 2, backoffStrategy: "fixed", initialDelayMs: 100, maxDelayMs: 100 } })),
      diamondPlan(mutate("web-lint", { commandSpec: { executable: "pnpm", args: ["run", "lint"] } })),
      diamondPlan(mutate("web-lint", { commandSpec: { executable: "pnpm", args: ["lint", "run"] } })),
      diamondPlan(mutate("web-build", { dependencies: ["web-test", "web-lint"] })),
      diamondPlan(mutate("web-build", { permissionLevel: "external-actions" })),
      diamondPlan(mutate("web-build", { idempotency: "conditionally-idempotent" })),
      diamondPlan(mutate("web-deploy", { description: "Deploy differently" })),
      diamondPlan(mutate("web-deploy", { requiredEnvVarNames: ["VERCEL_TOKEN"] })),
      createPipelineExecutionPlan(
        {
          pipelineId: "web",
          provider: "vercel",
          targetDirectory: "apps/site",
          trigger: { pipelineId: "web", triggerType: "branch-push-or-manual", branches: ["main"] },
          steps: diamondSteps()
        },
        CTX
      ),
      diamondPlan(diamondSteps(), { ...CTX, projectName: "other-app" })
    ].map((p) => p.planHash);

    for (const hash of variants) {
      expect(hash).not.toBe(baseline);
    }
    expect(new Set(variants).size).toBe(variants.length);
  });

  it("detects tampered plans as INVALID_EXECUTION_PLAN", () => {
    const plan = diamondPlan();
    const tampered = { ...plan, provider: "netlify" };
    expectPlanError(() => verifyWorkflowExecutionPlan(tampered), "INVALID_EXECUTION_PLAN");

    const reordered = { ...plan, orderedSteps: [...plan.orderedSteps].reverse() };
    expectPlanError(
      () => verifyWorkflowExecutionPlan({ ...reordered, planHash: computeWorkflowPlanHash(reordered) }),
      "INVALID_EXECUTION_PLAN"
    );
  });

  it("keeps Web and Android as two independent DAGs for target `both`", () => {
    const bundle = createWorkspaceExecutionPlans(
      { target: "both", web: FULL_WEB_INPUT, android: FULL_ANDROID_INPUT },
      CTX
    );
    const web = bundle.webPlan!;
    const android = bundle.androidPlan!;
    expect(web.pipelineId).toBe("web");
    expect(android.pipelineId).toBe("android");
    expect(web.planHash).not.toBe(android.planHash);
    expect(web.trigger).toEqual({ pipelineId: "web", triggerType: "branch-push-or-manual", branches: ["main"] });
    expect(android.trigger).toEqual({ pipelineId: "android", triggerType: "explicit-release-only", manualOnly: true });

    expect(web.orderedSteps.every((s) => s.pipelineId === "web" && s.stepId.startsWith("web-"))).toBe(true);
    expect(android.orderedSteps.every((s) => s.pipelineId === "android" && s.stepId.startsWith("android-"))).toBe(true);
    for (const edge of web.dag.edges) {
      expect(edge.fromStepId.startsWith("web-") && edge.toStepId.startsWith("web-")).toBe(true);
    }
    for (const edge of android.dag.edges) {
      expect(edge.fromStepId.startsWith("android-") && edge.toStepId.startsWith("android-")).toBe(true);
    }
    expect(JSON.stringify(web)).not.toMatch(/android|\beas\b|apk|github-release/i);
    expect(JSON.stringify(android)).not.toMatch(/vercel|netlify|railway|render/i);

    // Independence: each pipeline's plan is byte-identical whether planned alone or with `both`.
    expect(createWorkspaceExecutionPlans({ target: "web", web: FULL_WEB_INPUT, android: FULL_ANDROID_INPUT }, CTX).webPlan?.planHash).toBe(web.planHash);
    expect(createWorkspaceExecutionPlans({ target: "android", android: FULL_ANDROID_INPUT }, CTX).androidPlan?.planHash).toBe(android.planHash);
    expect(createWorkspaceExecutionPlans({ target: "web", web: FULL_WEB_INPUT, android: FULL_ANDROID_INPUT }, CTX).androidPlan).toBeNull();

    // Linear Android chain; Web has a parallel validation layer.
    expect(android.dag.executionLayers.every((layer) => layer.length === 1)).toBe(true);
    expect(web.dag.executionLayers[2]).toEqual(["web-lint", "web-typecheck", "web-test"]);
    expect(web.highestPermissionRequired).toBe("external-actions");
  });

  it("rejects invalid targets, missing pipelines, and cross-pipeline steps", () => {
    expect(
      expectPlanError(() => createWorkspaceExecutionPlans({ target: "ios" }, CTX), "INVALID_PIPELINE_TARGET").details
        .target
    ).toBe("ios");
    expectPlanError(
      () => createWorkspaceExecutionPlans({ target: "both", web: FULL_WEB_INPUT }, CTX),
      "INVALID_EXECUTION_PLAN"
    );
    expectPlanError(
      () =>
        createPipelineExecutionPlan(
          {
            pipelineId: "web",
            provider: "vercel",
            targetDirectory: ".",
            trigger: { pipelineId: "android", triggerType: "explicit-release-only", manualOnly: true },
            steps: diamondSteps()
          },
          CTX
        ),
      "INVALID_EXECUTION_PLAN"
    );
    const injected = [
      ...diamondSteps(),
      step({
        stepId: "android-eas-build-apk",
        pipelineId: "android",
        stage: "build",
        executorType: "provider-cli",
        permissionLevel: "external-actions",
        idempotency: "non-idempotent"
      })
    ];
    expect(
      expectPlanError(() => diamondPlan(injected), "PIPELINE_BOUNDARY_VIOLATION").details.stepId
    ).toBe("android-eas-build-apk");
  });

  it("never includes secret values in plans and rejects injected secrets without echoing them", () => {
    const envValue = "super-secret-vercel-value-123";
    const environment = { VERCEL_TOKEN: envValue, EXPO_TOKEN: "expo-secret-value-456" };
    const bundle = createWorkspaceExecutionPlans(
      { target: "both", web: FULL_WEB_INPUT, android: FULL_ANDROID_INPUT },
      { ...CTX, environment }
    );
    const serialized = JSON.stringify(bundle);
    expect(serialized).toContain("VERCEL_TOKEN");
    expect(serialized).toContain("EXPO_TOKEN");
    expect(serialized).not.toContain(envValue);
    expect(serialized).not.toContain("expo-secret-value-456");

    const ghToken = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4";
    const cases: Array<[WorkflowStepDefinitionInput[], PlanContext, string]> = [
      [diamondSteps().map((s) => (s.stepId === "web-lint" ? { ...s, description: `uses ${ghToken}` } : s)), CTX, ghToken],
      [
        diamondSteps().map((s) =>
          s.stepId === "web-lint" ? { ...s, commandSpec: { executable: "pnpm", args: ["run", "lint", "Bearer abcdefgh12345678"] } } : s
        ),
        CTX,
        "abcdefgh12345678"
      ],
      [
        diamondSteps().map((s) =>
          s.stepId === "web-deploy" ? { ...s, requiredEnvVarNames: ["VERCEL_TOKEN"], description: `deploy with ${envValue}` } : s
        ),
        { ...CTX, environment },
        envValue
      ],
      [
        diamondSteps().map((s) => (s.stepId === "web-test" ? { ...s, description: "pass my-registered-secret" } : s)),
        { ...CTX, customSecrets: ["my-registered-secret"] },
        "my-registered-secret"
      ]
    ];
    for (const [steps, context, secret] of cases) {
      const err = expectPlanError(() => diamondPlan(steps, context), "SECRET_VALUE_IN_PLAN_FORBIDDEN");
      expect(err.message).not.toContain(secret);
      expect(JSON.stringify(err.details)).not.toContain(secret);
      expect(err.details.stepId).toBeDefined();
    }
  });

  it("plans from an approved Phase 3 SetupPlan", async () => {
    const dir = createTempDir("p51-setup-");
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "omni-platform",
        version: "1.0.0",
        scripts: { build: "vite build", lint: "eslint .", test: "vitest run" },
        dependencies: { expo: "~52.0.0", react: "^18.3.0", "react-native": "0.76.0", vite: "^5.4.0" }
      })
    );
    fs.writeFileSync(
      path.join(dir, "app.json"),
      JSON.stringify({ expo: { name: "Omni", version: "1.0.0", android: { package: "com.omni.app", versionCode: 3 } } })
    );
    const setupPlan = await runSetupWizard({
      cwd: dir,
      targetArg: "both",
      webProvider: "vercel",
      androidProvider: "eas",
      nonInteractive: true
    });
    const first = createWorkspaceExecutionPlansFromSetupPlan(setupPlan, CTX);
    const second = createWorkspaceExecutionPlansFromSetupPlan(setupPlan, CTX);
    expect(first.selectedTarget).toBe("both");
    expect(first.webPlan?.pipelineId).toBe("web");
    expect(first.androidPlan?.pipelineId).toBe("android");
    expect(second.bundleHash).toBe(first.bundleHash);
  });

  it("runs `launchflow plan` read-only from launchflow.yml without modifying files", async () => {
    const dir = createTempDir("p51-cli-");
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "cli-site", version: "1.0.0", scripts: { build: "vite build", lint: "eslint ." }, dependencies: { vite: "^5.0.0" } })
    );
    fs.writeFileSync(
      path.join(dir, "launchflow.yml"),
      [
        "name: cli-site",
        "project:",
        "  type: web",
        "  framework: vite",
        "  packageManager: npm",
        "triggers:",
        "  ci: [push]",
        "  web:",
        "    branches: [main]",
        "  android:",
        "    manual: true",
        "web:",
        "  enabled: true",
        "  provider: netlify",
        "  targetDirectory: .",
        "  build:",
        "    command: npm run build",
        "    output: dist",
        "android:",
        "  enabled: true",
        "  provider: eas",
        "  platform: android",
        "  targetDirectory: .",
        "  profile: production",
        "  artifact: apk",
        ""
      ].join("\n")
    );
    const before = fs.readdirSync(dir).sort();

    const human = await runCli(["plan"], { cwd: dir });
    expect(human.exitCode).toBe(0);
    expect(human.result?.implemented).toBe(true);
    expect(human.result?.permissionLevel).toBe("read-only");
    expect(human.stdout).toContain("web-deploy-netlify");
    expect(human.stdout).toContain("android-eas-build-apk");

    const json = await runCli(["--json", "plan", "web"], { cwd: dir });
    expect(json.exitCode).toBe(0);
    const bundle = JSON.parse(json.stdout) as WorkspaceExecutionPlanBundle;
    expect(bundle.selectedTarget).toBe("web");
    expect(bundle.androidPlan).toBeNull();
    expect(bundle.webPlan?.orderedSteps.map((s) => s.stepId)).toEqual([
      "web-prepare-workspace",
      "web-validate-config",
      "web-lint",
      "web-build",
      "web-deploy-netlify"
    ]);
    const again = JSON.parse((await runCli(["--json", "plan", "web"], { cwd: dir })).stdout) as WorkspaceExecutionPlanBundle;
    expect(again.bundleHash).toBe(bundle.bundleHash);

    const invalid = await runCli(["plan", "ios"], { cwd: dir });
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stderr).toContain("INVALID_PIPELINE_TARGET");

    expect(fs.readdirSync(dir).sort()).toEqual(before);
  });
});
