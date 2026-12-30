export const PACKAGE_NAME = "@launchflow/permissions" as const;
export const IMPLEMENTED = true as const;

export {
  assertNoCaseCollisionsInBundle,
  resolveCanonicalProjectRoot,
  validateAndResolveSafeTargetPath,
  type SafeResolvedPath
} from "./path-safety.js";

export {
  assertPermissionAllowed,
  computePlanFingerprint,
  issueSingleUseApprovalToken,
  verifyAndConsumeApprovalToken,
  verifyApprovalToken,
  type PlanFingerprintInput
} from "./approval-engine.js";
