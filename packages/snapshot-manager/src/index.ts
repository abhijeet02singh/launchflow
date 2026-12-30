export const PACKAGE_NAME = "@launchflow/snapshot-manager" as const;
export const IMPLEMENTED = true as const;

export {
  appendWorkspaceHistoryEntry,
  computeSnapshotIntegrityHash,
  listWorkspaceSnapshots,
  loadConsumedApprovalTokens,
  loadVerifiedSnapshotRecord,
  readWorkspaceHistory,
  recordConsumedApprovalToken,
  resolveWorkspaceStateDir,
  saveImmutableSnapshotRecord,
  type StateStoreOptions
} from "./state-store.js";

export {
  applyApprovedChanges,
  type ApplyEngineOptions
} from "./apply-engine.js";

export {
  revertSnapshot,
  type RevertEngineOptions
} from "./revert-engine.js";

export {
  AtomicReplaceError,
  assertSameVolumeDirectories,
  atomicReplaceTarget,
  fsyncFilePath,
  openAndVerifyDirectoryVolume,
  recoverAtomicReplaceJournal,
  setAtomicReplaceTestHook,
  sha256File,
  type AtomicReplaceErrorCode,
  type AtomicReplaceJournalRecord,
  type AtomicReplaceJournalState,
  type AtomicReplaceOptions,
  type AtomicReplaceResult,
  type DirectoryVolumeIdentity,
  type JournalRecoveryResult,
  type NativeReplaceTestHook
} from "./atomic-replace.js";

export {
  WindowsDaclError,
  applyAndVerifyProtectedDacl,
  applyProtectedDaclToHandle,
  checkCurrentProcessAccess,
  getCurrentUserSidBytes,
  verifyProtectedDacl,
  verifyProtectedDaclOnHandle,
  type DaclVerificationResult
} from "./win32/dacl.js";

export {
  checkWindowsProcessLivenessWithIdentity,
  getWindowsProcessIdentity,
  terminateWindowsProcessVerified,
  type TerminateVerifiedResult,
  type WindowsProcessIdentity
} from "./win32/process-identity.js";

