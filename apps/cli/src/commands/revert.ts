import {
  LaunchFlowError,
  type CliExecutionContext,
  type CommandExecutionResult,
  type RevertExecutionReport
} from "@launchflow/core";
import { buildRevertDiffPreview } from "@launchflow/diff-engine";
import type { Logger } from "@launchflow/logger";
import { issueSingleUseApprovalToken } from "@launchflow/permissions";
import {
  InquirerPromptAdapter,
  isInteractiveEnvironment,
  type PromptAdapter
} from "@launchflow/setup-engine";
import {
  loadVerifiedSnapshotRecord,
  revertSnapshot
} from "@launchflow/snapshot-manager";
import { renderDiffPreviewToLogger } from "./preview.js";

export interface RevertCommandFlags {
  readonly nonInteractive?: boolean;
  readonly approve?: boolean;
  readonly stateDir?: string;
  readonly localState?: boolean;
  readonly promptAdapter?: PromptAdapter;
}

/**
 * Executes `launchflow revert [snapshotId]`:
 * 1. Loads and verifies the immutable `SnapshotRecord`.
 * 2. Builds a revert diff preview and checks for external modifications since `apply`.
 * 3. Requests explicit single-use approval (`ApprovalToken` bound to the revert `planHash`).
 * 4. Restores prior file contents or deletes created files safely and appends a `revert` history event.
 */
export async function executeRevertCommand(
  snapshotId: string | undefined,
  context: CliExecutionContext,
  logger: Logger,
  flags: RevertCommandFlags = {},
  writeRawJson?: (jsonText: string) => void
): Promise<CommandExecutionResult<RevertExecutionReport>> {
  const storeOptions = {
    ...(flags.stateDir !== undefined ? { stateRootDir: flags.stateDir } : {}),
    ...(flags.localState !== undefined ? { useProjectLocalState: flags.localState } : {})
  };

  const snapshot = loadVerifiedSnapshotRecord(context.cwd, snapshotId, storeOptions);
  const revertPreview = buildRevertDiffPreview(snapshot);

  if (!context.json) {
    renderDiffPreviewToLogger(revertPreview, logger);
  }

  if (revertPreview.hasConflicts) {
    const reasons = revertPreview.files
      .filter((f) => f.classification === "conflict")
      .map((f) => f.conflictReason ?? f.relativePath)
      .join("; ");
    throw new LaunchFlowError(
      `Cannot revert snapshot "${snapshot.snapshotId}" because external modifications were detected: ${reasons}`,
      "REVERT_CONFLICT_DETECTED",
      "LaunchFlow never overwrites newer user modifications."
    );
  }

  if (context.dryRun) {
    logger.info("Dry-run mode enabled (`--dry-run`): skipping revert execution.");
    return {
      success: true,
      command: snapshotId ? `revert ${snapshotId}` : "revert",
      summary: `Dry-run revert preview for snapshot "${snapshot.snapshotId}" complete.`,
      permissionLevel: "read-only",
      implemented: true,
      phase: "Phase 4"
    };
  }

  let approved = false;
  if (flags.approve === true) {
    approved = true;
  } else if (flags.promptAdapter || (!flags.nonInteractive && isInteractiveEnvironment())) {
    const prompter = flags.promptAdapter ?? new InquirerPromptAdapter();
    const choice = await prompter.select<"approve" | "cancel">({
      message: `Approve reverting snapshot "${snapshot.snapshotId}" (restoring ${revertPreview.summaryCounts.restoreOnRevert} file(s), removing ${revertPreview.summaryCounts.deleteOnRevert} created file(s))?`,
      defaultValue: "approve",
      choices: [
        {
          value: "approve",
          name: "Approve and restore workspace to pre-snapshot state",
          description: "Safely reverts files and records an audit history event."
        },
        {
          value: "cancel",
          name: "Cancel revert",
          description: "Keep current workspace files unchanged."
        }
      ]
    });
    approved = choice === "approve";
  } else {
    throw new LaunchFlowError(
      "Explicit approval is required to revert a snapshot in non-interactive mode.",
      "APPROVAL_REQUIRED",
      "Run `launchflow revert` interactively or pass `--approve`."
    );
  }

  if (!approved) {
    logger.warn("Revert cancelled by user. Workspace files remain unchanged.");
    return {
      success: true,
      command: snapshotId ? `revert ${snapshotId}` : "revert",
      summary: "Revert cancelled by user.",
      permissionLevel: "read-only",
      implemented: true,
      phase: "Phase 4"
    };
  }

  const approvalToken = issueSingleUseApprovalToken(revertPreview);
  const report = revertSnapshot(
    context.cwd,
    approvalToken,
    snapshot.snapshotId,
    storeOptions
  );

  if (context.json) {
    if (writeRawJson) {
      writeRawJson(JSON.stringify(report, null, 2));
    }
    return {
      success: true,
      command: snapshotId ? `revert ${snapshotId}` : "revert",
      summary: `Reverted snapshot "${report.referencedSnapshotId}".`,
      permissionLevel: "local-write",
      implemented: true,
      phase: "Phase 4",
      data: report
    };
  }

  logger.success(
    `Successfully reverted snapshot "${report.referencedSnapshotId}" (event: ${report.revertEventId}).`
  );
  return {
    success: true,
    command: snapshotId ? `revert ${snapshotId}` : "revert",
    summary: `Reverted snapshot "${report.referencedSnapshotId}".`,
    permissionLevel: "local-write",
    implemented: true,
    phase: "Phase 4",
    data: report
  };
}

