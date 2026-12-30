import fs from "node:fs";
import type {
  FileChangeClassification,
  FileDiffEntry,
  FileSnapshotState,
  GeneratedConfigBundle,
  SnapshotRecord,
  WorkspaceDiffPreview
} from "@launchflow/core";
import {
  assertNoCaseCollisionsInBundle,
  computePlanFingerprint,
  resolveCanonicalProjectRoot,
  validateAndResolveSafeTargetPath
} from "@launchflow/permissions";
import { createUnifiedDiff, hashContentSha256 } from "./unified-diff.js";

export interface BuildApplyDiffOptions {
  /**
   * Optional map of expected `before` SHA-256 hashes (`relativePath -> sha256 | null`)
   * from an earlier preview. If the current disk file differs from `expectedBeforeHashes`,
   * it is classified as `conflict` (external modification detected).
   */
  readonly expectedBeforeHashes?: Readonly<Record<string, string | null>>;
}

/**
 * Reads the current on-disk state of a validated safe file path in read-only mode.
 */
export function readCurrentFileSnapshotState(absolutePath: string): FileSnapshotState {
  if (!fs.existsSync(absolutePath)) {
    return {
      exists: false,
      content: null,
      sha256: null,
      byteLength: 0
    };
  }

  const rawContent = fs.readFileSync(absolutePath, "utf8").replace(/\r\n/g, "\n");
  return {
    exists: true,
    content: rawContent,
    sha256: hashContentSha256(rawContent),
    byteLength: Buffer.byteLength(rawContent, "utf8")
  };
}

function summarizeCounts(
  entries: readonly FileDiffEntry[]
): WorkspaceDiffPreview["summaryCounts"] {
  let create = 0;
  let update = 0;
  let keepExisting = 0;
  let unchanged = 0;
  let conflict = 0;
  let deleteOnRevert = 0;
  let restoreOnRevert = 0;

  for (const entry of entries) {
    switch (entry.classification) {
      case "create":
        create += 1;
        break;
      case "update":
        update += 1;
        break;
      case "keep-existing":
        keepExisting += 1;
        break;
      case "unchanged":
        unchanged += 1;
        break;
      case "conflict":
        conflict += 1;
        break;
      case "delete-on-revert":
        deleteOnRevert += 1;
        break;
      case "restore-on-revert":
        restoreOnRevert += 1;
        break;
    }
  }

  return {
    create,
    update,
    keepExisting,
    unchanged,
    conflict,
    deleteOnRevert,
    restoreOnRevert
  };
}

/**
 * Builds an in-memory, 100% read-only `WorkspaceDiffPreview` for applying a `GeneratedConfigBundle`.
 * Validates all target paths, detects external modifications and conflicts, and computes the cryptographic `planHash`.
 */
export function buildApplyDiffPreview(
  bundle: GeneratedConfigBundle,
  options: BuildApplyDiffOptions = {}
): WorkspaceDiffPreview {
  const canonicalProjectRoot = resolveCanonicalProjectRoot(bundle.rootDir);
  assertNoCaseCollisionsInBundle(bundle.files.map((f) => f.relativePath));

  const diffEntries: FileDiffEntry[] = [];

  for (const file of bundle.files) {
    const resolved = validateAndResolveSafeTargetPath(canonicalProjectRoot, file.relativePath);
    const beforeState = readCurrentFileSnapshotState(resolved.absoluteTargetPath);

    let classification: FileChangeClassification;
    let conflictReason: string | undefined;
    let afterState: FileSnapshotState;

    // Check if an external modification occurred since an earlier baseline preview
    const hasExpectedBaseline =
      options.expectedBeforeHashes !== undefined &&
      Object.prototype.hasOwnProperty.call(
        options.expectedBeforeHashes,
        resolved.normalizedRelativePath
      );

    const expectedBeforeSha = hasExpectedBaseline
      ? (options.expectedBeforeHashes![resolved.normalizedRelativePath] ?? null)
      : undefined;

    if (hasExpectedBaseline && beforeState.sha256 !== expectedBeforeSha) {
      classification = "conflict";
      conflictReason = `File "${resolved.normalizedRelativePath}" was modified externally on disk after preview (expected hash ${expectedBeforeSha ?? "non-existent"}, found ${beforeState.sha256 ?? "non-existent"}).`;
      afterState = {
        exists: true,
        content: file.proposedContent,
        sha256: file.proposedSha256,
        byteLength: Buffer.byteLength(file.proposedContent, "utf8")
      };
    } else if (!beforeState.exists) {
      classification = "create";
      afterState = {
        exists: true,
        content: file.proposedContent,
        sha256: file.proposedSha256,
        byteLength: Buffer.byteLength(file.proposedContent, "utf8")
      };
    } else if (beforeState.sha256 === file.proposedSha256) {
      classification = "unchanged";
      afterState = beforeState;
    } else if (!file.allowUpdateIfExists) {
      classification = "keep-existing";
      afterState = beforeState;
    } else {
      classification = "update";
      afterState = {
        exists: true,
        content: file.proposedContent,
        sha256: file.proposedSha256,
        byteLength: Buffer.byteLength(file.proposedContent, "utf8")
      };
    }

    const diffResult =
      classification === "keep-existing" || classification === "unchanged"
        ? {
            unifiedDiff: `--- a/${resolved.normalizedRelativePath}\n+++ b/${resolved.normalizedRelativePath}\n@@ ${classification} (no changes) @@`,
            addedLines: 0,
            removedLines: 0
          }
        : createUnifiedDiff(
            resolved.normalizedRelativePath,
            beforeState.content,
            afterState.content
          );

    diffEntries.push({
      relativePath: resolved.normalizedRelativePath,
      pipeline: file.pipeline,
      purpose: file.purpose,
      classification,
      before: beforeState,
      after: afterState,
      unifiedDiff: diffResult.unifiedDiff,
      addedLines: diffResult.addedLines,
      removedLines: diffResult.removedLines,
      ...(conflictReason ? { conflictReason } : {})
    });
  }

  diffEntries.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  const planHash = computePlanFingerprint({
    schemaVersion: "1.0",
    operationKind: "apply",
    permissionLevel: "local-write",
    canonicalProjectRoot,
    files: diffEntries
  });

  const summaryCounts = summarizeCounts(diffEntries);

  return {
    schemaVersion: "1.0",
    operationKind: "apply",
    permissionLevel: "local-write",
    canonicalProjectRoot,
    projectName: bundle.projectName,
    selectedTarget: bundle.selectedTarget,
    planHash,
    hasConflicts: summaryCounts.conflict > 0,
    hasActionableChanges: summaryCounts.create > 0 || summaryCounts.update > 0,
    files: diffEntries,
    summaryCounts
  };
}

/**
 * Builds an in-memory, 100% read-only `WorkspaceDiffPreview` for reverting a `SnapshotRecord`.
 * Verifies that every file modified by that snapshot still matches `file.after.sha256` on disk.
 * If a user modified a file after `apply`, marks it as `conflict` so `revert` never overwrites user work.
 */
export function buildRevertDiffPreview(snapshot: SnapshotRecord): WorkspaceDiffPreview {
  const canonicalProjectRoot = resolveCanonicalProjectRoot(snapshot.canonicalProjectRoot);
  assertNoCaseCollisionsInBundle(snapshot.files.map((f) => f.relativePath));

  const diffEntries: FileDiffEntry[] = [];

  for (const snapFile of snapshot.files) {
    const resolved = validateAndResolveSafeTargetPath(canonicalProjectRoot, snapFile.relativePath);
    const currentDiskState = readCurrentFileSnapshotState(resolved.absoluteTargetPath);

    // Files that were not modified by apply (`keep-existing` / `unchanged`) do not get reverted
    if (!snapFile.modifiedByApply) {
      diffEntries.push({
        relativePath: resolved.normalizedRelativePath,
        pipeline: snapFile.pipeline,
        purpose: `Not modified by snapshot ${snapshot.snapshotId} (preserved)`,
        classification: "keep-existing",
        before: currentDiskState,
        after: currentDiskState,
        unifiedDiff: `--- a/${resolved.normalizedRelativePath}\n+++ b/${resolved.normalizedRelativePath}\n@@ keep-existing @@`,
        addedLines: 0,
        removedLines: 0
      });
      continue;
    }

    // Verify current disk state matches what the snapshot applied (`snapFile.after.sha256`)
    if (
      currentDiskState.exists !== snapFile.after.exists ||
      currentDiskState.sha256 !== snapFile.after.sha256
    ) {
      const diffResult = createUnifiedDiff(
        resolved.normalizedRelativePath,
        currentDiskState.content,
        snapFile.before.content
      );
      diffEntries.push({
        relativePath: resolved.normalizedRelativePath,
        pipeline: snapFile.pipeline,
        purpose: `Conflict while preparing revert of snapshot ${snapshot.snapshotId}`,
        classification: "conflict",
        before: currentDiskState,
        after: snapFile.before,
        unifiedDiff: diffResult.unifiedDiff,
        addedLines: diffResult.addedLines,
        removedLines: diffResult.removedLines,
        conflictReason: `File "${resolved.normalizedRelativePath}" was modified externally after snapshot "${snapshot.snapshotId}" was applied. LaunchFlow refuses to overwrite newer user changes.`
      });
      continue;
    }

    const classification: FileChangeClassification = snapFile.before.exists
      ? "restore-on-revert"
      : "delete-on-revert";

    const diffResult = createUnifiedDiff(
      resolved.normalizedRelativePath,
      currentDiskState.content,
      snapFile.before.content
    );

    diffEntries.push({
      relativePath: resolved.normalizedRelativePath,
      pipeline: snapFile.pipeline,
      purpose:
        classification === "delete-on-revert"
          ? `Remove file created by snapshot ${snapshot.snapshotId}`
          : `Restore file to state prior to snapshot ${snapshot.snapshotId}`,
      classification,
      before: currentDiskState,
      after: snapFile.before,
      unifiedDiff: diffResult.unifiedDiff,
      addedLines: diffResult.addedLines,
      removedLines: diffResult.removedLines
    });
  }

  diffEntries.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  const planHash = computePlanFingerprint({
    schemaVersion: "1.0",
    operationKind: "revert",
    permissionLevel: "local-write",
    canonicalProjectRoot,
    files: diffEntries
  });

  const summaryCounts = summarizeCounts(diffEntries);

  return {
    schemaVersion: "1.0",
    operationKind: "revert",
    permissionLevel: "local-write",
    canonicalProjectRoot,
    projectName: snapshot.projectName,
    selectedTarget: snapshot.selectedTarget,
    referencedSnapshotId: snapshot.snapshotId,
    planHash,
    hasConflicts: summaryCounts.conflict > 0,
    hasActionableChanges:
      summaryCounts.deleteOnRevert > 0 || summaryCounts.restoreOnRevert > 0,
    files: diffEntries,
    summaryCounts
  };
}

