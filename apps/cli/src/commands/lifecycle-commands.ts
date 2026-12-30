import fs from "node:fs";
import path from "node:path";
import { parseAndValidateLaunchFlowYaml } from "@launchflow/config";
import {
  ALTERNATE_CONFIG_FILENAMES,
  DEFAULT_CONFIG_FILENAME,
  LaunchFlowError,
  PipelineLockError,
  ProviderError,
  VALID_RUN_TARGETS,
  isRunTarget,
  type CliExecutionContext,
  type CommandExecutionResult,
  type DeployApprovalToken,
  type PipelineId,
  type PreTriggerIntent,
  type WorkflowExecutionPlan,
  type WorkspaceExecutionPlanBundle,
  type WorkspaceExecutionReport,
  type DatabaseLockInspectionResult
} from "@launchflow/core";
import { analyzeProject } from "@launchflow/detector";
import type { Logger } from "@launchflow/logger";
import { resolveCanonicalProjectRoot } from "@launchflow/permissions";
import {
  clearActivePreTriggerIntent,
  executeForceAbandon,
  executeReconcileAbort,
  executeReconcileAttach,
  getActivePreTriggerIntent,
  getLatestDeploymentRecord,
  issueDeployApprovalToken,
  reconcileVercelDeploymentIntent,
  resolveWebProvider,
  saveDeploymentRecord,
  VercelDeploymentProvider,
  VercelRestClient,
  type DeploymentRecord
} from "@launchflow/providers";
import {
  listWorkspaceSnapshots,
  readWorkspaceHistory,
  resolveWorkspaceStateDir,
  type StateStoreOptions
} from "@launchflow/snapshot-manager";
import {
  DATABASE_VERIFICATION_LOCK_FILENAME,
  inspectDatabaseVerificationLock,
  resolveDatabaseStateDir
} from "@launchflow/setup-engine";
import { runProcess } from "@launchflow/executor";
import {
  clearActiveReleaseIntent,
  computeReleaseIdempotencyKey,
  getActiveReleaseIntent,
  issueReleaseApprovalToken,
  reconcileEasBuildDispatch,
  saveActiveReleaseIntent,
  saveReleaseRecord,
  type EasRunnerTransport,
  type PreTriggerReleaseIntent
} from "@launchflow/release-engine";
import {
  inspectAndroidVersionState,
  recoverPendingVersionTransaction
} from "@launchflow/versioning";
import {
  createAndroidExecutionPlan,
  createWorkspaceExecutionPlans,
  executePipelinePlan,
  executeWorkspacePlans,
  pipelineInputsFromLaunchFlowConfig,
  unlockPipeline
} from "@launchflow/workflow-engine";

function findLaunchFlowConfigFile(cwd: string): string | null {
  for (const filename of [DEFAULT_CONFIG_FILENAME, ...ALTERNATE_CONFIG_FILENAMES]) {
    if (fs.existsSync(path.join(cwd, filename))) {
      return filename;
    }
  }
  return null;
}

function logPipelinePlan(logger: Logger, plan: WorkflowExecutionPlan): void {
  const trigger =
    plan.trigger.pipelineId === "web"
      ? `branch push (${plan.trigger.branches.join(", ")}) or manual`
      : "explicit release only (manual)";
  logger.info(`Pipeline ${plan.pipelineId.toUpperCase()} — provider: ${plan.provider}`);
  logger.info(`  Trigger            : ${trigger}`);
  logger.info(`  Steps / Edges      : ${plan.dag.nodeCount} / ${plan.dag.edgeCount}`);
  logger.info(`  Highest permission : ${plan.highestPermissionRequired}`);
  logger.info(
    `  Required env names : ${plan.requiredEnvVarNames.length > 0 ? plan.requiredEnvVarNames.join(", ") : "none"}`
  );
  plan.dag.executionLayers.forEach((layer, index) => {
    logger.info(`  Layer ${index}: ${layer.join(", ")}`);
  });
  logger.info(`  planHash           : ${plan.planHash}`);
}

/**
 * Read-only execution planner (Phase 5.1). Builds validated, deterministic DAG plans from
 * `launchflow.yml` without executing any step, writing any file, or using the network.
 */
export function executePlanCommand(
  target: string | undefined,
  context: CliExecutionContext,
  logger: Logger,
  writeRawJson?: (jsonText: string) => void
): CommandExecutionResult<WorkspaceExecutionPlanBundle | null> {
  if (target !== undefined && !isRunTarget(target)) {
    throw new LaunchFlowError(
      `Invalid plan target "${target}". Allowed targets: ${VALID_RUN_TARGETS.join(", ")}`,
      "INVALID_PIPELINE_TARGET",
      "Use `launchflow plan`, `launchflow plan web`, `launchflow plan android`, or `launchflow plan both`."
    );
  }

  const configFile = findLaunchFlowConfigFile(context.cwd);
  if (!configFile) {
    const summary =
      "No launchflow.yml found; nothing to plan. Run `launchflow preview` and `launchflow apply` first.";
    if (context.json && writeRawJson) {
      writeRawJson(JSON.stringify({ configFile: null, plan: null }, null, 2));
    } else {
      logger.info(summary);
    }
    return {
      success: true,
      command: "plan",
      summary,
      permissionLevel: "read-only",
      implemented: true,
      phase: "Phase 5.1",
      data: null
    };
  }

  const config = parseAndValidateLaunchFlowYaml(
    fs.readFileSync(path.join(context.cwd, configFile), "utf8")
  );
  const analysis = analyzeProject(context.cwd);
  const inputs = pipelineInputsFromLaunchFlowConfig(config, {
    packageManager: analysis.packageManager.name,
    lintScript: analysis.webReadiness.lintScript,
    typecheckScript: analysis.webReadiness.typecheckScript,
    testScript: analysis.webReadiness.testScript
  });

  const resolvedTarget =
    target ?? (inputs.web && inputs.android ? "both" : inputs.web ? "web" : "android");

  const bundle = createWorkspaceExecutionPlans(
    { target: resolvedTarget, web: inputs.web, android: inputs.android },
    {
      projectName: config.name,
      canonicalProjectRoot: resolveCanonicalProjectRoot(context.cwd),
      environment: process.env
    }
  );

  if (context.json && writeRawJson) {
    writeRawJson(JSON.stringify(bundle, null, 2));
  } else {
    logger.info(`LaunchFlow execution plan (read-only) — target: ${bundle.selectedTarget}`);
    logger.divider();
    if (bundle.webPlan) {
      logPipelinePlan(logger, bundle.webPlan);
    }
    if (bundle.webPlan && bundle.androidPlan) {
      logger.divider();
    }
    if (bundle.androidPlan) {
      logPipelinePlan(logger, bundle.androidPlan);
    }
    logger.divider();
    logger.info(`bundleHash: ${bundle.bundleHash}`);
    logger.info("No steps were executed. Execution is scheduled for a later phase.");
  }

  return {
    success: true,
    command: target ? `plan ${target}` : "plan",
    summary: `Validated ${bundle.selectedTarget} execution plan (${[bundle.webPlan, bundle.androidPlan]
      .filter((p) => p !== null)
      .length} independent pipeline DAG(s)).`,
    permissionLevel: "read-only",
    implemented: true,
    phase: "Phase 5.1",
    data: bundle
  };
}

function parseDeployTokenInput(tokenInput: string): DeployApprovalToken {
  const trimmed = tokenInput.trim();
  let parsed: unknown;
  if (trimmed.startsWith("{")) {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new ProviderError(
        "DEPLOYMENT_APPROVAL_INVALIDATED",
        "Failed to parse inline JSON approval token.",
        undefined,
        undefined,
        "vercel"
      );
    }
  } else if (fs.existsSync(trimmed)) {
    try {
      parsed = JSON.parse(fs.readFileSync(trimmed, "utf8"));
    } catch {
      throw new ProviderError(
        "DEPLOYMENT_APPROVAL_INVALIDATED",
        `Failed to parse approval token file at '${trimmed}'.`,
        undefined,
        undefined,
        "vercel"
      );
    }
  } else {
    throw new ProviderError(
      "DEPLOYMENT_APPROVAL_INVALIDATED",
      `Approval token must be a valid JSON string or path to an existing JSON file: '${trimmed}' not found.`,
      undefined,
      undefined,
      "vercel"
    );
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    (parsed as { exactOperation?: unknown }).exactOperation !== "deploy"
  ) {
    throw new ProviderError(
      "DEPLOYMENT_APPROVAL_INVALIDATED",
      "Supplied token is not a valid DeployApprovalToken with exactOperation: 'deploy'.",
      undefined,
      undefined,
      "vercel"
    );
  }

  return parsed as DeployApprovalToken;
}

export interface RunCommandOptions {
  readonly approveProcess?: boolean;
  readonly resume?: boolean | string;
  readonly allowConditional?: boolean;
  readonly targetEnv?: string;
  readonly approvalToken?: string;
  readonly approveDeploy?: boolean;
  readonly reconcileAttach?: string;
  readonly reconcileAbort?: boolean;
  readonly forceAbandonIntent?: boolean;
  readonly confirmDangerousAbandon?: boolean;
  readonly stateRootDir?: string;
  readonly useProjectLocalState?: boolean;
}

export async function executeRunCommand(
  target: string | undefined,
  context: CliExecutionContext,
  logger: Logger,
  options: RunCommandOptions = {},
  writeRawJson?: (jsonText: string) => void
): Promise<CommandExecutionResult<WorkspaceExecutionReport | null>> {
  if (target !== undefined && !isRunTarget(target)) {
    throw new LaunchFlowError(
      `Invalid run target "${target}". Allowed targets: ${VALID_RUN_TARGETS.join(", ")}`,
      "INVALID_RUN_TARGET",
      "Use `launchflow run`, `launchflow run web`, `launchflow run android`, or `launchflow run both`."
    );
  }

  const canonicalProjectRoot = resolveCanonicalProjectRoot(context.cwd);
  const stateStoreOptions: StateStoreOptions | undefined =
    options.stateRootDir !== undefined || options.useProjectLocalState !== undefined
      ? {
        ...(options.stateRootDir !== undefined ? { stateRootDir: options.stateRootDir } : {}),
        ...(options.useProjectLocalState ? { useProjectLocalState: options.useProjectLocalState } : {})
      }
      : undefined;

  // Handle reconciliation operations if requested
  if (options.reconcileAttach) {
    const provider = resolveWebProvider("vercel") as VercelDeploymentProvider;
    const client = provider.createClient({ logger });
    const outcome = await executeReconcileAttach(
      canonicalProjectRoot,
      options.reconcileAttach,
      client,
      stateStoreOptions
    );
    try {
      unlockPipeline({ canonicalProjectRoot, pipelineId: "web", forceIncomplete: true, confirmed: true });
    } catch { }

    if (context.json && writeRawJson) {
      writeRawJson(JSON.stringify(outcome, null, 2));
    } else {
      logger.success(outcome.summary);
    }
    return {
      success: true,
      command: `run web --reconcile-attach ${options.reconcileAttach}`,
      summary: outcome.summary,
      permissionLevel: "external-actions",
      implemented: true,
      phase: "Phase 6.2",
      data: null
    };
  }

  if (options.reconcileAbort) {
    const provider = resolveWebProvider("vercel") as VercelDeploymentProvider;
    const client = provider.createClient({ logger });
    const outcome = await executeReconcileAbort(
      canonicalProjectRoot,
      client,
      stateStoreOptions
    );
    try {
      unlockPipeline({ canonicalProjectRoot, pipelineId: "web", forceIncomplete: true, confirmed: true });
    } catch { }

    if (context.json && writeRawJson) {
      writeRawJson(JSON.stringify(outcome, null, 2));
    } else {
      logger.success(outcome.summary);
    }
    return {
      success: true,
      command: "run web --reconcile-abort",
      summary: outcome.summary,
      permissionLevel: "external-actions",
      implemented: true,
      phase: "Phase 6.2",
      data: null
    };
  }

  if (options.forceAbandonIntent) {
    const outcome = executeForceAbandon(canonicalProjectRoot, {
      ...(options.confirmDangerousAbandon !== undefined
        ? { confirmDangerousAbandon: options.confirmDangerousAbandon }
        : {}),
      ...(stateStoreOptions ?? {})
    });
    try {
      unlockPipeline({ canonicalProjectRoot, pipelineId: "web", forceIncomplete: true, confirmed: true });
    } catch { }

    if (context.json && writeRawJson) {
      writeRawJson(JSON.stringify(outcome, null, 2));
    } else {
      logger.warn(outcome.summary);
    }
    return {
      success: true,
      command: "run web --force-abandon-intent",
      summary: outcome.summary,
      permissionLevel: "local-write",
      implemented: true,
      phase: "Phase 6.2",
      data: null
    };
  }

  const configFile = findLaunchFlowConfigFile(context.cwd);
  if (!configFile) {
    const summary = "No launchflow configuration file found. Run `launchflow init` first.";
    logger.warn(summary);
    return {
      success: true,
      command: target ? `run ${target}` : "run",
      summary,
      permissionLevel: "read-only",
      implemented: true,
      phase: "Phase 5.3",
      data: null
    };
  }

  const config = parseAndValidateLaunchFlowYaml(
    fs.readFileSync(path.join(context.cwd, configFile), "utf8")
  );
  const analysis = analyzeProject(context.cwd);
  const inputs = pipelineInputsFromLaunchFlowConfig(config, {
    packageManager: analysis.packageManager.name,
    lintScript: analysis.webReadiness.lintScript,
    typecheckScript: analysis.webReadiness.typecheckScript,
    testScript: analysis.webReadiness.testScript
  });

  const resolvedTarget =
    target ?? (inputs.web && inputs.android ? "both" : inputs.web ? "web" : "android");

  // Handle active intent on resume: automatic bounded reconciliation polling
  if (options.resume && (resolvedTarget === "web" || resolvedTarget === "both")) {
    const activeIntent = getActivePreTriggerIntent(
      canonicalProjectRoot,
      stateStoreOptions
    );
    if (activeIntent) {
      const provider = resolveWebProvider("vercel") as VercelDeploymentProvider;
      const client = provider.createClient({ logger });
      const recon = await reconcileVercelDeploymentIntent(activeIntent, client, {
        maxAttempts: 2,
        initialDelayMs: 200
      });
      if (recon.matched && recon.remoteDeploymentId && recon.deployment) {
        saveDeploymentRecord(
          canonicalProjectRoot,
          {
            schemaVersion: "1.0",
            provider: "vercel",
            environment: activeIntent.targetEnvironment,
            remoteDeploymentId: recon.remoteDeploymentId,
            deploymentUrl: recon.deployment.url.startsWith("http")
              ? recon.deployment.url
              : `https://${recon.deployment.url}`,
            state: "READY",
            intentId: activeIntent.intentId,
            requestFingerprint: activeIntent.requestFingerprint,
            commitSha: activeIntent.commitSha,
            branch: activeIntent.targetBranch,
            deployedAt: new Date().toISOString()
          },
          stateStoreOptions
        );
        clearActivePreTriggerIntent(
          canonicalProjectRoot,
          stateStoreOptions
        );
        const summary = `[reconcile] Reconciled and attached verified remote deployment '${recon.remoteDeploymentId}' during resume.`;
        logger.info(summary);

        try {
          unlockPipeline({ canonicalProjectRoot, pipelineId: "web", forceIncomplete: true, confirmed: true });
        } catch { }

        return {
          success: true,
          command: target ? `run ${target} --resume` : "run --resume",
          summary,
          permissionLevel: "read-only",
          implemented: true,
          phase: "Phase 6.2",
          data: null
        };
      } else {
        throw new ProviderError(
          "REMOTE_DEPLOYMENT_RECONCILIATION_REQUIRED",
          `Interrupted deployment intent '${activeIntent.intentId}' cannot be conclusively resolved automatically. To prevent duplicate deployments, operator reconciliation is required. Use --reconcile-attach <remoteDeploymentId> or --reconcile-abort.`,
          { intentId: activeIntent.intentId, reason: recon.reason },
          "Run `launchflow run web --reconcile-attach <remoteDeploymentId>` or `launchflow run web --reconcile-abort`.",
          "vercel"
        );
      }
    }
  }

  // Determine deployment approval token if web deployment is involved
  let deploymentApprovalToken: DeployApprovalToken | undefined;
  const isWebOrBoth = resolvedTarget === "web" || resolvedTarget === "both";
  const targetEnv = options.targetEnv === "production" ? "production" : "preview";

  if (!context.dryRun && isWebOrBoth) {
    if (options.approvalToken) {
      deploymentApprovalToken = parseDeployTokenInput(options.approvalToken);
      if (deploymentApprovalToken.environment !== targetEnv) {
        throw new ProviderError(
          "DEPLOYMENT_APPROVAL_INVALIDATED",
          `DeployApprovalToken environment mismatch: command target is '${targetEnv}', but supplied token has environment '${deploymentApprovalToken.environment}'. Preview approval tokens cannot be used for production deployments.`,
          { commandEnvironment: targetEnv, tokenEnvironment: deploymentApprovalToken.environment },
          targetEnv === "production"
            ? "Generate a production DeployApprovalToken with environment: 'production'."
            : "Generate a preview DeployApprovalToken with environment: 'preview'.",
          "vercel"
        );
      }
    } else if (targetEnv === "production") {
      throw new ProviderError(
        "DEPLOYMENT_APPROVAL_REQUIRED",
        "Production deployment requires an explicit cryptographically signed DeployApprovalToken supplied via --approval-token. Interactive flags (--approve / --approve-deploy) cannot bypass production approval.",
        { provider: "vercel", environment: "production" },
        "Sign a production DeployApprovalToken and supply it via `launchflow run web --production --approval-token <token-or-file>`.",
        "vercel"
      );
    } else if (options.approveDeploy) {
      logger.info("============================================================");
      logger.info("LaunchFlow Deployment Approval Granted");
      logger.info(`Project            : ${config.name}`);
      logger.info(`Provider           : ${config.web?.provider ?? "vercel"}`);
      logger.info(`Target Environment : ${targetEnv}`);
      logger.info(`Target Branch      : ${inputs.web?.branches[0] ?? "main"}`);
      logger.info("============================================================");

      deploymentApprovalToken = issueDeployApprovalToken(
        {
          workspaceId: path.basename(canonicalProjectRoot).toLowerCase(),
          canonicalProjectRoot,
          canonicalWorkingDir: context.cwd,
          provider: "vercel",
          environment: targetEnv,
          configHash: "0".repeat(64),
          planHash: "0".repeat(64),
          targetBranch: inputs.web?.branches[0] ?? "main",
          commitSha: "0".repeat(40),
          artifactHash: "0".repeat(64)
        },
        options.stateRootDir ? { stateRootDir: options.stateRootDir } : undefined
      );
    } else if (options.approveProcess) {
      // For preview deployments, granting process approval also authorizes preview deployment
      deploymentApprovalToken = issueDeployApprovalToken(
        {
          workspaceId: path.basename(canonicalProjectRoot).toLowerCase(),
          canonicalProjectRoot,
          canonicalWorkingDir: context.cwd,
          provider: "vercel",
          environment: "preview",
          configHash: "0".repeat(64),
          planHash: "0".repeat(64),
          targetBranch: inputs.web?.branches[0] ?? "main",
          commitSha: "0".repeat(40),
          artifactHash: "0".repeat(64)
        },
        options.stateRootDir ? { stateRootDir: options.stateRootDir } : undefined
      );
    }
  }

  const bundle = createWorkspaceExecutionPlans(
    { target: resolvedTarget, web: inputs.web, android: inputs.android },
    {
      projectName: config.name,
      canonicalProjectRoot,
      environment: process.env
    }
  );

  logger.info(
    `LaunchFlow workflow run starting (target: ${resolvedTarget}, dryRun: ${String(context.dryRun)}, approveProcess: ${String(options.approveProcess ?? false)}, resume: ${String(options.resume ?? false)})`
  );

  const resumeRunId =
    typeof options.resume === "string"
      ? options.resume
      : options.resume
        ? ""
        : undefined;

  const report = await executeWorkspacePlans(bundle, {
    canonicalProjectRoot,
    workingDirectory: context.cwd,
    dryRun: context.dryRun,
    logger,
    ...(options.approveProcess !== undefined
      ? { allowProcessExecution: options.approveProcess }
      : {}),
    ...(deploymentApprovalToken !== undefined
      ? { deploymentApprovalToken }
      : {}),
    ...(resumeRunId !== undefined ? { resumeRunId } : {}),
    ...(options.allowConditional !== undefined
      ? { allowConditionalApproval: options.allowConditional }
      : {}),
    environment: process.env,
    ...(stateStoreOptions !== undefined ? { stateStoreOptions } : {})
  });

  if (context.json && writeRawJson) {
    writeRawJson(JSON.stringify(report, null, 2));
  } else {
    logger.info(`Workflow execution report — status: ${report.status} (${report.durationMs}ms)`);
    if (report.webReport) {
      logger.info(
        `  Web pipeline     : ${report.webReport.status} (${report.webReport.summaryCounts.succeeded}/${report.webReport.summaryCounts.total} succeeded, ${report.webReport.summaryCounts.failed} failed, ${report.webReport.summaryCounts.skipped} skipped)`
      );
      for (const rec of report.webReport.stepRecords) {
        if (rec.status === "failure" && rec.error) {
          logger.error(`Step "${rec.stepId}" failed: ${rec.error}`);
        }
      }
    }
    if (report.androidReport) {
      logger.info(
        `  Android pipeline : ${report.androidReport.status} (${report.androidReport.summaryCounts.succeeded}/${report.androidReport.summaryCounts.total} succeeded, ${report.androidReport.summaryCounts.failed} failed, ${report.androidReport.summaryCounts.skipped} skipped)`
      );
      for (const rec of report.androidReport.stepRecords) {
        if (rec.status === "failure" && rec.error) {
          logger.error(`Step "${rec.stepId}" failed: ${rec.error}`);
        }
      }
    }
  }

  return {
    success: report.status === "success" || report.status === "dry-run",
    command: target ? `run ${target}` : "run",
    summary: `Workflow execution finished with status '${report.status}'.`,
    permissionLevel: "local-process",
    implemented: true,
    phase: "Phase 5.3",
    data: report
  };
}

export interface UnlockCommandOptions {
  readonly forceIncomplete?: boolean;
  readonly yes?: boolean;
  readonly stateDir?: string;
}

export function executeUnlockCommand(
  target: string,
  context: CliExecutionContext,
  logger: Logger,
  options: UnlockCommandOptions = {},
  writeRawJson?: (jsonText: string) => void
): CommandExecutionResult<{ unlocked: boolean; pipelineId: string; reason: string } | DatabaseLockInspectionResult> {
  if (target !== "web" && target !== "android" && target !== "database") {
    throw new PipelineLockError(
      "INVALID_UNLOCK_TARGET",
      `Invalid unlock target '${target}'. Allowed unlock targets: 'web', 'android', or 'database'.`,
      { actionableHint: "Use `launchflow unlock web`, `launchflow unlock android`, or `launchflow unlock database`." }
    );
  }

  // Diagnostic-only inspection for database verification lock
  if (target === "database") {
    const stateDir = resolveDatabaseStateDir({
      stateDir: options.stateDir,
      cwd: context.cwd
    });
    const lockPath = path.join(stateDir, DATABASE_VERIFICATION_LOCK_FILENAME);
    const inspection = inspectDatabaseVerificationLock(lockPath);

    if (context.json && writeRawJson) {
      writeRawJson(JSON.stringify(inspection, null, 2));
    } else {
      logger.divider();
      logger.info("LaunchFlow Database Verification Lock Diagnostic");
      logger.divider();
      logger.info(`Lock File: ${inspection.lockPath}`);
      logger.info(`Status   : ${inspection.status}`);
      if (inspection.pid !== undefined) {
        logger.info(`Holder PID : ${inspection.pid}`);
      }
      if (inspection.ownerToken !== undefined) {
        logger.info(`Owner Token: ${inspection.ownerToken}`);
      }
      if (inspection.hostname !== undefined) {
        logger.info(`Hostname   : ${inspection.hostname}`);
      }
      if (inspection.acquiredAt !== undefined) {
        logger.info(`Acquired At: ${inspection.acquiredAt}`);
      }
      if (inspection.details !== undefined) {
        logger.info(`Details    : ${inspection.details}`);
      }

      logger.divider();
      if (inspection.status === "NO_LOCK_EXISTS") {
        logger.success("No active database verification lock exists. Persistence operations are unrestricted.");
      } else if (inspection.status === "LIVE_PROCESS_LOCK") {
        logger.warn(
          `Lock is actively held by live process (PID ${inspection.pid}). Do not delete this lock while the process is active.`
        );
      } else if (inspection.status === "ABANDONED_LOCK_DETECTED") {
        logger.warn(
          `Abandoned lock detected! The holder process (PID ${inspection.pid}) is dead, but LaunchFlow does not take over or delete locks automatically.`
        );
        logger.info(
          `Remediation: Confirm that PID ${inspection.pid} has completely terminated, then manually remove the lock file:`
        );
        logger.info(`  rm "${inspection.lockPath}"`);
      } else if (inspection.status === "MALFORMED_LOCK_CONTENT") {
        logger.error(
          "Malformed lock content detected! The lock file is corrupt or invalid."
        );
        logger.info(
          `Remediation: Inspect or manually remove the corrupted lock file:`
        );
        logger.info(`  rm "${inspection.lockPath}"`);
      } else {
        logger.warn(
          "Uncertain process identity. Permission restriction or remote host prevents determining process liveness."
        );
      }
    }

    return {
      success: true,
      command: "unlock database",
      summary: `Database verification lock inspection: ${inspection.status}.`,
      permissionLevel: "read-only",
      implemented: true,
      phase: "Phase 2.5C",
      data: inspection
    };
  }

  const canonicalProjectRoot = resolveCanonicalProjectRoot(context.cwd);
  const result = unlockPipeline({
    canonicalProjectRoot,
    pipelineId: target as PipelineId,
    forceIncomplete: Boolean(options.forceIncomplete),
    confirmed: Boolean(options.yes)
  });

  if (context.json && writeRawJson) {
    writeRawJson(
      JSON.stringify(
        {
          pipelineId: target,
          unlocked: result.unlocked,
          reason: result.reason,
          previousLease: result.previousLease ?? null
        },
        null,
        2
      )
    );
  } else {
    logger.info(result.reason);
  }

  return {
    success: result.unlocked,
    command: `unlock ${target}`,
    summary: result.reason,
    permissionLevel: "local-write",
    implemented: true,
    phase: "Phase 5.3",
    data: {
      unlocked: result.unlocked,
      pipelineId: target,
      reason: result.reason
    }
  };
}

export interface ReleaseCommandFlags {
  readonly bump?: string | undefined;
  readonly profile?: string | undefined;
  readonly approve?: boolean | undefined;
  readonly reconcile?: boolean | undefined;
  readonly easTransport?: EasRunnerTransport | undefined;
}

export async function executeReleaseCommand(
  target: string | undefined,
  flags: ReleaseCommandFlags,
  context: CliExecutionContext,
  logger: Logger,
  storeOptions: StateStoreOptions = {},
  writeRawJson?: (jsonText: string) => void
): Promise<CommandExecutionResult> {
  const resolvedTarget = target ?? "android";
  if (resolvedTarget !== "android") {
    throw new LaunchFlowError(
      `Unsupported release target "${resolvedTarget}". Only "android" is supported by \`launchflow release\`.`,
      "INVALID_PIPELINE_TARGET",
      "Use `launchflow release android --bump patch --dry-run`."
    );
  }

  if (flags.reconcile && flags.bump) {
    throw new LaunchFlowError(
      "Cannot combine --reconcile with --bump. Reconcile resumes an existing release intent.",
      "INVALID_RELEASE_OPTIONS"
    );
  }

  const configFile = findLaunchFlowConfigFile(context.cwd);
  if (!configFile) {
    if (!flags.bump && !flags.approve && !flags.reconcile) {
      const summary =
        "No launchflow.yml found; nothing to release. Run `launchflow preview` and `launchflow apply` first.";
      if (context.json && writeRawJson) {
        writeRawJson(JSON.stringify({ configFile: null, release: null }, null, 2));
      } else {
        logger.info(summary);
      }
      return {
        success: true,
        command: "release",
        summary,
        permissionLevel: "read-only",
        implemented: true,
        phase: "M2 (Android Release Automation)",
        data: null
      };
    }
    throw new LaunchFlowError(
      "No launchflow.yml found. Run `launchflow preview` and `launchflow apply` first.",
      "CONFIG_NOT_FOUND"
    );
  }

  const canonicalRoot = resolveCanonicalProjectRoot(context.cwd);
  const config = parseAndValidateLaunchFlowYaml(
    fs.readFileSync(path.join(context.cwd, configFile), "utf8")
  );
  const analysis = analyzeProject(context.cwd);
  const inputs = pipelineInputsFromLaunchFlowConfig(config, {
    packageManager: analysis.packageManager.name,
    lintScript: analysis.webReadiness.lintScript,
    typecheckScript: analysis.webReadiness.typecheckScript,
    testScript: analysis.webReadiness.testScript
  });

  if (!inputs.android) {
    throw new LaunchFlowError(
      "Android pipeline is not configured in launchflow.yml.",
      "ANDROID_PIPELINE_NOT_CONFIGURED"
    );
  }

  const activeIntent: PreTriggerReleaseIntent | null = getActiveReleaseIntent(
    canonicalRoot,
    storeOptions
  );

  if (flags.reconcile) {
    const versionRecovery = recoverPendingVersionTransaction(canonicalRoot, storeOptions);

    if (!activeIntent) {
      if (versionRecovery.recovered) {
        const payload = {
          reconciled: true,
          versionRecovery,
          activeIntent: null,
          nextAction: "Version transaction recovered cleanly. You may start a new release."
        };
        if (context.json && writeRawJson) {
          writeRawJson(JSON.stringify(payload, null, 2));
        } else {
          logger.info(`Recovered pending version transaction (${versionRecovery.action}).`);
        }
        return {
          success: true,
          command: "release",
          summary: `Recovered pending version transaction (${versionRecovery.action}).`,
          permissionLevel: "local-write",
          implemented: true,
          phase: "M2 (Android Release Automation)",
          data: payload
        };
      }
      throw new LaunchFlowError(
        "No active Android release intent or pending version transaction found to reconcile.",
        "NO_ACTIVE_RELEASE_INTENT"
      );
    }

    if (
      activeIntent.state === "INTENT_CREATED" ||
      activeIntent.state === "VERSION_BUMP_IN_PROGRESS"
    ) {
      clearActiveReleaseIntent(canonicalRoot, storeOptions);
      const payload = {
        reconciled: true,
        intentId: activeIntent.intentId,
        previousState: activeIntent.state,
        recoveredState: "FAILED_ROLLED_BACK",
        versionRecovery,
        nextAction: "Local version state rolled back cleanly. Retry `launchflow release android`."
      };
      if (context.json && writeRawJson) {
        writeRawJson(JSON.stringify(payload, null, 2));
      } else {
        logger.info(`Rolled back pre-dispatch release intent ${activeIntent.intentId}.`);
      }
      return {
        success: true,
        command: "release",
        summary: `Reconciled pre-dispatch release intent ${activeIntent.intentId} -> FAILED_ROLLED_BACK.`,
        permissionLevel: "local-write",
        implemented: true,
        phase: "M2 (Android Release Automation)",
        data: payload
      };
    }

    if (
      activeIntent.state === "EAS_BUILD_DISPATCHED" ||
      activeIntent.state === "RECONCILIATION_REQUIRED"
    ) {
      const transport: EasRunnerTransport = flags.easTransport ?? {
        runEasJson: async (args, env) => {
          const res = await runProcess({
            executable: process.platform === "win32" ? "eas.cmd" : "eas",
            args,
            workingDirectory: canonicalRoot,
            env
          });
          if (res.exitCode !== 0) {
            throw new LaunchFlowError(
              `EAS read-only reconciliation command failed (exit ${res.exitCode}): ${res.stderr}`,
              "EAS_RECONCILIATION_FAILED"
            );
          }
          return res.stdout;
        }
      };

      const outcome = await reconcileEasBuildDispatch(activeIntent, transport, process.env);

      if (outcome.status === "RECONCILIATION_REQUIRED") {
        const updatedIntent: PreTriggerReleaseIntent = {
          ...activeIntent,
          state: "RECONCILIATION_REQUIRED",
          updatedAt: new Date().toISOString()
        };
        saveActiveReleaseIntent(canonicalRoot, updatedIntent, storeOptions);

        const payload = {
          reconciled: false,
          intentId: activeIntent.intentId,
          state: "RECONCILIATION_REQUIRED",
          reason: outcome.reason,
          candidatesCount: outcome.candidates.length,
          nextAction:
            "Inspect EAS build dashboard manually; never auto-dispatch a duplicate build."
        };
        if (context.json && writeRawJson) {
          writeRawJson(JSON.stringify(payload, null, 2));
        } else {
          logger.warn(`Reconciliation required for ${activeIntent.intentId}: ${outcome.reason}`);
        }
        return {
          success: true,
          command: "release",
          summary: `Release ${activeIntent.intentId} remains in RECONCILIATION_REQUIRED.`,
          permissionLevel: "read-only",
          implemented: true,
          phase: "M2 (Android Release Automation)",
          data: payload
        };
      }

      const matched = outcome.build;
      if (matched.status === "finished") {
        const updatedIntent: PreTriggerReleaseIntent = {
          ...activeIntent,
          easBuildId: matched.buildId,
          apkArtifactUrl: matched.artifactUrl,
          state: "EAS_BUILD_COMPLETED",
          updatedAt: new Date().toISOString()
        };
        saveActiveReleaseIntent(canonicalRoot, updatedIntent, storeOptions);

        const payload = {
          reconciled: true,
          intentId: activeIntent.intentId,
          state: "EAS_BUILD_COMPLETED",
          easBuildId: matched.buildId,
          nextAction:
            "Matched finished EAS build. Remaining GitHub Release publication is gated by Gate 3 (EXTERNAL_ACTIONS_BLOCKED)."
        };
        if (context.json && writeRawJson) {
          writeRawJson(JSON.stringify(payload, null, 2));
        } else {
          logger.info(`Reconciled EAS build ${matched.buildId} (finished).`);
        }
        return {
          success: true,
          command: "release",
          summary: `Reconciled EAS build ${matched.buildId} -> EAS_BUILD_COMPLETED.`,
          permissionLevel: "read-only",
          implemented: true,
          phase: "M2 (Android Release Automation)",
          data: payload
        };
      }

      if (matched.status === "errored" || matched.status === "canceled") {
        saveReleaseRecord(
          canonicalRoot,
          {
            schemaVersion: "1.0",
            intentId: activeIntent.intentId,
            versionName: activeIntent.versionName,
            versionCode: activeIntent.versionCode,
            tag: activeIntent.targetTag,
            buildProfile: activeIntent.buildProfile,
            easBuildId: matched.buildId,
            metadataSynced: false,
            status: "failed",
            completedAt: new Date().toISOString()
          },
          storeOptions
        );
        clearActiveReleaseIntent(canonicalRoot, storeOptions);
        const payload = {
          reconciled: true,
          intentId: activeIntent.intentId,
          state: "FAILED_ROLLED_BACK",
          easBuildId: matched.buildId,
          buildStatus: matched.status,
          nextAction: "EAS build failed/canceled; active intent cleared."
        };
        if (context.json && writeRawJson) {
          writeRawJson(JSON.stringify(payload, null, 2));
        }
        return {
          success: true,
          command: "release",
          summary: `Reconciled failed/canceled EAS build ${matched.buildId} -> FAILED_ROLLED_BACK.`,
          permissionLevel: "local-write",
          implemented: true,
          phase: "M2 (Android Release Automation)",
          data: payload
        };
      }

      // in-progress / in-queue
      const inProgressPayload = {
        reconciled: true,
        intentId: activeIntent.intentId,
        state: "EAS_BUILD_DISPATCHED",
        easBuildId: matched.buildId,
        buildStatus: matched.status,
        nextAction: "Wait for EAS build to finish and re-run `--reconcile`."
      };
      if (context.json && writeRawJson) {
        writeRawJson(JSON.stringify(inProgressPayload, null, 2));
      }
      return {
        success: true,
        command: "release",
        summary: `EAS build ${matched.buildId} is currently ${matched.status}.`,
        permissionLevel: "read-only",
        implemented: true,
        phase: "M2 (Android Release Automation)",
        data: inProgressPayload
      };
    }

    // States that require external GitHub publication remain blocked by Gate 3
    if (
      activeIntent.state === "APK_VERIFIED" ||
      activeIntent.state === "GITHUB_RELEASE_CREATED" ||
      activeIntent.state === "EAS_BUILD_COMPLETED"
    ) {
      throw new LaunchFlowError(
        `Cannot resume external GitHub Release / publication actions for intent ${activeIntent.intentId} (state: ${activeIntent.state}) while Gate 3 is strictly locked.`,
        "EXTERNAL_ACTIONS_BLOCKED",
        "Gate 3 remains locked for live GitHub Release mutations."
      );
    }

    const fallbackPayload = {
      reconciled: false,
      intentId: activeIntent.intentId,
      state: activeIntent.state
    };
    if (context.json && writeRawJson) {
      writeRawJson(JSON.stringify(fallbackPayload, null, 2));
    }
    return {
      success: true,
      command: "release",
      summary: `Inspected active Android release intent ${activeIntent.intentId} (${activeIntent.state}).`,
      permissionLevel: "read-only",
      implemented: true,
      phase: "M2 (Android Release Automation)",
      data: fallbackPayload
    };
  }

  if (activeIntent) {
    throw new LaunchFlowError(
      `An unresolved Android release intent (${activeIntent.intentId}, state: ${activeIntent.state}) already exists.`,
      "ACTIVE_RELEASE_INTENT_EXISTS",
      "Run `launchflow release android --reconcile` to inspect or recover the active intent."
    );
  }

  const bump = flags.bump ?? "patch";
  if (bump !== "patch" && bump !== "minor" && bump !== "major") {
    throw new LaunchFlowError(
      `Invalid --bump "${bump}". Allowed values: patch, minor, major.`,
      "INVALID_RELEASE_OPTIONS"
    );
  }

  const buildProfile = flags.profile ?? inputs.android.buildProfile;
  const androidInput = { ...inputs.android, buildProfile };
  const versionState = inspectAndroidVersionState(canonicalRoot, bump);
  const plan = createAndroidExecutionPlan(androidInput, {
    projectName: config.name,
    canonicalProjectRoot: canonicalRoot,
    environment: process.env
  });

  if (context.dryRun) {
    const execReport = await executePipelinePlan(plan, {
      canonicalProjectRoot: canonicalRoot,
      workingDirectory: context.cwd,
      dryRun: true,
      logger,
      environment: process.env
    });

    const dryRunData = {
      dryRun: true,
      versionState: {
        currentVersionName: versionState.currentVersionName,
        currentVersionCode: versionState.currentVersionCode,
        nextVersionName: versionState.nextVersionName,
        nextVersionCode: versionState.nextVersionCode
      },
      buildProfile,
      planHash: plan.planHash,
      execution: execReport
    };

    if (context.json && writeRawJson) {
      writeRawJson(JSON.stringify(dryRunData, null, 2));
    } else {
      logger.info(
        `[dry-run] Android release plan: ${versionState.currentVersionName} (${versionState.currentVersionCode}) -> ${versionState.nextVersionName} (${versionState.nextVersionCode}) [profile: ${buildProfile}]`
      );
      logger.info(`[dry-run] planHash: ${plan.planHash}`);
    }

    return {
      success: true,
      command: "release",
      summary: `[dry-run] Simulated Android release ${versionState.nextVersionName} (${versionState.nextVersionCode}).`,
      permissionLevel: "read-only",
      implemented: true,
      phase: "M2 (Android Release Automation)",
      data: dryRunData
    };
  }

  if (!flags.approve) {
    throw new LaunchFlowError(
      "Explicit --approve flag is required before executing an Android release.",
      "RELEASE_APPROVAL_REQUIRED",
      "Run with --dry-run to preview or pass --approve to authorize the release plan."
    );
  }

  const intentId = `rel-${Date.now()}`;
  const approvalToken = issueReleaseApprovalToken(
    {
      workspaceId: config.name,
      canonicalProjectRoot: canonicalRoot,
      planHash: plan.planHash,
      intentId,
      versionName: versionState.nextVersionName,
      versionCode: versionState.nextVersionCode,
      buildProfile,
      targetTag: `v${versionState.nextVersionName}`
    },
    { stateRootDir: storeOptions.stateRootDir }
  );

  const releaseIntent: PreTriggerReleaseIntent = {
    schemaVersion: "1.0",
    intentId,
    idempotencyKey: computeReleaseIdempotencyKey({
      planHash: plan.planHash,
      versionName: versionState.nextVersionName,
      versionCode: versionState.nextVersionCode,
      buildProfile
    }),
    planHash: plan.planHash,
    approvalTokenId: approvalToken.tokenId,
    applicationId: androidInput.applicationId ?? undefined,
    versionName: versionState.nextVersionName,
    versionCode: versionState.nextVersionCode,
    previousVersionName: versionState.currentVersionName,
    previousVersionCode: versionState.currentVersionCode,
    buildProfile,
    targetTag: `v${versionState.nextVersionName}`,
    state: "INTENT_CREATED",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  const artifacts = new Map<string, unknown>();
  artifacts.set("android.release.intent", releaseIntent);
  artifacts.set("android.release.bumpType", bump);

  // Execute DAG; Gate 3 (EXTERNAL_ACTIONS_BLOCKED) remains strictly enforced at external-actions steps!
  const report = await executePipelinePlan(plan, {
    canonicalProjectRoot: canonicalRoot,
    workingDirectory: context.cwd,
    dryRun: false,
    logger,
    environment: process.env,
    artifacts,
    stateStoreOptions: storeOptions
  });

  if (report.status !== "completed") {
    const failedStep = report.stepRecords.find(
      (r) => r.status === "failed" || r.errorCode !== undefined || r.error !== undefined
    );
    const errCode =
      failedStep?.errorCode ??
      (failedStep?.permissionLevel === "external-actions"
        ? "EXTERNAL_ACTIONS_BLOCKED"
        : "RELEASE_EXECUTION_FAILED");
    const errMsg =
      failedStep?.error ??
      failedStep?.errorMessage ??
      `Android release execution ended with status "${report.status}".`;
    throw new LaunchFlowError(errMsg, errCode);
  }

  const resultData = {
    approvalTokenId: approvalToken.tokenId,
    planHash: plan.planHash,
    report
  };
  if (context.json && writeRawJson) {
    writeRawJson(JSON.stringify(resultData, null, 2));
  }

  return {
    success: true,
    command: "release",
    summary: `Android release executed for ${versionState.nextVersionName} (${versionState.nextVersionCode}).`,
    permissionLevel: "external-actions",
    implemented: true,
    phase: "M2 (Android Release Automation)",
    data: resultData
  };
}

export function executeStatusCommand(
  context: CliExecutionContext,
  logger: Logger,
  storeOptions: StateStoreOptions = {},
  writeRawJson?: (jsonText: string) => void
): CommandExecutionResult<{
  workspace: string;
  configFile: string | null;
  stateDirectory: string;
  snapshotsCount: number;
  historyEventsCount: number;
  latestSnapshotId: string | null;
}> {
  const candidates = [DEFAULT_CONFIG_FILENAME, ...ALTERNATE_CONFIG_FILENAMES];
  let detectedConfig: string | null = null;

  for (const filename of candidates) {
    if (fs.existsSync(path.join(context.cwd, filename))) {
      detectedConfig = filename;
      break;
    }
  }

  const stateDirectory = resolveWorkspaceStateDir(context.cwd, storeOptions);
  const snapshots = listWorkspaceSnapshots(context.cwd, storeOptions);
  const history = readWorkspaceHistory(context.cwd, storeOptions);
  const latestSnapshotId =
    snapshots.length > 0 ? (snapshots[snapshots.length - 1]?.snapshotId ?? null) : null;

  const canonicalProjectRoot = resolveCanonicalProjectRoot(context.cwd);
  const latestDeployment = getLatestDeploymentRecord(
    canonicalProjectRoot,
    storeOptions
  );
  const activeIntent = getActivePreTriggerIntent(
    canonicalProjectRoot,
    storeOptions
  );

  const statusData = {
    workspace: context.cwd,
    configFile: detectedConfig,
    stateDirectory,
    snapshotsCount: snapshots.length,
    historyEventsCount: history.length,
    latestSnapshotId,
    deployment: latestDeployment ?? null,
    activeIntent: activeIntent ?? null
  };

  if (context.json) {
    if (writeRawJson) {
      writeRawJson(JSON.stringify(statusData, null, 2));
    }
    return {
      success: true,
      command: "status",
      summary: detectedConfig
        ? `LaunchFlow configuration detected (${detectedConfig}); ${snapshots.length} snapshot(s) on record.`
        : "No LaunchFlow configuration found in workspace.",
      permissionLevel: "read-only",
      implemented: true,
      phase: "Phase 6.2",
      data: statusData
    };
  }

  logger.info(`LaunchFlow Workspace Status (${context.cwd})`);
  logger.divider();
  logger.info(`Configuration file : ${detectedConfig ?? "Not configured (run `launchflow init` or `launchflow preview`)"}`);
  logger.info(`User State Dir     : ${stateDirectory}`);
  logger.info(`Snapshots Stored   : ${snapshots.length}${latestSnapshotId ? ` (latest: ${latestSnapshotId})` : ""}`);
  logger.info(`Audit History      : ${history.length} event(s)`);

  if (latestDeployment) {
    logger.divider();
    logger.info(
      `Web Deployment     : ${latestDeployment.provider.toUpperCase()} (${latestDeployment.environment}) — state: ${latestDeployment.state}`
    );
    logger.info(`  Deployment ID    : ${latestDeployment.remoteDeploymentId}`);
    logger.info(`  Deployment URL   : ${latestDeployment.deploymentUrl}`);
    if (latestDeployment.runId) {
      logger.info(`  Run ID           : ${latestDeployment.runId}`);
    }
    if (latestDeployment.verificationResult) {
      logger.info(
        `  Health Check     : ${latestDeployment.verificationResult.status} (HTTP ${latestDeployment.verificationResult.httpStatusCode ?? 200})`
      );
    }
  }

  if (activeIntent) {
    logger.divider();
    logger.warn(
      `Active Intent      : [UNRESOLVED] ${activeIntent.intentId} (${activeIntent.targetEnvironment})`
    );
    logger.warn(
      `  Action Required  : Run \`launchflow run web --reconcile-attach <remoteDeploymentId>\` or \`launchflow run web --reconcile-abort\``
    );
  }

  logger.divider();
  logger.info(`Engine Phase       : Phase 6.2 (Web Deployment — Vercel Provider)`);
  logger.divider();

  return {
    success: true,
    command: "status",
    summary: detectedConfig
      ? `LaunchFlow configuration detected (${detectedConfig}).`
      : "No LaunchFlow configuration found in workspace.",
    permissionLevel: "read-only",
    implemented: true,
    phase: "Phase 6.2",
    data: statusData
  };
}
