import crypto from "node:crypto";
import {
  LaunchFlowError,
  type ApprovalToken,
  type FileDiffEntry,
  type PermissionLevel,
  type WorkspaceDiffPreview
} from "@launchflow/core";

const consumedTokenIdsInMemory = new Set<string>();

/**
 * Enforces the 3-tier permission boundary in Phase 4.
 * `external-actions` (and legacy alias `external-sensitive`) are strictly blocked in Phase 4.
 */
export function assertPermissionAllowed(level: PermissionLevel, operationName: string): void {
  if (level === "external-actions" || level === "external-sensitive") {
    throw new LaunchFlowError(
      `Operation "${operationName}" requires "${level}" permission, which is strictly blocked in Phase 4. External deployments, pushes, and releases are not enabled in this phase.`,
      "EXTERNAL_ACTIONS_BLOCKED",
      "Phase 4 only permits read-only previews and approved local configuration writes (`local-write`)."
    );
  }
}

export interface PlanFingerprintInput {
  readonly schemaVersion: "1.0";
  readonly operationKind: "apply" | "revert";
  readonly permissionLevel: "local-write";
  readonly canonicalProjectRoot: string;
  readonly files: readonly Pick<
    FileDiffEntry,
    "relativePath" | "classification" | "before" | "after"
  >[];
}

/**
 * Computes a deterministic SHA-256 fingerprint (`planHash`) bound to:
 * - schemaVersion
 * - operationKind (`apply` | `revert`)
 * - permissionLevel (`local-write`)
 * - canonicalProjectRoot
 * - sorted normalized relative paths, classifications, beforeExists/beforeHash, and afterExists/afterHash
 */
export function computePlanFingerprint(input: PlanFingerprintInput): string {
  const sortedFiles = [...input.files]
    .map((f) => ({
      relativePath: f.relativePath.replace(/\\/g, "/"),
      classification: f.classification,
      beforeExists: f.before.exists,
      beforeHash: f.before.sha256,
      afterExists: f.after.exists,
      afterHash: f.after.sha256
    }))
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  const canonicalPayload = JSON.stringify({
    schemaVersion: input.schemaVersion,
    operationKind: input.operationKind,
    permissionLevel: input.permissionLevel,
    canonicalProjectRoot: input.canonicalProjectRoot,
    files: sortedFiles
  });

  return crypto.createHash("sha256").update(canonicalPayload, "utf8").digest("hex");
}

/**
 * Issues a single-use `ApprovalToken` scoped to an exact `WorkspaceDiffPreview`.
 * Refuses to issue a token if the preview contains unresolved conflicts.
 */
export function issueSingleUseApprovalToken(preview: WorkspaceDiffPreview): ApprovalToken {
  if (preview.hasConflicts) {
    throw new LaunchFlowError(
      "Cannot issue an approval token for a plan with unresolved file conflicts.",
      "CONFLICTING_PLAN_CANNOT_BE_APPROVED",
      "Resolve file conflicts or run `launchflow preview` again."
    );
  }

  // Recompute planHash internally — never trust a pre-populated string without verification
  const recomputedHash = computePlanFingerprint({
    schemaVersion: "1.0",
    operationKind: preview.operationKind,
    permissionLevel: "local-write",
    canonicalProjectRoot: preview.canonicalProjectRoot,
    files: preview.files
  });

  if (recomputedHash !== preview.planHash) {
    throw new LaunchFlowError(
      "Preview planHash mismatch detected while issuing approval token.",
      "APPROVAL_INVALIDATED"
    );
  }

  return {
    schemaVersion: "1.0",
    tokenId: crypto.randomUUID(),
    operationKind: preview.operationKind,
    permissionLevel: "local-write",
    canonicalProjectRoot: preview.canonicalProjectRoot,
    planHash: recomputedHash,
    approvedFiles: preview.files.map((f) => ({
      relativePath: f.relativePath,
      classification: f.classification,
      beforeHash: f.before.sha256,
      afterHash: f.after.sha256
    })),
    issuedAt: new Date().toISOString()
  };
}

/**
 * Verifies that `token.approvedFiles` matches `freshPreview.files` entry-for-entry
 * (count, ordering, normalized `relativePath`, `classification`, `beforeHash`, and `afterHash`).
 */
function verifyApprovedFilesMatchPreview(
  token: ApprovalToken,
  freshPreview: WorkspaceDiffPreview
): void {
  if (
    !Array.isArray(token.approvedFiles) ||
    token.approvedFiles.length !== freshPreview.files.length
  ) {
    throw new LaunchFlowError(
      `Approval token approvedFiles count (${Array.isArray(token.approvedFiles) ? token.approvedFiles.length : "invalid"}) does not match preview file count (${freshPreview.files.length}).`,
      "APPROVAL_INVALIDATED",
      "Review the updated diff with `launchflow preview` and approve again."
    );
  }

  for (let i = 0; i < freshPreview.files.length; i++) {
    const approvedEntry = token.approvedFiles[i];
    const freshFile = freshPreview.files[i]!;
    if (!approvedEntry) {
      throw new LaunchFlowError(
        `Approval token is missing approvedFiles entry at index ${i}.`,
        "APPROVAL_INVALIDATED"
      );
    }

    const approvedRel = approvedEntry.relativePath.replace(/\\/g, "/");
    const freshRel = freshFile.relativePath.replace(/\\/g, "/");

    if (
      approvedRel !== freshRel ||
      approvedEntry.classification !== freshFile.classification ||
      approvedEntry.beforeHash !== freshFile.before.sha256 ||
      approvedEntry.afterHash !== freshFile.after.sha256
    ) {
      throw new LaunchFlowError(
        `Approval token approvedFiles mismatch at index ${i} (token: "${approvedRel}" [${approvedEntry.classification}], preview: "${freshRel}" [${freshFile.classification}]).`,
        "APPROVAL_INVALIDATED",
        "Review the updated diff with `launchflow preview` and approve again."
      );
    }
  }
}

/**
 * Validates an `ApprovalToken` against a freshly-recomputed `WorkspaceDiffPreview`
 * without consuming the token. Used to validate tokens prior to checking idempotent no-op.
 */
export function verifyApprovalToken(
  token: ApprovalToken | undefined | null,
  freshPreview: WorkspaceDiffPreview,
  persistedConsumedIds?: ReadonlySet<string>
): asserts token is ApprovalToken {
  if (!token) {
    throw new LaunchFlowError(
      `Explicit user approval is required before executing "${freshPreview.operationKind}".`,
      "APPROVAL_REQUIRED",
      "Approve the changes interactively or pass `--approve` after reviewing `launchflow preview`."
    );
  }

  if (token.schemaVersion !== "1.0" || !token.tokenId || typeof token.tokenId !== "string") {
    throw new LaunchFlowError(
      "Malformed approval token schemaVersion or tokenId.",
      "APPROVAL_INVALIDATED"
    );
  }

  if (
    consumedTokenIdsInMemory.has(token.tokenId) ||
    (persistedConsumedIds && persistedConsumedIds.has(token.tokenId))
  ) {
    throw new LaunchFlowError(
      `Approval token "${token.tokenId}" has already been consumed. Approval tokens are strictly single-use.`,
      "APPROVAL_ALREADY_CONSUMED",
      "Generate a fresh preview and approve the operation again."
    );
  }

  if (token.permissionLevel !== "local-write") {
    throw new LaunchFlowError(
      `Invalid permission level "${String(token.permissionLevel)}" on approval token.`,
      "APPROVAL_INVALIDATED"
    );
  }

  if (token.operationKind !== freshPreview.operationKind) {
    throw new LaunchFlowError(
      `Approval token was issued for "${token.operationKind}", but operation is "${freshPreview.operationKind}".`,
      "APPROVAL_INVALIDATED"
    );
  }

  if (token.canonicalProjectRoot !== freshPreview.canonicalProjectRoot) {
    throw new LaunchFlowError(
      `Approval token project root ("${token.canonicalProjectRoot}") does not match target root ("${freshPreview.canonicalProjectRoot}").`,
      "APPROVAL_INVALIDATED"
    );
  }

  if (freshPreview.hasConflicts) {
    throw new LaunchFlowError(
      "One or more target files were modified externally after preview, causing a conflict. Approval has been invalidated.",
      "APPROVAL_INVALIDATED",
      "Run `launchflow preview` to inspect the external changes."
    );
  }

  const freshlyComputedHash = computePlanFingerprint({
    schemaVersion: "1.0",
    operationKind: freshPreview.operationKind,
    permissionLevel: "local-write",
    canonicalProjectRoot: freshPreview.canonicalProjectRoot,
    files: freshPreview.files
  });

  if (token.planHash !== freshlyComputedHash || freshPreview.planHash !== freshlyComputedHash) {
    throw new LaunchFlowError(
      "The configuration plan or underlying disk files changed after approval was granted. Approval has been invalidated for safety.",
      "APPROVAL_INVALIDATED",
      "Review the updated diff with `launchflow preview` and approve again."
    );
  }

  verifyApprovedFilesMatchPreview(token, freshPreview);
}

/**
 * Verifies that an `ApprovalToken` is present, unconsumed, matches the current freshly-recomputed
 * `WorkspaceDiffPreview`, and matches every file's before/after state.
 * Immediately marks the token as consumed so it can never be replayed.
 */
export function verifyAndConsumeApprovalToken(
  token: ApprovalToken | undefined | null,
  freshPreview: WorkspaceDiffPreview,
  persistedConsumedIds?: ReadonlySet<string>,
  recordConsumedId?: (tokenId: string) => void
): void {
  verifyApprovalToken(token, freshPreview, persistedConsumedIds);

  // Consume token via persistent lock first (if provided), then mark in-memory
  if (recordConsumedId) {
    recordConsumedId(token.tokenId);
  }
  consumedTokenIdsInMemory.add(token.tokenId);
}

