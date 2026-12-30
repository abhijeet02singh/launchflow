import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { LaunchFlowError } from "@launchflow/core";
import {
  canonicalizeTokenPayload,
  loadOrCreateMasterKey,
  signTokenPayload,
  type MasterKeyOptions
} from "@launchflow/providers";
import {
  atomicReplaceTarget,
  resolveWorkspaceStateDir,
  type StateStoreOptions
} from "@launchflow/snapshot-manager";

export interface ReleaseApprovalToken {
  readonly schemaVersion: "1.0";
  readonly tokenId: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly workspaceId: string;
  readonly canonicalProjectRoot: string;
  readonly pipelineId: "android";
  readonly exactOperation: "android-release";
  readonly planHash: string;
  readonly intentId: string;
  readonly versionName: string;
  readonly versionCode: number;
  readonly buildProfile: string;
  readonly targetTag: string;
  readonly targetRepository?: string | undefined;
  readonly requiredEnvVarNames: readonly string[];
  readonly signature: string;
}

export interface IssueReleaseTokenInput {
  readonly workspaceId: string;
  readonly canonicalProjectRoot: string;
  readonly planHash: string;
  readonly intentId: string;
  readonly versionName: string;
  readonly versionCode: number;
  readonly buildProfile: string;
  readonly targetTag: string;
  readonly targetRepository?: string | undefined;
  readonly requiredEnvVarNames?: readonly string[] | undefined;
  readonly validitySeconds?: number | undefined;
}

export interface ReleaseTokenVerificationContext {
  readonly workspaceId: string;
  readonly canonicalProjectRoot: string;
  readonly planHash: string;
  readonly intentId: string;
  readonly versionName: string;
  readonly versionCode: number;
  readonly buildProfile: string;
  readonly targetTag: string;
  readonly targetRepository?: string | undefined;
}

export function issueReleaseApprovalToken(
  input: IssueReleaseTokenInput,
  options?: MasterKeyOptions
): ReleaseApprovalToken {
  const masterKey = loadOrCreateMasterKey(options);
  const now = new Date();
  const validitySeconds = input.validitySeconds ?? 600;
  const expires = new Date(now.getTime() + validitySeconds * 1000);

  const payload: Omit<ReleaseApprovalToken, "signature"> = {
    schemaVersion: "1.0",
    tokenId: crypto.randomUUID(),
    issuedAt: now.toISOString(),
    expiresAt: expires.toISOString(),
    workspaceId: input.workspaceId,
    canonicalProjectRoot: input.canonicalProjectRoot,
    pipelineId: "android",
    exactOperation: "android-release",
    planHash: input.planHash,
    intentId: input.intentId,
    versionName: input.versionName,
    versionCode: input.versionCode,
    buildProfile: input.buildProfile,
    targetTag: input.targetTag,
    targetRepository: input.targetRepository,
    requiredEnvVarNames: input.requiredEnvVarNames ?? ["EXPO_TOKEN", "GITHUB_TOKEN"]
  };

  const signature = signTokenPayload(payload as unknown as Record<string, unknown>, masterKey);
  return { ...payload, signature };
}

export function verifyReleaseApprovalToken(
  token: ReleaseApprovalToken | undefined | null,
  context: ReleaseTokenVerificationContext,
  options?: MasterKeyOptions
): void {
  if (!token) {
    throw new LaunchFlowError(
      "Explicit ReleaseApprovalToken is required before executing an Android release.",
      "RELEASE_APPROVAL_REQUIRED",
      "Pass --approve or provide a valid signed ReleaseApprovalToken."
    );
  }

  if (
    token.schemaVersion !== "1.0" ||
    !token.tokenId ||
    !token.signature ||
    token.pipelineId !== "android" ||
    token.exactOperation !== "android-release"
  ) {
    throw new LaunchFlowError(
      "Malformed ReleaseApprovalToken schema or invalid operation.",
      "RELEASE_APPROVAL_INVALIDATED"
    );
  }

  const masterKey = loadOrCreateMasterKey(options);
  const expectedSig = signTokenPayload(
    JSON.parse(canonicalizeTokenPayload(token as unknown as Record<string, unknown>)) as Record<string, unknown>,
    masterKey
  );

  const tokenSigBuf = Buffer.from(token.signature, "hex");
  const expectedSigBuf = Buffer.from(expectedSig, "hex");
  if (
    tokenSigBuf.length !== expectedSigBuf.length ||
    !crypto.timingSafeEqual(tokenSigBuf, expectedSigBuf)
  ) {
    throw new LaunchFlowError(
      `ReleaseApprovalToken '${token.tokenId}' HMAC signature is invalid or tampered.`,
      "RELEASE_APPROVAL_INVALIDATED"
    );
  }

  const expiresAtMs = Date.parse(token.expiresAt);
  if (Number.isNaN(expiresAtMs) || Date.now() > expiresAtMs) {
    throw new LaunchFlowError(
      `ReleaseApprovalToken '${token.tokenId}' has expired.`,
      "RELEASE_APPROVAL_EXPIRED"
    );
  }

  const bindings: Array<[string, unknown, unknown]> = [
    ["workspaceId", token.workspaceId, context.workspaceId],
    ["canonicalProjectRoot", token.canonicalProjectRoot, context.canonicalProjectRoot],
    ["planHash", token.planHash, context.planHash],
    ["intentId", token.intentId, context.intentId],
    ["versionName", token.versionName, context.versionName],
    ["versionCode", token.versionCode, context.versionCode],
    ["buildProfile", token.buildProfile, context.buildProfile],
    ["targetTag", token.targetTag, context.targetTag],
    ["targetRepository", token.targetRepository ?? undefined, context.targetRepository ?? undefined]
  ];

  for (const [field, actual, expected] of bindings) {
    if (actual !== expected) {
      throw new LaunchFlowError(
        `ReleaseApprovalToken '${token.tokenId}' binding mismatch on '${field}'.`,
        "RELEASE_APPROVAL_INVALIDATED"
      );
    }
  }
}

function resolveConsumedTokensPath(
  canonicalProjectRoot: string,
  options?: StateStoreOptions
): string {
  return path.join(
    resolveWorkspaceStateDir(canonicalProjectRoot, options),
    "releases",
    "consumed-release-tokens.json"
  );
}

export function loadConsumedReleaseTokens(
  canonicalProjectRoot: string,
  options?: StateStoreOptions
): ReadonlySet<string> {
  const filePath = resolveConsumedTokensPath(canonicalProjectRoot, options);
  if (!fs.existsSync(filePath)) {
    return new Set();
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { tokenIds?: string[] };
  return new Set(Array.isArray(parsed.tokenIds) ? parsed.tokenIds : []);
}

export function consumeReleaseApprovalToken(
  token: ReleaseApprovalToken,
  context: ReleaseTokenVerificationContext,
  options?: MasterKeyOptions & StateStoreOptions
): void {
  verifyReleaseApprovalToken(token, context, options);

  const filePath = resolveConsumedTokensPath(context.canonicalProjectRoot, options);
  const existing = loadConsumedReleaseTokens(context.canonicalProjectRoot, options);
  if (existing.has(token.tokenId)) {
    throw new LaunchFlowError(
      `ReleaseApprovalToken '${token.tokenId}' has already been consumed (replay blocked).`,
      "RELEASE_APPROVAL_ALREADY_CONSUMED"
    );
  }

  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const updated = Array.from(new Set([...existing, token.tokenId]));
  const stagedPath = path.join(dir, `.tmp-rtok-${process.pid}-${crypto.randomUUID()}.json`);
  try {
    const fd = fs.openSync(stagedPath, "w", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify({ schemaVersion: "1.0", tokenIds: updated }, null, 2) + "\n", "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    atomicReplaceTarget({
      targetPath: filePath,
      stagedPath,
      protectDacl: true
    });
  } catch (err: unknown) {
    if (fs.existsSync(stagedPath)) {
      try {
        fs.unlinkSync(stagedPath);
      } catch {
        // best-effort
      }
    }
    throw err;
  }
}

