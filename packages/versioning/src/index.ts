export const PACKAGE_NAME = "@launchflow/versioning" as const;
export const IMPLEMENTED = true as const;

export {
  GOOGLE_PLAY_MAX_VERSION_CODE,
  bumpAndroidVersionCode,
  bumpSemVer,
  compareSemVer,
  formatSemVer,
  isValidSemVer,
  parseSemVer,
  validateAndroidVersionCode,
  type SemVer
} from "./semver.js";

export {
  applyAndroidVersionBump,
  inspectAndroidVersionState,
  recoverPendingVersionTransaction,
  resolveActiveVersionTxPath,
  resolveVersionTxDir,
  rollbackVersionTransaction,
  type AndroidVersionState,
  type VersionBumpOptions,
  type VersionBumpResult,
  type VersionFileBackupEntry,
  type VersionTransactionJournal,
  type VersionTransactionState
} from "./version-transaction.js";
