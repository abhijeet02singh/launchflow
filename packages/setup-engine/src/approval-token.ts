import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  LaunchFlowError,
  type PlanApprovalToken,
  type PlannedRemoteMutation
} from "@launchflow/core";

let cachedSigningKey: string | null = null;
let cachedKeyPath: string | null = null;
const consumedTokenIds = new Set<string>();

export interface KeyResolutionOptions {
  readonly keyDir?: string | undefined;
}

/**
 * Resolves the persistent LaunchFlow application key directory outside the project repo.
 */
export function resolveSigningKeyDir(customKeyDir?: string): string {
  if (customKeyDir && customKeyDir.trim().length > 0) {
    return path.resolve(customKeyDir.trim());
  }

  const envKeyDir = process.env["LAUNCHFLOW_KEY_DIR"];
  if (envKeyDir && envKeyDir.trim().length > 0) {
    return path.resolve(envKeyDir.trim());
  }

  const envStateDir = process.env["LAUNCHFLOW_STATE_DIR"];
  if (envStateDir && envStateDir.trim().length > 0) {
    return path.join(path.resolve(envStateDir.trim()), "keys");
  }

  if (process.platform === "win32") {
    const localAppData = process.env["LOCALAPPDATA"];
    if (localAppData) {
      return path.join(localAppData, "LaunchFlow", "keys");
    }
    return path.join(os.homedir(), "AppData", "Local", "LaunchFlow", "keys");
  }

  const xdgData = process.env["XDG_DATA_HOME"];
  if (xdgData) {
    return path.join(xdgData, "launchflow", "keys");
  }

  return path.join(os.homedir(), ".local", "share", "launchflow", "keys");
}

/**
 * Resolves the secure user-specific temporary fallback directory.
 */
export function getSecureFallbackDir(): string {
  if (process.platform !== "win32" && typeof process.getuid === "function") {
    const uid = process.getuid();
    return path.join(os.tmpdir(), `launchflow-${uid}`, "keys");
  }
  const user = process.env["USERNAME"] || process.env["USER"] || "default";
  return path.join(os.tmpdir(), `launchflow-${user}`, "keys");
}

/**
 * Validates that a key directory is safe, not a symlink, and has secure permissions.
 */
function assertSafeKeyDir(dirPath: string): void {
  try {
    const lstat = fs.lstatSync(dirPath);
    if (lstat.isSymbolicLink()) {
      throw new LaunchFlowError(
        `Refusing to use symbolic link for approval key directory: "${dirPath}".`,
        "SIGNING_KEY_DIR_INSECURE_SYMLINK",
        "Key directory must not be a symbolic link."
      );
    }
    if (!lstat.isDirectory()) {
      throw new LaunchFlowError(
        `Key path "${dirPath}" exists but is not a directory.`,
        "SIGNING_KEY_DIR_INVALID"
      );
    }
    // On POSIX, verify ownership and permissions
    if (process.platform !== "win32" && typeof process.getuid === "function") {
      const currentUid = process.getuid();
      if (lstat.uid !== currentUid) {
        throw new LaunchFlowError(
          `Key directory "${dirPath}" is owned by UID ${lstat.uid}, but current process is UID ${currentUid}. Refusing to use untrusted directory.`,
          "SIGNING_KEY_DIR_UNSAFE_OWNERSHIP",
          "Ensure the key directory is owned exclusively by the current user."
        );
      }
      // Check permissions: group or other write bit must not be set ((mode & 0o022) !== 0)
      if ((lstat.mode & 0o022) !== 0) {
        throw new LaunchFlowError(
          `Key directory "${dirPath}" has overly permissive permissions (${(lstat.mode & 0o777).toString(8)}).`,
          "SIGNING_KEY_DIR_OVERLY_PERMISSIVE",
          "Permissions must be 0700 (owner read/write only)."
        );
      }
    }
  } catch (err: unknown) {
    if (err instanceof LaunchFlowError) throw err;
    // Directory may not exist yet
  }
}

/**
 * Validates that a key file path is safe and not a symbolic link.
 */
function assertSafeKeyFile(keyFilePath: string): void {
  try {
    const lstat = fs.lstatSync(keyFilePath);
    if (lstat.isSymbolicLink()) {
      throw new LaunchFlowError(
        `Refusing to use symbolic link for approval signing key: "${keyFilePath}".`,
        "SIGNING_KEY_INSECURE_SYMLINK",
        "Approval signing key must be a regular file."
      );
    }
    if (!lstat.isFile()) {
      throw new LaunchFlowError(
        `Approval signing key path "${keyFilePath}" is not a regular file.`,
        "SIGNING_KEY_INVALID_FILE"
      );
    }
    // On POSIX, verify ownership and permissions
    if (process.platform !== "win32" && typeof process.getuid === "function") {
      const currentUid = process.getuid();
      if (lstat.uid !== currentUid) {
        throw new LaunchFlowError(
          `Signing key file "${keyFilePath}" is owned by UID ${lstat.uid}, but current process is UID ${currentUid}. Refusing to use untrusted key file.`,
          "SIGNING_KEY_UNSAFE_OWNERSHIP"
        );
      }
      // Permissions: must not be readable/writable by group or others ((mode & 0o077) !== 0)
      if ((lstat.mode & 0o077) !== 0) {
        throw new LaunchFlowError(
          `Signing key file "${keyFilePath}" has overly permissive permissions (${(lstat.mode & 0o777).toString(8)}).`,
          "SIGNING_KEY_OVERLY_PERMISSIVE",
          "Permissions must be 0600 (owner read/write only)."
        );
      }
    }
  } catch (err: unknown) {
    if (err instanceof LaunchFlowError) throw err;
    // File may not exist yet, which is expected before creation
  }
}

/**
 * Gets or creates the persistent 256-bit HMAC signing key.
 * Written with restrictive permissions (0o600) and atomic flag "wx".
 */
export function getOrCreateSigningKey(customKeyDir?: string): string {
  const keyDir = resolveSigningKeyDir(customKeyDir);
  const keyFilePath = path.join(keyDir, "approval-signing.key");

  if (cachedSigningKey && cachedKeyPath === keyFilePath) {
    return cachedSigningKey;
  }

  assertSafeKeyDir(keyDir);
  assertSafeKeyFile(keyFilePath);

  if (fs.existsSync(keyFilePath)) {
    try {
      const raw = fs.readFileSync(keyFilePath, "utf8").trim();
      if (!/^[0-9a-fA-F]{64}$/.test(raw)) {
        throw new LaunchFlowError(
          `Approval signing key file is corrupted or invalid at "${keyFilePath}".`,
          "SIGNING_KEY_CORRUPTED",
          "Rotate the signing key or delete the corrupted key file to allow safe regeneration."
        );
      }
      cachedSigningKey = raw;
      cachedKeyPath = keyFilePath;
      return cachedSigningKey;
    } catch (err: unknown) {
      if (err instanceof LaunchFlowError) throw err;
      throw new LaunchFlowError(
        `Cannot read approval signing key at "${keyFilePath}": ${err instanceof Error ? err.message : String(err)}`,
        "SIGNING_KEY_INACCESSIBLE",
        "Verify user file read permissions."
      );
    }
  }

  // Create key directory with restrictive mode 0o700
  try {
    fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 });
    assertSafeKeyDir(keyDir);
  } catch (err: unknown) {
    if (err instanceof LaunchFlowError) throw err;
    const code = err && typeof err === "object" && "code" in err ? (err as { code: string }).code : "";
    // If OS app data directory is permission-restricted (e.g. in test sandbox or container),
    // fallback gracefully to user-specific secure temp directory
    if (code === "EPERM" || code === "EACCES") {
      const fallbackDir = getSecureFallbackDir();
      try {
        fs.mkdirSync(fallbackDir, { recursive: true, mode: 0o700 });
        assertSafeKeyDir(fallbackDir);
        return getOrCreateSigningKey(fallbackDir);
      } catch (fallbackErr: unknown) {
        if (fallbackErr instanceof LaunchFlowError) throw fallbackErr;
        // Fallback also failed, throw below
      }
    }
    throw new LaunchFlowError(
      `Cannot create signing key directory at "${keyDir}": ${err instanceof Error ? err.message : String(err)}`,
      "SIGNING_KEY_DIR_CREATION_FAILED"
    );
  }

  const newKey = crypto.randomBytes(32).toString("hex");

  try {
    // Atomic creation with flag "wx" and restrictive mode 0o600
    fs.writeFileSync(keyFilePath, newKey + "\n", { flag: "wx", mode: 0o600 });
    assertSafeKeyFile(keyFilePath);
    cachedSigningKey = newKey;
    cachedKeyPath = keyFilePath;
    return newKey;
  } catch (err: unknown) {
    if (err instanceof LaunchFlowError) throw err;
    const code = err && typeof err === "object" && "code" in err ? (err as { code: string }).code : "";
    if (code === "EEXIST") {
      // Concurrently created by another process; read the safely created key
      return getOrCreateSigningKey(customKeyDir);
    }
    throw new LaunchFlowError(
      `Failed to initialize approval signing key at "${keyFilePath}": ${err instanceof Error ? err.message : String(err)}`,
      "SIGNING_KEY_INITIALIZATION_FAILED"
    );
  }
}

/**
 * Rotates the signing key, invalidating all outstanding approval tokens.
 */
export function rotateSigningKey(customKeyDir?: string): { oldKeyHex: string; newKeyHex: string } {
  const oldKeyHex = getOrCreateSigningKey(customKeyDir);
  const keyDir = resolveSigningKeyDir(customKeyDir);
  assertSafeKeyDir(keyDir);
  const keyFilePath = path.join(keyDir, "approval-signing.key");
  const tempKeyPath = path.join(keyDir, `approval-signing.key.tmp.${crypto.randomUUID()}`);

  const newKeyHex = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(tempKeyPath, newKeyHex + "\n", { mode: 0o600, flag: "wx" });
  assertSafeKeyFile(tempKeyPath);
  fs.renameSync(tempKeyPath, keyFilePath);
  assertSafeKeyFile(keyFilePath);

  cachedSigningKey = newKeyHex;
  cachedKeyPath = keyFilePath;

  return { oldKeyHex, newKeyHex };
}

export function clearKeyCacheForTesting(): void {
  cachedSigningKey = null;
  cachedKeyPath = null;
}

export interface GenerateTokenOptions {
  readonly planHash: string;
  readonly canonicalProjectRoot: string;
  readonly targetEnvironment: "preview" | "development" | "production";
  readonly affectedPaths: readonly string[];
  readonly plannedRemoteMutations?: readonly Pick<
    PlannedRemoteMutation,
    "id" | "providerId" | "operationKind" | "targetResourceId"
  >[];
  readonly ttlSeconds?: number;
  readonly keyDir?: string | undefined;
}

/**
 * Computes canonical HMAC-SHA256 signature binding all claims including targetEnvironment.
 */
export function computeTokenSignature(
  tokenId: string,
  planHash: string,
  projectRoot: string,
  targetEnvironment: "preview" | "development" | "production",
  expiresAt: number,
  customKeyDir?: string
): string {
  const key = getOrCreateSigningKey(customKeyDir);
  const canonicalClaims = JSON.stringify({
    schema: "launchflow-token-v2",
    tokenId,
    planHash,
    canonicalProjectRoot: path.resolve(projectRoot),
    targetEnvironment,
    expiresAt
  });
  return crypto.createHmac("sha256", key).update(canonicalClaims).digest("hex");
}

export function generatePlanApprovalToken(options: GenerateTokenOptions): PlanApprovalToken {
  const tokenId = crypto.randomUUID();
  const ttl = options.ttlSeconds ?? 600; // 10 minutes default
  const issuedAt = Date.now();
  const expiresAt = issuedAt + ttl * 1000;

  const signature = computeTokenSignature(
    tokenId,
    options.planHash,
    options.canonicalProjectRoot,
    options.targetEnvironment,
    expiresAt,
    options.keyDir
  );

  return {
    tokenId,
    schemaVersion: "2.0",
    planHash: options.planHash,
    canonicalProjectRoot: options.canonicalProjectRoot,
    targetEnvironment: options.targetEnvironment,
    affectedPaths: [...options.affectedPaths].sort(),
    plannedRemoteMutations: options.plannedRemoteMutations ?? [],
    issuedAt,
    expiresAt,
    signature
  };
}

export interface TokenValidationOptions {
  readonly expectedPlanHash: string;
  readonly expectedProjectRoot: string;
  readonly expectedEnvironment?: "preview" | "development" | "production" | undefined;
  readonly keyDir?: string | undefined;
}

export function validatePlanApprovalToken(
  token: PlanApprovalToken,
  options: TokenValidationOptions
): void {
  // 1. Signature integrity (strictly verifies targetEnvironment, planHash, root, and expiry)
  const expectedSig = computeTokenSignature(
    token.tokenId,
    token.planHash,
    token.canonicalProjectRoot,
    token.targetEnvironment,
    token.expiresAt,
    options.keyDir
  );

  if (token.signature !== expectedSig) {
    throw new LaunchFlowError(
      "Approval token signature is invalid or tampered with.",
      "APPROVAL_TOKEN_SIGNATURE_INVALID",
      "Generate a new approval token by running `launchflow preview`."
    );
  }

  // 2. Expiration check
  if (Date.now() > token.expiresAt) {
    throw new LaunchFlowError(
      `Approval token "${token.tokenId}" has expired.`,
      "APPROVAL_TOKEN_EXPIRED",
      "Approval tokens are valid for 10 minutes. Run `launchflow preview` to re-authorize changes."
    );
  }

  // 3. Project root binding
  if (path.resolve(token.canonicalProjectRoot) !== path.resolve(options.expectedProjectRoot)) {
    throw new LaunchFlowError(
      `Approval token was issued for project root "${token.canonicalProjectRoot}", but target is "${options.expectedProjectRoot}".`,
      "APPROVAL_TOKEN_PROJECT_MISMATCH",
      "Approval tokens cannot be used across different workspaces."
    );
  }

  // 4. Plan hash binding
  if (token.planHash !== options.expectedPlanHash) {
    throw new LaunchFlowError(
      "Approval token plan hash does not match the current setup plan. The plan was modified after approval was issued.",
      "APPROVAL_TOKEN_PLAN_MISMATCH",
      "Run `launchflow preview` again to inspect the revised plan and obtain a new token."
    );
  }

  // 5. Target environment binding
  if (options.expectedEnvironment && token.targetEnvironment !== options.expectedEnvironment) {
    throw new LaunchFlowError(
      `Approval token was issued for environment "${token.targetEnvironment}", but execution requested "${options.expectedEnvironment}".`,
      "APPROVAL_TOKEN_ENVIRONMENT_MISMATCH",
      "Ensure the approval token matches the target execution environment."
    );
  }
}

export function consumePlanApprovalToken(
  token: PlanApprovalToken,
  stateDir?: string
): void {
  // 1. In-memory replay check
  if (consumedTokenIds.has(token.tokenId)) {
    throw new LaunchFlowError(
      `Approval token "${token.tokenId}" has already been consumed. Approval tokens are single-use only.`,
      "APPROVAL_TOKEN_ALREADY_CONSUMED",
      "Generate a new preview and approval token."
    );
  }

  // 2. Disk lockfile atomic wx write (if stateDir supplied)
  if (stateDir) {
    const lockDir = path.join(stateDir, "tokens");
    fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    const lockFile = path.join(lockDir, `${token.tokenId}.lock`);

    try {
      fs.writeFileSync(
        lockFile,
        JSON.stringify({ consumedAt: Date.now(), planHash: token.planHash }),
        { flag: "wx", mode: 0o600 }
      );
    } catch (err: unknown) {
      consumedTokenIds.add(token.tokenId);
      throw new LaunchFlowError(
        `Approval token "${token.tokenId}" has already been consumed on disk.`,
        "APPROVAL_TOKEN_ALREADY_CONSUMED",
        "Generate a new preview and approval token."
      );
    }
  }

  consumedTokenIds.add(token.tokenId);
}

export function isTokenConsumed(tokenId: string): boolean {
  return consumedTokenIds.has(tokenId);
}

export function resetConsumedTokensForTesting(): void {
  consumedTokenIds.clear();
  clearKeyCacheForTesting();
}
