import fs from "node:fs";
import path from "node:path";
import { parseAndValidateLaunchFlowYaml } from "@launchflow/config";
import {
  ALTERNATE_CONFIG_FILENAMES,
  DEFAULT_CONFIG_FILENAME,
  LaunchFlowError,
  ProviderError,
  type CliExecutionContext,
  type CommandExecutionResult,
  type RollbackApprovalToken
} from "@launchflow/core";
import type { Logger } from "@launchflow/logger";
import { resolveCanonicalProjectRoot } from "@launchflow/permissions";
import {
  consumeDeploymentApprovalToken,
  issueRollbackApprovalToken,
  resolveWebProvider,
  verifyDeploymentApprovalToken,
  type DeploymentStoreOptions
} from "@launchflow/providers";

export interface RollbackCliOptions {
  readonly targetDeployment?: string | undefined;
  readonly approvalToken?: string | undefined;
  readonly approve?: boolean | undefined;
  readonly stateRootDir?: string | undefined;
  readonly useProjectLocalState?: boolean | undefined;
}

export interface RollbackCommandOutput {
  readonly success: boolean;
  readonly targetDeploymentId: string;
  readonly restoredDomain: string;
  readonly status: string;
  readonly dryRun: boolean;
  readonly durationMs: number;
}

function findLaunchFlowConfigFile(cwd: string): string | null {
  for (const filename of [DEFAULT_CONFIG_FILENAME, ...ALTERNATE_CONFIG_FILENAMES]) {
    if (fs.existsSync(path.join(cwd, filename))) {
      return filename;
    }
  }
  return null;
}

function parseTokenInput(tokenInput: string): unknown {
  const trimmed = tokenInput.trim();
  if (trimmed.startsWith("{")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      throw new ProviderError(
        "DEPLOYMENT_APPROVAL_INVALIDATED",
        "Failed to parse inline JSON approval token.",
        undefined,
        undefined,
        "vercel"
      );
    }
  }
  if (fs.existsSync(trimmed)) {
    try {
      return JSON.parse(fs.readFileSync(trimmed, "utf8"));
    } catch {
      throw new ProviderError(
        "DEPLOYMENT_APPROVAL_INVALIDATED",
        `Failed to parse approval token file at '${trimmed}'.`,
        undefined,
        undefined,
        "vercel"
      );
    }
  }
  throw new ProviderError(
    "DEPLOYMENT_APPROVAL_INVALIDATED",
    `Approval token must be a valid JSON string or path to an existing JSON file: '${trimmed}' not found.`,
    undefined,
    undefined,
    "vercel"
  );
}

export async function executeRollbackCommand(
  target: string | undefined,
  context: CliExecutionContext,
  logger: Logger,
  options: RollbackCliOptions = {},
  writeRawJson?: (jsonText: string) => void
): Promise<CommandExecutionResult<RollbackCommandOutput>> {
  const startTime = Date.now();

  const resolvedTarget = target ?? "web";
  if (resolvedTarget !== "web") {
    throw new LaunchFlowError(
      `Invalid rollback target "${resolvedTarget}". Rollback is currently only supported for "web".`,
      "INVALID_ROLLBACK_TARGET",
      "Run `launchflow rollback web --target-deployment <remoteDeploymentId>`."
    );
  }

  if (!options.targetDeployment || options.targetDeployment.trim().length === 0) {
    throw new LaunchFlowError(
      "Missing required option --target-deployment <deploymentId>.",
      "MISSING_REQUIRED_OPTION",
      "Specify the Vercel deployment ID to restore with `--target-deployment <deploymentId>`."
    );
  }

  const targetDeploymentId = options.targetDeployment.trim();
  const canonicalProjectRoot = resolveCanonicalProjectRoot(context.cwd);

  const configFile = findLaunchFlowConfigFile(context.cwd);
  if (!configFile) {
    throw new LaunchFlowError(
      "No launchflow configuration file found in workspace. Run `launchflow init` first.",
      "CONFIG_NOT_FOUND"
    );
  }

  const config = parseAndValidateLaunchFlowYaml(
    fs.readFileSync(path.join(context.cwd, configFile), "utf8")
  );

  if (!config.web?.enabled || config.web.provider !== "vercel") {
    throw new ProviderError(
      "PROVIDER_CAPABILITY_UNSUPPORTED",
      `Rollback is only supported for Vercel web deployments. Detected provider: '${config.web?.provider ?? "none"}'.`,
      { provider: config.web?.provider },
      undefined,
      "vercel"
    );
  }

  const provider = resolveWebProvider("vercel");

  // Dry-Run Simulation
  if (context.dryRun) {
    logger.info(`[dry-run] Rollback simulation for provider '${provider.displayName}'`);
    const dryRunResult = await provider.rollback(
      {
        targetDeploymentId,
        targetDomain: "my-app.vercel.app"
      },
      {
        canonicalProjectRoot,
        workingDirectory: context.cwd,
        dryRun: true,
        logger,
        environment: process.env
      }
    );

    const payload: RollbackCommandOutput = {
      success: true,
      targetDeploymentId,
      restoredDomain: dryRunResult.restoredDomain,
      status: dryRunResult.status,
      dryRun: true,
      durationMs: Date.now() - startTime
    };

    if (context.json && writeRawJson) {
      writeRawJson(JSON.stringify(payload, null, 2));
    } else {
      logger.info(
        `[dry-run] Simulated rollback to deployment '${targetDeploymentId}' on Vercel. Restored domain: ${dryRunResult.restoredDomain}`
      );
    }

    return {
      success: true,
      command: `rollback web --target-deployment ${targetDeploymentId}`,
      summary: `[dry-run] Simulated rollback to deployment '${targetDeploymentId}'.`,
      permissionLevel: "read-only",
      implemented: true,
      phase: "Phase 6.2",
      data: payload
    };
  }

  // Real Mode: Approval Verification & Consumption
  let token: RollbackApprovalToken;
  if (options.approvalToken) {
    const raw = parseTokenInput(options.approvalToken) as RollbackApprovalToken;
    if (raw.exactOperation !== "rollback") {
      throw new ProviderError(
        "DEPLOYMENT_APPROVAL_INVALIDATED",
        `Rollback requires a RollbackApprovalToken with exactOperation: 'rollback'. Received: '${raw.exactOperation}'.`,
        { expectedOperation: "rollback", actualOperation: raw.exactOperation },
        undefined,
        "vercel"
      );
    }
    token = raw;
  } else if (options.approve) {
    logger.info("============================================================");
    logger.info("LaunchFlow Rollback Approval Granted");
    logger.info(`Project            : ${config.name}`);
    logger.info(`Provider           : vercel`);
    logger.info(`Environment        : production`);
    logger.info(`Target Deployment  : ${targetDeploymentId}`);
    logger.info("============================================================");

    token = issueRollbackApprovalToken(
      {
        workspaceId: path.basename(canonicalProjectRoot).toLowerCase(),
        canonicalProjectRoot,
        canonicalWorkingDir: context.cwd,
        provider: "vercel",
        environment: "production",
        configHash: "0".repeat(64),
        planHash: "0".repeat(64),
        targetDeploymentId
      },
      options.stateRootDir ? { stateRootDir: options.stateRootDir } : undefined
    );
  } else {
    throw new ProviderError(
      "DEPLOYMENT_APPROVAL_REQUIRED",
      `Rollback to deployment '${targetDeploymentId}' requires an explicit RollbackApprovalToken or --approve flag.`,
      { targetDeploymentId },
      "Run with `--approval-token <token>` or pass `--approve` to authorize the rollback.",
      "vercel"
    );
  }

  const stateStoreOptions: DeploymentStoreOptions | undefined =
    options.stateRootDir !== undefined || options.useProjectLocalState !== undefined
      ? {
          ...(options.stateRootDir !== undefined ? { stateRootDir: options.stateRootDir } : {}),
          ...(options.useProjectLocalState ? { useProjectLocalState: options.useProjectLocalState } : {})
        }
      : undefined;

  // Verify and consume token
  verifyDeploymentApprovalToken(
    token,
    {
      workspaceId: token.workspaceId,
      canonicalProjectRoot,
      provider: "vercel",
      expectedOperation: "rollback",
      targetDeploymentId
    },
    options.stateRootDir ? { stateRootDir: options.stateRootDir } : undefined
  );

  consumeDeploymentApprovalToken(
    token,
    canonicalProjectRoot,
    stateStoreOptions
  );

  logger.info(`Executing rollback on Vercel to deployment '${targetDeploymentId}'`);

  const rollbackResult = await provider.rollback(
    {
      targetDeploymentId
    },
    {
      canonicalProjectRoot,
      workingDirectory: context.cwd,
      dryRun: false,
      logger,
      environment: process.env,
      ...(stateStoreOptions !== undefined ? { stateStoreOptions } : {})
    }
  );

  const payload: RollbackCommandOutput = {
    success: true,
    targetDeploymentId,
    restoredDomain: rollbackResult.restoredDomain,
    status: rollbackResult.status,
    dryRun: false,
    durationMs: Date.now() - startTime
  };

  if (context.json && writeRawJson) {
    writeRawJson(JSON.stringify(payload, null, 2));
  } else {
    logger.success(
      `Rollback succeeded: restored production alias '${rollbackResult.restoredDomain}' to deployment '${targetDeploymentId}' (${rollbackResult.durationMs}ms).`
    );
  }

  return {
    success: true,
    command: `rollback web --target-deployment ${targetDeploymentId}`,
    summary: `Successfully restored alias '${rollbackResult.restoredDomain}' to deployment '${targetDeploymentId}'.`,
    permissionLevel: "external-actions",
    implemented: true,
    phase: "Phase 6.2",
    data: payload
  };
}
