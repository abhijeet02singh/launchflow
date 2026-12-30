import type {
  PackageManagerName,
  StepCommandSpec,
  WebProvider,
  WebSetupPipelinePlan,
  WorkflowStepDefinitionInput
} from "@launchflow/core";

/**
 * Normalized Web (Pipeline A) planning input. Contains no Android concepts.
 */
export interface WebPipelineStepInput {
  readonly provider: WebProvider;
  readonly targetDirectory: string;
  readonly branches: readonly string[];
  readonly packageManager: PackageManagerName;
  readonly lintScript: string | null;
  readonly typecheckScript: string | null;
  readonly testScript: string | null;
  readonly buildCommand: string | null;
  readonly outputDirectory: string | null;
}

interface ProviderDeploySpec {
  readonly displayName: string;
  readonly commandSpec: StepCommandSpec | null;
  readonly requiredEnvVarNames: readonly string[];
}

function resolveRunner(packageManager: PackageManagerName): string {
  return packageManager === "unknown" ? "npm" : packageManager;
}

function splitCommand(command: string): StepCommandSpec {
  const tokens = command.trim().split(/\s+/).filter((t) => t.length > 0);
  const [executable, ...args] = tokens;
  return { executable: executable ?? "", args };
}

function webDeploySpec(input: WebPipelineStepInput): ProviderDeploySpec {
  switch (input.provider) {
    case "vercel":
      return {
        displayName: "Vercel",
        commandSpec: { executable: "vercel", args: ["deploy", "--prod", "--yes"] },
        requiredEnvVarNames: ["VERCEL_ORG_ID", "VERCEL_PROJECT_ID", "VERCEL_TOKEN"]
      };
    case "netlify":
      return {
        displayName: "Netlify",
        commandSpec: {
          executable: "netlify",
          args: [
            "deploy",
            "--prod",
            ...(input.outputDirectory ? ["--dir", input.outputDirectory] : [])
          ]
        },
        requiredEnvVarNames: ["NETLIFY_AUTH_TOKEN", "NETLIFY_SITE_ID"]
      };
    case "railway":
      return {
        displayName: "Railway",
        commandSpec: { executable: "railway", args: ["up", "--detach"] },
        requiredEnvVarNames: ["RAILWAY_TOKEN"]
      };
    case "render":
      return {
        displayName: "Render",
        commandSpec: null,
        requiredEnvVarNames: ["RENDER_DEPLOY_HOOK_URL"]
      };
    case "custom-github-actions":
      return {
        displayName: "Custom GitHub Actions Workflow",
        commandSpec: null,
        requiredEnvVarNames: ["DEPLOY_WEBHOOK_OR_TOKEN"]
      };
  }
}

/**
 * Builds the declarative Web pipeline step list (branch-push / manual trigger).
 * Pure function: never inspects the filesystem and never executes anything.
 * Never emits Android, EAS, or GitHub Release steps.
 */
export function buildWebWorkflowSteps(input: WebPipelineStepInput): WorkflowStepDefinitionInput[] {
  const runner = resolveRunner(input.packageManager);
  const workingDirectory = input.targetDirectory || ".";
  const steps: WorkflowStepDefinitionInput[] = [];

  steps.push({
    stepId: "web-prepare-workspace",
    name: "Prepare Web workspace",
    description: "Verify the Web target directory and package manager are available before planning work.",
    pipelineId: "web",
    stage: "prepare",
    executorType: "internal-check",
    dependencies: [],
    permissionLevel: "read-only",
    idempotency: "idempotent",
    timeoutMs: 60_000,
    workingDirectory
  });

  steps.push({
    stepId: "web-validate-config",
    name: "Validate Web configuration",
    description: `Validate the ${input.provider} Web pipeline configuration and deployment branch triggers.`,
    pipelineId: "web",
    stage: "validate",
    executorType: "internal-check",
    dependencies: ["web-prepare-workspace"],
    permissionLevel: "read-only",
    idempotency: "idempotent",
    timeoutMs: 60_000,
    workingDirectory
  });

  const qualityStepIds: string[] = [];
  const scriptStep = (
    stepId: string,
    name: string,
    stage: "validate" | "test",
    script: string
  ): WorkflowStepDefinitionInput => ({
    stepId,
    name,
    description: `Run the "${script}" package script.`,
    pipelineId: "web",
    stage,
    executorType: "package-script",
    dependencies: ["web-validate-config"],
    permissionLevel: "read-only",
    idempotency: "idempotent",
    timeoutMs: 600_000,
    workingDirectory,
    commandSpec: { executable: runner, args: ["run", script] }
  });

  if (input.lintScript) {
    steps.push(scriptStep("web-lint", "Lint", "validate", input.lintScript));
    qualityStepIds.push("web-lint");
  }
  if (input.typecheckScript) {
    steps.push(scriptStep("web-typecheck", "Typecheck", "validate", input.typecheckScript));
    qualityStepIds.push("web-typecheck");
  }
  if (input.testScript) {
    steps.push(scriptStep("web-test", "Test", "test", input.testScript));
    qualityStepIds.push("web-test");
  }

  const preBuildDependencies = qualityStepIds.length > 0 ? qualityStepIds : ["web-validate-config"];
  let deployDependencies = preBuildDependencies;

  if (input.buildCommand) {
    steps.push({
      stepId: "web-build",
      name: "Build Web application",
      description: "Produce the production Web build output.",
      pipelineId: "web",
      stage: "build",
      executorType: "package-script",
      dependencies: preBuildDependencies,
      permissionLevel: "local-write",
      idempotency: "idempotent",
      timeoutMs: 1_800_000,
      workingDirectory,
      commandSpec: splitCommand(input.buildCommand),
      ...(input.outputDirectory
        ? {
            outputs: [
              {
                name: "webBuildOutput",
                kind: "directory" as const,
                valueOrPath: input.outputDirectory,
                required: true
              }
            ]
          }
        : {})
    });
    deployDependencies = ["web-build"];
  }

  const deploy = webDeploySpec(input);
  steps.push({
    stepId: `web-deploy-${input.provider}`,
    name: `Deploy to ${deploy.displayName}`,
    description: `Deploy the Web build to ${deploy.displayName} (declarative only; executed in a later phase).`,
    pipelineId: "web",
    stage: "publish",
    executorType: "provider-cli",
    dependencies: deployDependencies,
    permissionLevel: "external-actions",
    idempotency: "non-idempotent",
    timeoutMs: 1_800_000,
    workingDirectory,
    commandSpec: deploy.commandSpec,
    requiredEnvVarNames: deploy.requiredEnvVarNames
  });

  return steps;
}

/**
 * Adapts an approved Phase 3 `WebSetupPipelinePlan` into a Web planning input.
 */
export function webStepInputFromSetupPlan(
  plan: WebSetupPipelinePlan,
  packageManager: PackageManagerName
): WebPipelineStepInput {
  return {
    provider: plan.provider,
    targetDirectory: plan.targetDirectory,
    branches: [plan.deploymentBranch],
    packageManager,
    lintScript: plan.lintScript,
    typecheckScript: plan.typecheckScript,
    testScript: plan.testScript,
    buildCommand: plan.buildCommand,
    outputDirectory: plan.outputDirectory
  };
}

