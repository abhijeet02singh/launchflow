import { generateConfigBundleFromPlan } from "@launchflow/config";
import type {
  CliExecutionContext,
  CommandExecutionResult,
  ConsolidatedProjectOrchestrationPlan,
  MongoTransportDriver,
  SetupProviderAdapter,
  WorkspaceDiffPreview
} from "@launchflow/core";
import { buildApplyDiffPreview } from "@launchflow/diff-engine";
import { analyzeProject } from "@launchflow/detector";
import type { Logger } from "@launchflow/logger";
import {
  evaluateTargetCompatibility,
  evaluateWebProviders,
  runSetupWizard,
  type ExecutionSession,
  type PromptAdapter
} from "@launchflow/setup-engine";

export interface PreviewAndApplyFlags {
  readonly target?: string;
  readonly webProvider?: string;
  readonly androidProvider?: string;
  readonly branch?: string;
  readonly nonInteractive?: boolean;
  readonly approve?: boolean;
  readonly stateDir?: string;
  readonly localState?: boolean;
  readonly promptAdapter?: PromptAdapter;
  // Orchestrated setup options
  readonly orchestrated?: boolean;
  readonly orchestrationPlan?: ConsolidatedProjectOrchestrationPlan;
  readonly session?: ExecutionSession;
  readonly adapters?: Record<string, SetupProviderAdapter>;
  readonly mongoTransportDriver?: MongoTransportDriver;
  readonly mongoTransportDriverFactory?: () => MongoTransportDriver;
  readonly simulateMissingDriver?: boolean;
  readonly mongoVerificationDeadlineMs?: number;
  readonly signal?: AbortSignal;
}

/**
 * Resolves a SetupPlan for `preview` or `apply` in read-only mode.
 * If `--target` / `--web-provider` are not explicitly passed in non-interactive mode,
 * uses safe recommended defaults from `evaluateTargetCompatibility` when unambiguous.
 */
export async function resolvePlanForPreviewOrApply(
  cwd: string,
  flags: PreviewAndApplyFlags
) {
  const analysis = analyzeProject(cwd);
  const compat = evaluateTargetCompatibility(analysis);

  const resolvedTarget = flags.target ?? compat.recommendedTarget ?? undefined;
  let resolvedWebProvider = flags.webProvider;

  if (
    !resolvedWebProvider &&
    (resolvedTarget === "web" || resolvedTarget === "both")
  ) {
    const webProviders = evaluateWebProviders(analysis);
    const recommendedWeb =
      webProviders.find((p) => p.compatible && p.implemented && p.recommended) ??
      webProviders.find((p) => p.compatible && p.implemented);
    if (recommendedWeb) {
      resolvedWebProvider = recommendedWeb.provider;
    }
  }

  return runSetupWizard({
    cwd,
    precomputedAnalysis: analysis,
    ...(resolvedTarget !== undefined ? { targetArg: resolvedTarget } : {}),
    ...(resolvedWebProvider !== undefined ? { webProvider: resolvedWebProvider } : {}),
    ...(flags.androidProvider !== undefined ? { androidProvider: flags.androidProvider } : {}),
    ...(flags.branch !== undefined ? { deploymentBranch: flags.branch } : {}),
    nonInteractive: flags.nonInteractive ?? flags.promptAdapter === undefined,
    ...(flags.promptAdapter ? { promptAdapter: flags.promptAdapter } : {})
  });
}

export function renderDiffPreviewToLogger(
  preview: WorkspaceDiffPreview,
  logger: Logger
): void {
  logger.info(
    `LaunchFlow Configuration Diff Preview — ${preview.projectName} (operation: ${preview.operationKind.toUpperCase()})`
  );
  logger.divider();
  logger.info(`Project Root      : ${preview.canonicalProjectRoot}`);
  logger.info(`Permission Scope  : ${preview.permissionLevel} (External actions strictly blocked)`);
  logger.info(`Plan Fingerprint  : ${preview.planHash}`);
  logger.info(
    `Summary Counts    : create=${preview.summaryCounts.create}, update=${preview.summaryCounts.update}, keep-existing=${preview.summaryCounts.keepExisting}, unchanged=${preview.summaryCounts.unchanged}, conflict=${preview.summaryCounts.conflict}`
  );
  logger.divider();

  for (const file of preview.files) {
    const label = file.classification.toUpperCase();
    logger.info(
      `[${label}] ${file.relativePath} (+${file.addedLines} / -${file.removedLines} lines) — ${file.purpose}`
    );
    if (file.conflictReason) {
      logger.error(`  CONFLICT: ${file.conflictReason}`);
    }
    if (
      file.classification === "create" ||
      file.classification === "update" ||
      file.classification === "delete-on-revert" ||
      file.classification === "restore-on-revert"
    ) {
      for (const line of file.unifiedDiff.split("\n")) {
        logger.info(`  ${line}`);
      }
    }
  }
  logger.divider();
}

/**
 * Executes `launchflow preview` in 100% read-only in-memory mode.
 * Never creates state directories, snapshots, or project files.
 */
export async function executePreviewCommand(
  context: CliExecutionContext,
  logger: Logger,
  flags: PreviewAndApplyFlags = {},
  writeRawJson?: (jsonText: string) => void
): Promise<CommandExecutionResult<WorkspaceDiffPreview>> {
  const plan = await resolvePlanForPreviewOrApply(context.cwd, flags);
  const bundle = generateConfigBundleFromPlan(plan);
  const preview = buildApplyDiffPreview(bundle);

  if (context.json) {
    if (writeRawJson) {
      writeRawJson(JSON.stringify(preview, null, 2));
    }
    return {
      success: !preview.hasConflicts,
      command: "preview",
      summary: `Preview generated (planHash: ${preview.planHash.slice(0, 12)}, files: ${preview.files.length}).`,
      permissionLevel: "read-only",
      implemented: true,
      phase: "Phase 4",
      data: preview
    };
  }

  renderDiffPreviewToLogger(preview, logger);
  logger.success(
    "Read-only preview complete. Zero project files or state files were created or modified."
  );

  return {
    success: !preview.hasConflicts,
    command: "preview",
    summary: `Preview generated (planHash: ${preview.planHash.slice(0, 12)}, files: ${preview.files.length}).`,
    permissionLevel: "read-only",
    implemented: true,
    phase: "Phase 4",
    data: preview
  };
}

