import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  LaunchFlowError,
  type ApplyExecutionReport,
  type ApprovalToken,
  type FileSnapshotState,
  type GeneratedConfigBundle
} from "@launchflow/core";
import {
  buildApplyDiffPreview,
  readCurrentFileSnapshotState
} from "@launchflow/diff-engine";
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
  recordConsumedApprovalToken,
  resolveWorkspaceStateDir,
  saveImmutableSnapshotRecord,
  type StateStoreOptions
} from "./state-store.js";

export interface ApplyEngineOptions extends StateStoreOptions {
  /**
   * Optional expected before-hashes from an earlier preview to detect external changes.
   */
  readonly expectedBeforeHashes?: Readonly<Record<string, string | null>>;
  /**
   * Optional test hook to simulate a mid-apply write failure on a specific relative path
   * and verify automatic execution journal rollback.
   */
  readonly faultInjectionFailOnPath?: string;
  /**
   * Optional test hook to simulate a snapshot persistence failure after project files are written.
   */
  readonly faultInjectionFailSnapshotSave?: boolean;
  /**
   * Optional test hook to simulate a history persistence failure after project files and snapshot are written.
   */
  readonly faultInjectionFailHistorySave?: boolean;
}

interface JournalEntry {
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly beforeState: FileSnapshotState;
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

function atomicWriteProjectFile(absoluteTargetPath: string, content: string): void {
  const parentDir = path.dirname(absoluteTargetPath);
  const tmpFile = path.join(
    parentDir,
    `.${path.basename(absoluteTargetPath)}.launchflow-tmp-${process.pid}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`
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

function rollbackFromJournal(
  journal: readonly JournalEntry[],
  createdSnapshotFilePath: string | null
): readonly string[] {
  const rollbackErrors: string[] = [];

  if (createdSnapshotFilePath && fs.existsSync(createdSnapshotFilePath)) {
    try {
      fs.unlinkSync(createdSnapshotFilePath);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      rollbackErrors.push(`Failed to remove orphaned snapshot "${createdSnapshotFilePath}": ${msg}`);
    }
  }

  for (let i = journal.length - 1; i >= 0; i--) {
    const entry = journal[i]!;
    try {
      if (entry.beforeState.exists && entry.beforeState.content !== null) {
        fs.mkdirSync(path.dirname(entry.absolutePath), { recursive: true });
        atomicWriteProjectFile(entry.absolutePath, entry.beforeState.content);
      } else if (!entry.beforeState.exists && fs.existsSync(entry.absolutePath)) {
        fs.unlinkSync(entry.absolutePath);
      }

      // Remove newly created parent directories in reverse order if empty
      for (let d = entry.createdDirectories.length - 1; d >= 0; d--) {
        const dirPath = entry.createdDirectories[d]!;
        if (fs.existsSync(dirPath) && fs.readdirSync(dirPath).length === 0) {
          fs.rmdirSync(dirPath);
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      rollbackErrors.push(`Failed to roll back "${entry.relativePath}": ${msg}`);
    }
  }

  return rollbackErrors;
}

/**
 * Applies a validated `GeneratedConfigBundle` to the workspace only after verifying a single-use
 * `ApprovalToken`. Supports idempotent no-op when all files already match, atomic writes with
 * automatic journal rollback on partial or state-persistence failure, and immutable out-of-project snapshot storage.
 */
export function applyApprovedChanges(
  bundle: GeneratedConfigBundle,
  approvalToken: ApprovalToken | undefined | null,
  options: ApplyEngineOptions = {}
): ApplyExecutionReport {
  assertPermissionAllowed("local-write", "applyApprovedChanges");

  // 1. Build a fresh diff preview from current disk state and verify the approval token
  const freshPreview = buildApplyDiffPreview(
    bundle,
    options.expectedBeforeHashes
      ? { expectedBeforeHashes: options.expectedBeforeHashes }
      : {}
  );

  const persistedConsumed = loadConsumedApprovalTokens(bundle.rootDir, options);
  verifyApprovalToken(approvalToken, freshPreview, persistedConsumed);

  const stateDirectory = resolveWorkspaceStateDir(bundle.rootDir, options);

  // 2. Idempotency check: if all files are already `unchanged` or `keep-existing`, perform a safe no-op
  // without consuming the approval token since no actionable writes occur.
  if (!freshPreview.hasActionableChanges) {
    return {
      applied: false,
      idempotentNoOp: true,
      snapshotId: null,
      planHash: freshPreview.planHash,
      writtenFiles: [],
      preservedFiles: freshPreview.files.map((f) => f.relativePath),
      stateDirectory
    };
  }

  // 3. Consume the single-use approval token atomically before executing actionable writes
  verifyAndConsumeApprovalToken(
    approvalToken,
    freshPreview,
    persistedConsumed,
    (tokenId) => recordConsumedApprovalToken(bundle.rootDir, tokenId, options)
  );

  const journal: JournalEntry[] = [];
  const writtenFiles: string[] = [];
  const preservedFiles: string[] = [];
  let createdSnapshotFilePath: string | null = null;
  let snapshotId: string | null = null;

  try {
    for (const fileEntry of freshPreview.files) {
      // Revalidate path immediately prior to touching disk
      const safePath = validateAndResolveSafeTargetPath(
        freshPreview.canonicalProjectRoot,
        fileEntry.relativePath
      );

      if (
        fileEntry.classification === "keep-existing" ||
        fileEntry.classification === "unchanged"
      ) {
        preservedFiles.push(safePath.normalizedRelativePath);
        continue;
      }

      if (options.faultInjectionFailOnPath === safePath.normalizedRelativePath) {
        throw new Error(
          `Simulated I/O write failure on "${safePath.normalizedRelativePath}"`
        );
      }

      const createdDirs = collectMissingParentDirs(
        freshPreview.canonicalProjectRoot,
        safePath.absoluteTargetPath
      );
      for (const dirToCreate of createdDirs) {
        fs.mkdirSync(dirToCreate, { recursive: true });
      }

      journal.push({
        relativePath: safePath.normalizedRelativePath,
        absolutePath: safePath.absoluteTargetPath,
        beforeState: fileEntry.before,
        createdDirectories: createdDirs
      });

      atomicWriteProjectFile(
        safePath.absoluteTargetPath,
        fileEntry.after.content ?? ""
      );
      writtenFiles.push(safePath.normalizedRelativePath);
    }

    // 4. Verify post-write disk state and persist immutable SnapshotRecord + HistoryEntry inside the rollback boundary
    const timestamp = new Date().toISOString();
    const compactTime = timestamp.replace(/[-:.TZ]/g, "").slice(0, 14);
    snapshotId = `snap-${compactTime}-${crypto.randomUUID().slice(0, 8)}`;

    const snapshotFiles = freshPreview.files.map((f) => {
      const safePath = validateAndResolveSafeTargetPath(
        freshPreview.canonicalProjectRoot,
        f.relativePath
      );
      const verifiedAfter = readCurrentFileSnapshotState(safePath.absoluteTargetPath);
      const classification =
        f.classification === "create" ||
        f.classification === "update" ||
        f.classification === "keep-existing" ||
        f.classification === "unchanged"
          ? f.classification
          : "unchanged";

      return {
        relativePath: safePath.normalizedRelativePath,
        pipeline: f.pipeline,
        classification,
        modifiedByApply: f.classification === "create" || f.classification === "update",
        before: f.before,
        after: verifiedAfter
      };
    });

    if (options.faultInjectionFailSnapshotSave) {
      throw new Error("Simulated snapshot persistence failure after project writes");
    }

    saveImmutableSnapshotRecord(
      {
        schemaVersion: "1.0",
        snapshotId,
        createdAt: timestamp,
        canonicalProjectRoot: freshPreview.canonicalProjectRoot,
        projectName: bundle.projectName,
        selectedTarget: bundle.selectedTarget,
        planHash: freshPreview.planHash,
        approvalTokenId: approvalToken.tokenId,
        files: snapshotFiles
      },
      options
    );
    createdSnapshotFilePath = path.join(stateDirectory, "snapshots", `${snapshotId}.json`);

    if (options.faultInjectionFailHistorySave) {
      throw new Error("Simulated history persistence failure after snapshot creation");
    }

    appendWorkspaceHistoryEntry(
      {
        schemaVersion: "1.0",
        eventId: `evt-${crypto.randomUUID().slice(0, 8)}`,
        eventType: "apply",
        timestamp,
        canonicalProjectRoot: freshPreview.canonicalProjectRoot,
        projectName: bundle.projectName,
        snapshotId,
        planHash: freshPreview.planHash,
        approvalTokenId: approvalToken.tokenId,
        affectedFiles: writtenFiles,
        summary: `Applied ${writtenFiles.length} configuration file(s) for target "${bundle.selectedTarget}" (preserved ${preservedFiles.length} existing file(s)).`
      },
      options
    );
  } catch (err: unknown) {
    const rollbackErrors = rollbackFromJournal(journal, createdSnapshotFilePath);
    const reason = err instanceof Error ? err.message : String(err);
    if (rollbackErrors.length > 0) {
      throw new LaunchFlowError(
        `Apply failed (${reason}) and encountered ${rollbackErrors.length} rollback error(s): ${rollbackErrors.join("; ")}`,
        "APPLY_ROLLBACK_FAILED",
        "Inspect workspace files and permissions before retrying."
      );
    }
    throw new LaunchFlowError(
      `Apply failed mid-execution (${reason}). All ${journal.length} modified file(s) were automatically rolled back to their exact pre-apply state.`,
      "APPLY_ROLLED_BACK",
      "Verify disk space and file permissions before retrying `launchflow apply`."
    );
  }

  return {
    applied: true,
    idempotentNoOp: false,
    snapshotId,
    planHash: freshPreview.planHash,
    writtenFiles,
    preservedFiles,
    stateDirectory
  };
}
