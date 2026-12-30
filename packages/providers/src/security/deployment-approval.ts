import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ProviderError,
  type DeployApprovalToken,
  type DeploymentApprovalToken,
  type RollbackApprovalToken,
  type WebProvider
} from "@launchflow/core";
import {
  applyAndVerifyProtectedDacl,
  atomicReplaceTarget,
  resolveWorkspaceStateDir,
  verifyProtectedDacl,
  type StateStoreOptions
} from "@launchflow/snapshot-manager";

export interface MasterKeyOptions {
  readonly stateRootDir?: string | undefined;
}

/**
 * Resolves the path to LaunchFlow's local user-level master key following OS-specific conventions.
 */
export function resolveMasterKeyPath(options?: MasterKeyOptions): string {
  if (options?.stateRootDir) {
    return path.join(path.resolve(options.stateRootDir), "secrets", "master.key");
  }
  const envOverride = process.env["LAUNCHFLOW_STATE_DIR"];
  if (envOverride && envOverride.trim().length > 0) {
    return path.join(path.resolve(envOverride.trim()), "secrets", "master.key");
  }

  if (process.platform === "win32") {
    const localAppData = process.env["LOCALAPPDATA"];
    if (localAppData) {
      return path.join(localAppData, "LaunchFlow", "secrets", "master.key");
    }
  } else {
    const xdgState = process.env["XDG_STATE_HOME"];
    if (xdgState) {
      return path.join(xdgState, "launchflow", "secrets", "master.key");
    }
    return path.join(os.homedir(), ".local", "state", "launchflow", "secrets", "master.key");
  }

  return path.join(os.homedir(), ".launchflow", "secrets", "master.key");
}

/**
 * Loads or initializes the master cryptographic key for HMAC signing.
 *
 * Security invariants:
 * - On Windows NTFS, enforces and verifies a protected User + SYSTEM (S-1-5-18) DACL
 *   with inheritance disabled on both the secrets directory and `master.key`.
 * - Never deletes or overwrites an existing `master.key` if DACL configuration or
 *   verification fails; fails closed with `SECURITY_DESCRIPTOR_VERIFICATION_FAILED`.
 */
export function loadOrCreateMasterKey(options?: MasterKeyOptions): string {
  const keyPath = resolveMasterKeyPath(options);
  const secretsDir = path.dirname(keyPath);

  if (fs.existsSync(keyPath)) {
    if (process.platform === "win32") {
      try {
        const currentCheck = verifyProtectedDacl(keyPath, false);
        if (!currentCheck.valid) {
          applyAndVerifyProtectedDacl(keyPath, false);
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new ProviderError(
          "SECURITY_DESCRIPTOR_VERIFICATION_FAILED",
          `Existing master.key at '${keyPath}' failed NTFS DACL verification and was preserved intact: ${msg}`,
          { keyPath },
          "Inspect and fix NTFS permissions on master.key; never delete it unless rotating keys intentionally."
        );
      }
    }

    let existing: string;
    try {
      existing = fs.readFileSync(keyPath, "utf8").trim();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ProviderError(
        "SECURITY_DESCRIPTOR_VERIFICATION_FAILED",
        `Failed to read existing master.key at '${keyPath}' (preserved intact): ${msg}`,
        { keyPath }
      );
    }

    if (existing.length < 32) {
      throw new ProviderError(
        "SECURITY_DESCRIPTOR_VERIFICATION_FAILED",
        `Existing master.key at '${keyPath}' is malformed (length < 32) and was preserved intact.`,
        { keyPath }
      );
    }
    return existing;
  }

  fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    try {
      const dirCheck = verifyProtectedDacl(secretsDir, true);
      if (!dirCheck.valid) {
        applyAndVerifyProtectedDacl(secretsDir, true);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ProviderError(
        "SECURITY_DESCRIPTOR_VERIFICATION_FAILED",
        `Failed to configure protected NTFS DACL on secrets directory '${secretsDir}': ${msg}`,
        { secretsDir }
      );
    }
  }

  const newKey = crypto.randomBytes(32).toString("hex");
  const tmpPath = path.join(secretsDir, `.tmp-master-${process.pid}-${crypto.randomUUID()}.key`);

  try {
    const fd = fs.openSync(tmpPath, "wx", 0o600);
    try {
      fs.writeFileSync(fd, newKey, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    if (process.platform === "win32") {
      try {
        applyAndVerifyProtectedDacl(tmpPath, false);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new ProviderError(
          "SECURITY_DESCRIPTOR_VERIFICATION_FAILED",
          `Failed to enforce protected NTFS DACL on staged master.key: ${msg}`,
          { keyPath }
        );
      }
    }

    atomicReplaceTarget({
      targetPath: keyPath,
      stagedPath: tmpPath,
      noClobber: true,
      protectDacl: true
    });

    if (process.platform === "win32") {
      const finalCheck = verifyProtectedDacl(keyPath, false);
      if (!finalCheck.valid) {
        throw new ProviderError(
          "SECURITY_DESCRIPTOR_VERIFICATION_FAILED",
          `Post-publish NTFS DACL verification failed for '${keyPath}': ${finalCheck.reason}`,
          { keyPath }
        );
      }
    }

    return newKey;
  } catch (err: unknown) {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Best-effort temp cleanup
      }
    }
    throw err;
  }
}

/**
 * Canonical JSON serialization for approval tokens (deterministic key order).
 */
export function canonicalizeTokenPayload(token: Record<string, unknown>): string {
  const keys = Object.keys(token)
    .filter((k) => k !== "signature")
    .sort();
  const sortedObj: Record<string, unknown> = {};
  for (const k of keys) {
    sortedObj[k] = token[k];
  }
  return JSON.stringify(sortedObj);
}

/**
 * Computes an HMAC-SHA256 signature for a token payload.
 */
export function signTokenPayload(payload: Record<string, unknown>, masterKey: string): string {
  const canonical = canonicalizeTokenPayload(payload);
  return crypto.createHmac("sha256", masterKey).update(canonical, "utf8").digest("hex");
}

export interface IssueDeployTokenInput {
  readonly workspaceId: string;
  readonly canonicalProjectRoot: string;
  readonly canonicalWorkingDir: string;
  readonly provider: WebProvider;
  readonly environment: "preview" | "staging" | "production";
  readonly configHash: string;
  readonly planHash: string;
  readonly targetBranch: string;
  readonly commitSha: string;
  readonly artifactHash: string;
  readonly requiredEnvVarNames?: readonly string[];
  readonly validitySeconds?: number;
}

/**
 * Issues an HMAC-SHA256 signed DeployApprovalToken.
 */
export function issueDeployApprovalToken(
  input: IssueDeployTokenInput,
  options?: MasterKeyOptions
): DeployApprovalToken {
  const masterKey = loadOrCreateMasterKey(options);
  const now = new Date();
  const validitySeconds = input.validitySeconds ?? 600; // 10 minutes default
  const expires = new Date(now.getTime() + validitySeconds * 1000);

  const tokenWithoutSig: Omit<DeployApprovalToken, "signature"> = {
    schemaVersion: "1.0",
    tokenId: crypto.randomUUID(),
    issuedAt: now.toISOString(),
    expiresAt: expires.toISOString(),
    workspaceId: input.workspaceId,
    canonicalProjectRoot: input.canonicalProjectRoot,
    canonicalWorkingDir: input.canonicalWorkingDir,
    provider: input.provider,
    environment: input.environment,
    exactOperation: "deploy",
    configHash: input.configHash,
    planHash: input.planHash,
    targetBranch: input.targetBranch,
    commitSha: input.commitSha,
    artifactHash: input.artifactHash,
    requiredEnvVarNames: input.requiredEnvVarNames ?? []
  };

  const signature = signTokenPayload(tokenWithoutSig as unknown as Record<string, unknown>, masterKey);
  return { ...tokenWithoutSig, signature };
}

export interface IssueRollbackTokenInput {
  readonly workspaceId: string;
  readonly canonicalProjectRoot: string;
  readonly canonicalWorkingDir: string;
  readonly provider: WebProvider;
  readonly environment: "preview" | "staging" | "production";
  readonly configHash: string;
  readonly planHash: string;
  readonly targetDeploymentId: string;
  readonly currentDeploymentId?: string | undefined;
  readonly validitySeconds?: number;
}

/**
 * Issues an HMAC-SHA256 signed RollbackApprovalToken.
 */
export function issueRollbackApprovalToken(
  input: IssueRollbackTokenInput,
  options?: MasterKeyOptions
): RollbackApprovalToken {
  const masterKey = loadOrCreateMasterKey(options);
  const now = new Date();
  const validitySeconds = input.validitySeconds ?? 600; // 10 minutes default
  const expires = new Date(now.getTime() + validitySeconds * 1000);

  const tokenWithoutSig: Omit<RollbackApprovalToken, "signature"> = {
    schemaVersion: "1.0",
    tokenId: crypto.randomUUID(),
    issuedAt: now.toISOString(),
    expiresAt: expires.toISOString(),
    workspaceId: input.workspaceId,
    canonicalProjectRoot: input.canonicalProjectRoot,
    canonicalWorkingDir: input.canonicalWorkingDir,
    provider: input.provider,
    environment: input.environment,
    exactOperation: "rollback",
    configHash: input.configHash,
    planHash: input.planHash,
    targetDeploymentId: input.targetDeploymentId,
    currentDeploymentId: input.currentDeploymentId
  };

  const signature = signTokenPayload(tokenWithoutSig as unknown as Record<string, unknown>, masterKey);
  return { ...tokenWithoutSig, signature };
}

export interface VerificationContext {
  readonly workspaceId: string;
  readonly canonicalProjectRoot: string;
  readonly provider: WebProvider;
  readonly expectedOperation: "deploy" | "rollback";
  readonly expectedEnvironment?: "preview" | "staging" | "production" | undefined;
  readonly targetBranch?: string | undefined;
  readonly commitSha?: string | undefined;
  readonly artifactHash?: string | undefined;
  readonly targetDeploymentId?: string | undefined;
}

/**
 * Verifies a DeploymentApprovalToken's HMAC signature, expiry, context binding, and claims.
 */
export function verifyDeploymentApprovalToken(
  token: DeploymentApprovalToken | undefined | null,
  context: VerificationContext,
  options?: MasterKeyOptions
): void {
  if (!token) {
    throw new ProviderError(
      "DEPLOYMENT_APPROVAL_REQUIRED",
      `Explicit approval token is required before executing '${context.expectedOperation}' on provider '${context.provider}'.`,
      { provider: context.provider, operation: context.expectedOperation },
      `Provide a valid ${context.expectedOperation === "deploy" ? "DeployApprovalToken" : "RollbackApprovalToken"}.`,
      context.provider
    );
  }

  // 1. Validate Schema & Structure
  if (token.schemaVersion !== "1.0" || !token.tokenId || !token.signature) {
    throw new ProviderError(
      "DEPLOYMENT_APPROVAL_INVALIDATED",
      "Malformed deployment approval token schema or missing required fields.",
      { tokenId: token?.tokenId },
      undefined,
      context.provider
    );
  }

  // 2. Cryptographic HMAC-SHA256 Verification
  const masterKey = loadOrCreateMasterKey(options);
  const expectedSig = signTokenPayload(token as unknown as Record<string, unknown>, masterKey);

  const tokenSigBuf = Buffer.from(token.signature, "hex");
  const expectedSigBuf = Buffer.from(expectedSig, "hex");

  if (
    tokenSigBuf.length !== expectedSigBuf.length ||
    !crypto.timingSafeEqual(tokenSigBuf, expectedSigBuf)
  ) {
    throw new ProviderError(
      "DEPLOYMENT_APPROVAL_INVALIDATED",
      `Deployment approval token '${token.tokenId}' signature is invalid or tampered with.`,
      { tokenId: token.tokenId },
      "Generate a fresh approval token.",
      context.provider
    );
  }

  // 3. Expiry Verification
  const expiresAtMs = Date.parse(token.expiresAt);
  if (isNaN(expiresAtMs) || Date.now() > expiresAtMs) {
    throw new ProviderError(
      "DEPLOYMENT_APPROVAL_EXPIRED",
      `Deployment approval token '${token.tokenId}' has expired at ${token.expiresAt}.`,
      { tokenId: token.tokenId, expiresAt: token.expiresAt },
      "Request a fresh approval token before deploying.",
      context.provider
    );
  }

  // 4. Operation Binding
  if (token.exactOperation !== context.expectedOperation) {
    throw new ProviderError(
      "DEPLOYMENT_APPROVAL_INVALIDATED",
      `Deployment approval token operation mismatch: expected '${context.expectedOperation}', token has '${token.exactOperation}'.`,
      { expected: context.expectedOperation, actual: token.exactOperation },
      undefined,
      context.provider
    );
  }

  // 5. Context & Project Binding
  if (token.provider !== context.provider) {
    throw new ProviderError(
      "DEPLOYMENT_APPROVAL_INVALIDATED",
      `Deployment approval token provider mismatch: expected '${context.provider}', token has '${token.provider}'.`,
      { expected: context.provider, actual: token.provider },
      undefined,
      context.provider
    );
  }

  if (token.workspaceId !== context.workspaceId) {
    throw new ProviderError(
      "DEPLOYMENT_APPROVAL_INVALIDATED",
      `Deployment approval token workspaceId mismatch.`,
      { expected: context.workspaceId, actual: token.workspaceId },
      undefined,
      context.provider
    );
  }

  if (context.expectedEnvironment && token.environment !== context.expectedEnvironment) {
    throw new ProviderError(
      "DEPLOYMENT_APPROVAL_INVALIDATED",
      `Deployment approval token environment mismatch: expected '${context.expectedEnvironment}', token has '${token.environment}'.`,
      { expected: context.expectedEnvironment, actual: token.environment },
      "Approval tokens cannot be reused across different target environments.",
      context.provider
    );
  }

  // 6. Operation-Specific Claims
  if (token.exactOperation === "deploy") {
    if (context.targetBranch && token.targetBranch !== context.targetBranch) {
      throw new ProviderError(
        "DEPLOYMENT_APPROVAL_INVALIDATED",
        `Deploy approval token targetBranch mismatch: expected '${context.targetBranch}', token has '${token.targetBranch}'.`,
        { expected: context.targetBranch, actual: token.targetBranch },
        undefined,
        context.provider
      );
    }
    if (context.commitSha && token.commitSha !== context.commitSha) {
      throw new ProviderError(
        "DEPLOYMENT_APPROVAL_INVALIDATED",
        `Deploy approval token commitSha mismatch: expected '${context.commitSha}', token has '${token.commitSha}'.`,
        { expected: context.commitSha, actual: token.commitSha },
        undefined,
        context.provider
      );
    }
    if (context.artifactHash && token.artifactHash !== context.artifactHash) {
      throw new ProviderError(
        "DEPLOYMENT_APPROVAL_INVALIDATED",
        `Deploy approval token artifactHash mismatch: build output changed after approval was granted.`,
        { expected: context.artifactHash, actual: token.artifactHash },
        undefined,
        context.provider
      );
    }
  } else if (token.exactOperation === "rollback") {
    if (context.targetDeploymentId && token.targetDeploymentId !== context.targetDeploymentId) {
      throw new ProviderError(
        "DEPLOYMENT_APPROVAL_INVALIDATED",
        `Rollback approval token targetDeploymentId mismatch: expected '${context.targetDeploymentId}', token has '${token.targetDeploymentId}'.`,
        { expected: context.targetDeploymentId, actual: token.targetDeploymentId },
        undefined,
        context.provider
      );
    }
  }
}

/**
 * Atomically consumes an approval token in the trusted external state directory,
 * guaranteeing strict single-use execution and preventing replay attacks.
 */
export function consumeDeploymentApprovalToken(
  token: DeploymentApprovalToken,
  canonicalProjectRoot: string,
  options?: StateStoreOptions
): void {
  const workspaceStateDir = resolveWorkspaceStateDir(canonicalProjectRoot, options);
  const tokenDir = path.join(workspaceStateDir, "tokens");
  fs.mkdirSync(tokenDir, { recursive: true, mode: 0o700 });

  const tokenRecordPath = path.join(tokenDir, `consumed-${token.tokenId}.json`);
  const record = JSON.stringify(
    {
      tokenId: token.tokenId,
      consumedAt: new Date().toISOString(),
      consumedByPid: process.pid,
      operation: token.exactOperation,
      provider: token.provider,
      environment: token.environment,
      targetDeploymentId:
        token.exactOperation === "rollback" ? token.targetDeploymentId : undefined
    },
    null,
    2
  );

  try {
    fs.writeFileSync(tokenRecordPath, record, { flag: "wx", mode: 0o600 });
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      throw new ProviderError(
        "DEPLOYMENT_APPROVAL_ALREADY_CONSUMED",
        `Deployment approval token '${token.tokenId}' has already been consumed and cannot be reused.`,
        { tokenId: token.tokenId },
        "Approval tokens are strictly single-use. Request a fresh approval token.",
        token.provider
      );
    }
    throw err;
  }
}

