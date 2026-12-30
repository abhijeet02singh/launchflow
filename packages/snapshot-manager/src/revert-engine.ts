import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  LaunchFlowError,
  type ApprovalToken,
  type FileSnapshotState,
  type RevertExecutionReport,
  type SnapshotRecord
} from "@launchflow/core";
import { buildRevertDiffPreview } from "@launchflow/diff-engine";
import {
  assertPermissionAllowed,
  validateAndResolveSafeTargetPath,
  verifyAndConsumeApprovalToken,
  verifyApprovalToken
} from "@launchflow/permissions";
import { atomicReplaceTarget } from "./atomic-replace.js";
import {
  appendWorkspaceHistoryEntry,
  loadConsumedApprovalTokens,
  loadVerifiedSnapshotRecord,
  recordConsumedApprovalToken,
  resolveWorkspaceStateDir,
  type StateStoreOptions
} from "./state-store.js";

export interface RevertEngineOptions extends StateStoreOptions {
  /**
   * Optional test hook to simulate a mid-revert write/delete failure on a specific relative path
   * and verify automatic revert journal rollback.
   */
  readonly faultInjectionFailOnPath?: string;
  /**
   * Optional test hook to simulate a history persistence failure after files are reverted.
   */
  readonly faultInjectionFailHistorySave?: boolean;
}

interface RevertJournalEntry {
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly preRevertState: FileSnapshotState;
  readonly createdDirectories: readonly string[];
}

function collectMissingParentDirs(rootDir: string, targetFileAbs: string): string[] {
  const missing: string[] = [];
  let current = path.dirname(targetFileAbs);
  while (current !== rootDir && current.startsWith(rootDir)) {
    if (fs.existsSync(current)) {
      break;
    }
    missing.unshift(current);
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return missing;
}

function cleanEmptyParentDirs(rootDir: string, startDir: string): void {
  let current = startDir;
  while (current !== rootDir && current.startsWith(rootDir)) {
    try {
      if (fs.existsSync(current) && fs.readdirSync(current).length === 0) {
        fs.rmdirSync(current);
        current = path.dirname(current);
      } else {
        break;
      }
    } catch {
      break;
    }
  }
}

function atomicWriteRevertFile(absoluteTargetPath: string, content: string): void {
  const parentDir = path.dirname(absoluteTargetPath);
  fs.mkdirSync(parentDir, { recursive: true });
  const tmpFile = path.join(
    parentDir,
    `.${path.basename(absoluteTargetPath)}.launchflow-rev-tmp-${process.pid}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`
  );
  try {
    const fd = fs.openSync(tmpFile, "w", 0o600);
    try {
      fs.writeFileSync(fd, content, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    atomicReplaceTarget({
      targetPath: absoluteTargetPath,
      stagedPath: tmpFile,
      protectDacl: false
    });
  } catch (err: unknown) {
    if (fs.existsSync(tmpFile)) {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // Best-effort temp cleanup
      }
    }
    throw err;
  }
}

function rollbackRevertJournal(
  journal: readonly RevertJournalEntry[],
  canonicalProjectRoot: string
): readonly string[] {
  const rollbackErrors: string[] = [];

  for (let i = journal.length - 1; i >= 0; i--) {
    const entry = journal[i]!;
    try {
      if (entry.preRevertState.exists && entry.preRevertState.content !== null) {
        atomicWriteRevertFile(entry.absolutePath, entry.preRevertState.content);
      } else if (!entry.preRevertState.exists && fs.existsSync(entry.absolutePath)) {
        fs.unlinkSync(entry.absolutePath);
        cleanEmptyParentDirs(canonicalProjectRoot, path.dirname(entry.absolutePath));
      }

      for (let d = entry.createdDirectories.length - 1; d >= 0; d--) {
        const dirPath = entry.createdDirectories[d]!;
        if (fs.existsSync(dirPath) && fs.readdirSync(dirPath).length === 0) {
          fs.rmdirSync(dirPath);
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      rollbackErrors.push(`Failed to restore pre-revert state for "${entry.relativePath}": ${msg}`);
    }
  }

  return rollbackErrors;
}

/**
 * Safely reverts a verified, immutable `SnapshotRecord` after:
 * 1. Validating the snapshot's schema and SHA-256 `integrityHash`.
 * 2. Recomputing the revert `WorkspaceDiffPreview` and checking that no affected file was modified externally after `apply`.
 * 3. Verifying and consuming a single-use `ApprovalToken` scoped to the revert `planHash`.
 * 4. Restoring modified files or deleting newly created files inside the canonical project root with a rollback journal.
 * 5. Recording a new append-only `revert` `HistoryEntry` while keeping the original `SnapshotRecord` immutable.
 */
export function revertSnapshot(
  projectRoot: string,
  approvalToken: ApprovalToken | undefined | null,
  snapshotId?: string,
  options: RevertEngineOptions = {}
): RevertExecutionReport {
  assertPermissionAllowed("local-write", "revertSnapshot");

  const snapshot: SnapshotRecord = loadVerifiedSnapshotRecord(projectRoot, snapshotId, options);
  const freshRevertPreview = buildRevertDiffPreview(snapshot);

  if (freshRevertPreview.hasConflicts) {
    const conflictDetails = freshRevertPreview.files
      .filter((f) => f.classification === "conflict")
      .map((f) => f.conflictReason ?? f.relativePath)
      .join("; ");

    throw new LaunchFlowError(
      `Cannot revert snapshot "${snapshot.snapshotId}" because external modifications were detected: ${conflictDetails}`,
      "REVERT_CONFLICT_DETECTED",
      "LaunchFlow never silently overwrites newer user changes. Inspect the diff with `launchflow revert --dry-run`."
    );
  }

  const persistedConsumed = loadConsumedApprovalTokens(projectRoot, options);
  verifyApprovalToken(approvalToken, freshRevertPreview, persistedConsumed);

  const stateDirectory = resolveWorkspaceStateDir(projectRoot, options);

  if (!freshRevertPreview.hasActionableChanges) {
    return {
      reverted: false,
      referencedSnapshotId: snapshot.snapshotId,
      revertEventId: "noop",
      restoredFiles: [],
      deletedFiles: [],
      stateDirectory
    };
  }

  verifyAndConsumeApprovalToken(
    approvalToken,
    freshRevertPreview,
    persistedConsumed,
    (tokenId) => recordConsumedApprovalToken(projectRoot, tokenId, options)
  );

  const journal: RevertJournalEntry[] = [];
  const restoredFiles: string[] = [];
  const deletedFiles: string[] = [];
  const revertEventId = `evt-rev-${crypto.randomUUID().slice(0, 8)}`;

  try {
    for (const fileEntry of freshRevertPreview.files) {
      const safePath = validateAndResolveSafeTargetPath(
        freshRevertPreview.canonicalProjectRoot,
        fileEntry.relativePath
      );

      if (
        fileEntry.classification !== "delete-on-revert" &&
        fileEntry.classification !== "restore-on-revert"
      ) {
        continue;
      }

      if (options.faultInjectionFailOnPath === safePath.normalizedRelativePath) {
        throw new Error(
          `Simulated I/O revert failure on "${safePath.normalizedRelativePath}"`
        );
      }

      const createdDirs =
        fileEntry.classification === "restore-on-revert"
          ? collectMissingParentDirs(
              freshRevertPreview.canonicalProjectRoot,
              safePath.absoluteTargetPath
            )
          : [];

      journal.push({
        relativePath: safePath.normalizedRelativePath,
        absolutePath: safePath.absoluteTargetPath,
        preRevertState: fileEntry.before,
        createdDirectories: createdDirs
      });

      if (fileEntry.classification === "delete-on-revert") {
        if (fs.existsSync(safePath.absoluteTargetPath)) {
          fs.unlinkSync(safePath.absoluteTargetPath);
          cleanEmptyParentDirs(
            freshRevertPreview.canonicalProjectRoot,
            path.dirname(safePath.absoluteTargetPath)
          );
        }
        deletedFiles.push(safePath.normalizedRelativePath);
      } else if (fileEntry.classification === "restore-on-revert") {
        for (const dirToCreate of createdDirs) {
          fs.mkdirSync(dirToCreate, { recursive: true });
        }
        atomicWriteRevertFile(safePath.absoluteTargetPath, fileEntry.after.content ?? "");
        restoredFiles.push(safePath.normalizedRelativePath);
      }
    }

    if (options.faultInjectionFailHistorySave) {
      throw new Error("Simulated history persistence failure during revert");
    }

    const timestamp = new Date().toISOString();
    appendWorkspaceHistoryEntry(
      {
        schemaVersion: "1.0",
        eventId: revertEventId,
        eventType: "revert",
        timestamp,
        canonicalProjectRoot: freshRevertPreview.canonicalProjectRoot,
        projectName: snapshot.projectName,
        snapshotId: snapshot.snapshotId,
        planHash: freshRevertPreview.planHash,
        approvalTokenId: approvalToken.tokenId,
        affectedFiles: [...restoredFiles, ...deletedFiles],
        summary: `Reverted snapshot "${snapshot.snapshotId}" (restored ${restoredFiles.length} file(s), removed ${deletedFiles.length} created file(s)).`
      },
      options
    );
  } catch (err: unknown) {
    const rollbackErrors = rollbackRevertJournal(
      journal,
      freshRevertPreview.canonicalProjectRoot
    );
    const reason = err instanceof Error ? err.message : String(err);
    if (rollbackErrors.length > 0) {
      throw new LaunchFlowError(
        `Revert failed (${reason}) and encountered ${rollbackErrors.length} rollback error(s): ${rollbackErrors.join("; ")}`,
        "REVERT_ROLLBACK_FAILED",
        "Inspect workspace files and permissions before retrying."
      );
    }
    throw new LaunchFlowError(
      `Revert failed mid-execution (${reason}). All ${journal.length} affected file(s) were automatically rolled back to their exact pre-revert state.`,
      "REVERT_ROLLED_BACK",
      "Verify disk space and file permissions before retrying `launchflow revert`."
    );
  }

  return {
    reverted: true,
    referencedSnapshotId: snapshot.snapshotId,
    revertEventId,
    restoredFiles,
    deletedFiles,
    stateDirectory
  };
}
