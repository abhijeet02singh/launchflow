import crypto from "node:crypto";
import {
  LaunchFlowError,
  ProviderError,
  type StepExecutionResult,
  type WebProvider,
  type WorkflowStepDefinition
} from "@launchflow/core";
import {
  consumeDeploymentApprovalToken,
  hasWebProvider,
  resolveWebProvider,
  verifyDeploymentApprovalToken
} from "@launchflow/providers";
import type { StepExecutionContext, StepExecutor } from "../executor-registry.js";
import { ExternalActionGatedExecutor } from "./external-action-gated-executor.js";

/**
 * StepExecutor that bridges web pipeline deployment steps (provider-cli) to
 * registered WebDeploymentProvider adapters (e.g. Vercel).
 * Android pipeline external actions remain strictly gated and blocked.
 */
export class ProviderStepExecutor implements StepExecutor {
  public readonly executorType: WorkflowStepDefinition["executorType"] = "provider-cli";
  private readonly fallbackGated = new ExternalActionGatedExecutor("provider-cli");

  public canExecute(step: WorkflowStepDefinition): boolean {
    return step.executorType === "provider-cli";
  }

  public async execute(
    step: WorkflowStepDefinition,
    context: StepExecutionContext
  ): Promise<StepExecutionResult> {
    const startTime = Date.now();

    // Android and non-web external actions remain strictly gated
    if (step.pipelineId !== "web") {
      return await this.fallbackGated.execute(step, context);
    }

    // Identify provider name from stepId (e.g. "web-deploy-vercel" -> "vercel")
    let providerName: WebProvider = "vercel";
    if (step.stepId.startsWith("web-deploy-")) {
      providerName = step.stepId.replace("web-deploy-", "") as WebProvider;
    }

    // If the provider is not yet registered (e.g. Netlify, remote, or other future providers),
    // cleanly fall back to ExternalActionGatedExecutor to preserve Phase 5 behavior.
    if (!hasWebProvider(providerName)) {
      return await this.fallbackGated.execute(step, context);
    }

    const provider = resolveWebProvider(providerName);

    // 1. Dry Run Mode: Return safe simulation with zero side effects
    if (context.dryRun) {
      context.logger.info(
        `[dry-run] Web deployment simulation for provider '${provider.displayName}' (${step.stepId})`
      );

      const dryRunDeployResult = await provider.deploy(
        {
          intentId: "intent-dryrun-simulated",
          requestFingerprint: "fingerprint-dryrun-simulated",
          canonicalProjectRoot: context.canonicalProjectRoot,
          targetDirectory: step.workingDirectory || ".",
          targetBranch: "main",
          commitSha: "0".repeat(40),
          artifactHash: "0".repeat(64),
          target: "preview"
        },
        {
          canonicalProjectRoot: context.canonicalProjectRoot,
          workingDirectory: step.workingDirectory || ".",
          dryRun: true,
          logger: context.logger,
          signal: context.signal,
          environment: context.environment,
          customSecrets: context.customSecrets,
          ...(context.stateStoreOptions ? { stateStoreOptions: context.stateStoreOptions } : {})
        }
      );

      return {
        stepId: step.stepId,
        status: "dry-run",
        durationMs: Date.now() - startTime,
        attempts: 1,
        stdout: `[dry-run] Simulated deployment to ${provider.displayName}. URL: ${dryRunDeployResult.deploymentUrl}`
      };
    }

    // 2. Real Execution Mode: Strict Permission & Approval Enforcement
    const rawToken = context.deploymentApprovalToken;
    if (!rawToken) {
      throw new ProviderError(
        "DEPLOYMENT_APPROVAL_REQUIRED",
        `Step "${step.stepId}" requires an explicit DeploymentApprovalToken before executing external actions on ${provider.displayName}.`,
        { stepId: step.stepId, provider: providerName },
        "Generate and provide a signed DeployApprovalToken.",
        providerName
      );
    }

    if (rawToken.exactOperation !== "deploy") {
      throw new ProviderError(
        "DEPLOYMENT_APPROVAL_INVALIDATED",
        `Step "${step.stepId}" requires a DeployApprovalToken with exactOperation: 'deploy'. Received: '${rawToken.exactOperation}'.`,
        { expectedOperation: "deploy", actualOperation: rawToken.exactOperation },
        undefined,
        providerName
      );
    }

    const token = rawToken;

    // Determine target environment from token
    const isProd = token.environment === "production";
    const targetEnv = isProd ? "production" : "preview";

    // Verify token validity, signature, workspace binding, environment, and commit/artifact claims
    verifyDeploymentApprovalToken(
      token,
      {
        workspaceId: token.workspaceId,
        canonicalProjectRoot: context.canonicalProjectRoot,
        provider: providerName,
        expectedOperation: "deploy",
        expectedEnvironment: token.environment,
        targetBranch: token.targetBranch,
        commitSha: token.commitSha,
        artifactHash: token.artifactHash
      },
      context.stateStoreOptions
    );

    // Atomically consume token to enforce single-use execution
    consumeDeploymentApprovalToken(token, context.canonicalProjectRoot, context.stateStoreOptions);

    // Resolve or generate unique intent identity
    const intentId = context.intentId || `intent-${crypto.randomUUID()}`;
    const requestFingerprint =
      context.requestFingerprint ||
      crypto
        .createHash("sha256")
        .update(`${token.workspaceId}:${providerName}:${targetEnv}:${token.commitSha}:${token.artifactHash}`)
        .digest("hex");

    context.logger.info(
      `Executing ${targetEnv} deployment to ${provider.displayName} (Intent: ${intentId})`
    );

    // Execute provider deployment
    const deployResult = await provider.deploy(
      {
        intentId,
        requestFingerprint,
        canonicalProjectRoot: context.canonicalProjectRoot,
        targetDirectory: step.workingDirectory || ".",
        targetBranch: token.targetBranch,
        commitSha: token.commitSha,
        artifactHash: token.artifactHash,
        target: targetEnv,
        environmentVariables: context.environment
      },
      {
        canonicalProjectRoot: context.canonicalProjectRoot,
        workingDirectory: step.workingDirectory || ".",
        dryRun: false,
        logger: context.logger,
        signal: context.signal,
        environment: context.environment,
        customSecrets: context.customSecrets,
        ...(context.stateStoreOptions ? { stateStoreOptions: context.stateStoreOptions } : {})
      }
    );

    return {
      stepId: step.stepId,
      status: "success",
      durationMs: Date.now() - startTime,
      attempts: 1,
      stdout: `Deployment to ${provider.displayName} succeeded!\nRemote ID: ${deployResult.remoteDeploymentId}\nURL: ${deployResult.deploymentUrl}`
    };
  }
}
