import type {
  CliExecutionContext,
  CommandExecutionResult,
  HistoryEntry,
  SnapshotRecord
} from "@launchflow/core";
import type { Logger } from "@launchflow/logger";
import { resolveCanonicalProjectRoot } from "@launchflow/permissions";
import {
  listDeploymentAuditEvents,
  type DeploymentAuditEvent
} from "@launchflow/providers";
import {
  listWorkspaceSnapshots,
  readWorkspaceHistory,
  resolveWorkspaceStateDir,
  type StateStoreOptions
} from "@launchflow/snapshot-manager";

export interface HistoryCommandOutput {
  readonly stateDirectory: string;
  readonly snapshots: readonly Pick<
    SnapshotRecord,
    "snapshotId" | "createdAt" | "selectedTarget" | "planHash"
  >[];
  readonly history: readonly HistoryEntry[];
  readonly deploymentAuditEvents: readonly DeploymentAuditEvent[];
}

export function executeHistoryCommand(
  context: CliExecutionContext,
  logger: Logger,
  storeOptions: StateStoreOptions = {},
  writeRawJson?: (jsonText: string) => void
): CommandExecutionResult<HistoryCommandOutput> {
  const canonicalProjectRoot = resolveCanonicalProjectRoot(context.cwd);
  const stateDirectory = resolveWorkspaceStateDir(context.cwd, storeOptions);
  const snapshots = listWorkspaceSnapshots(context.cwd, storeOptions);
  const history = readWorkspaceHistory(context.cwd, storeOptions);
  const deploymentAuditEvents = listDeploymentAuditEvents(
    canonicalProjectRoot,
    storeOptions.stateRootDir !== undefined ? { stateRootDir: storeOptions.stateRootDir } : undefined
  );

  const payload: HistoryCommandOutput = {
    stateDirectory,
    snapshots: snapshots.map((s) => ({
      snapshotId: s.snapshotId,
      createdAt: s.createdAt,
      selectedTarget: s.selectedTarget,
      planHash: s.planHash
    })),
    history,
    deploymentAuditEvents
  };

  if (context.json) {
    if (writeRawJson) {
      writeRawJson(JSON.stringify(payload, null, 2));
    }
    return {
      success: true,
      command: "history",
      summary: `Found ${history.length} snapshot event(s) and ${deploymentAuditEvents.length} deployment event(s).`,
      permissionLevel: "read-only",
      implemented: true,
      phase: "Phase 6.2",
      data: payload
    };
  }

  logger.info(`LaunchFlow Snapshot & Audit History (${context.cwd})`);
  logger.divider();
  logger.info(`User State Directory : ${stateDirectory}`);
  logger.info(`Immutable Snapshots  : ${snapshots.length}`);
  logger.info(`Snapshot Events      : ${history.length}`);
  logger.info(`Deployment Events    : ${deploymentAuditEvents.length}`);

  if (history.length > 0) {
    logger.divider();
    logger.info("Configuration History:");
    for (const entry of history) {
      logger.info(
        `• [${entry.timestamp}] ${entry.eventType.toUpperCase()} (${entry.eventId}) — snapshot: ${entry.snapshotId}`
      );
      logger.info(`  ${entry.summary}`);
      logger.info(`  Files: ${entry.affectedFiles.join(", ") || "none"}`);
    }
  }

  if (deploymentAuditEvents.length > 0) {
    logger.divider();
    logger.info("Deployment Audit History:");
    for (const evt of deploymentAuditEvents) {
      logger.info(`• [${evt.timestamp}] ${evt.eventType} (${evt.eventId}) — ${evt.summary}`);
    }
  }

  if (history.length === 0 && deploymentAuditEvents.length === 0) {
    logger.info("No configuration changes or deployments on record for this workspace yet.");
  }
  logger.divider();

  return {
    success: true,
    command: "history",
    summary: `Found ${history.length} snapshot event(s) and ${deploymentAuditEvents.length} deployment event(s).`,
    permissionLevel: "read-only",
    implemented: true,
    phase: "Phase 6.2",
    data: payload
  };
}

