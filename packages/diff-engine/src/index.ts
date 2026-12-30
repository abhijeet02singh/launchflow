export const PACKAGE_NAME = "@launchflow/diff-engine" as const;
export const IMPLEMENTED = true as const;

export {
  createUnifiedDiff,
  hashContentSha256,
  type UnifiedDiffResult
} from "./unified-diff.js";

export {
  buildApplyDiffPreview,
  buildRevertDiffPreview,
  readCurrentFileSnapshotState,
  type BuildApplyDiffOptions
} from "./preview-builder.js";
