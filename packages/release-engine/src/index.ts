export const PACKAGE_NAME = "@launchflow/release-engine" as const;
export const IMPLEMENTED = true as const;

export {
  consumeReleaseApprovalToken,
  issueReleaseApprovalToken,
  loadConsumedReleaseTokens,
  verifyReleaseApprovalToken,
  type IssueReleaseTokenInput,
  type ReleaseApprovalToken,
  type ReleaseTokenVerificationContext
} from "./release-approval.js";

export {
  clearActiveReleaseIntent,
  computeReleaseIdempotencyKey,
  getActiveReleaseIntent,
  getLatestReleaseRecord,
  resolveAndroidReleaseStateDir,
  saveActiveReleaseIntent,
  saveReleaseRecord,
  type AndroidReleasePhaseState,
  type PreTriggerReleaseIntent,
  type ReleaseRecord
} from "./release-store.js";

export {
  parseEasBuildJsonOutput,
  reconcileEasBuildDispatch,
  type EasBuildResult,
  type EasBuildStatus,
  type EasReconciliationOutcome,
  type EasRunnerTransport
} from "./eas-client.js";

export {
  DEFAULT_MAX_APK_BYTES,
  downloadAndVerifyApk,
  inspectApkZipEntries,
  type ApkVerificationOptions,
  type VerifiedApkManifest
} from "./apk-verifier.js";
