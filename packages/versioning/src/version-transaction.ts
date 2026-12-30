import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { LaunchFlowError, type ReleaseBumpType } from "@launchflow/core";
import {
  atomicReplaceTarget,
  resolveWorkspaceStateDir,
  sha256File,
  type StateStoreOptions
} from "@launchflow/snapshot-manager";
import { bumpAndroidVersionCode, bumpSemVer, parseSemVer, validateAndroidVersionCode } from "./semver.js";

export type VersionTransactionState =
  | "VERSION_BUMP_IN_PROGRESS"
  | "VERSION_BUMP_COMMITTED"
  | "VERSION_BUMP_ROLLED_BACK";

export interface VersionFileBackupEntry {
  readonly targetPath: string;
  readonly backupPath: string;
  readonly originalSha256: string;
  readonly targetSha256: string;
}

export interface VersionTransactionJournal {
  readonly schemaVersion: "1.0";
  readonly txId: string;
  readonly state: VersionTransactionState;
  readonly previousVersionName: string;
  readonly previousVersionCode: number;
  readonly nextVersionName: string;
  readonly nextVersionCode: number;
  readonly files: readonly VersionFileBackupEntry[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AndroidVersionState {
  readonly currentVersionName: string;
  readonly currentVersionCode: number;
  readonly nextVersionName: string;
  readonly nextVersionCode: number;
  readonly bumpType: ReleaseBumpType;
  readonly packageJsonPath: string;
  readonly appJsonPath: string;
  readonly configKind: "static-app-json";
}

export interface VersionBumpOptions extends StateStoreOptions {
  /**
   * Optional test hook to simulate a crash or write failure after a specific file index (0 = package.json, 1 = app.json).
   */
  readonly faultInjectionCrashAfterFileIndex?: number | undefined;
  readonly faultInjectionFailOnFileIndex?: number | undefined;
}

export interface VersionBumpResult {
  readonly txId: string;
  readonly previousVersionName: string;
  readonly previousVersionCode: number;
  readonly nextVersionName: string;
  readonly nextVersionCode: number;
  readonly modifiedFiles: readonly string[];
}

function detectIndent(raw: string): string {
  const match = /\r?\n([ \t]+)"/.exec(raw);
  return match?.[1] ?? "  ";
}

function writeStagedAndReplace(targetPath: string, content: string, protectDacl: boolean): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const stagedPath = path.join(dir, `.tmp-ver-${process.pid}-${crypto.randomUUID()}.json`);
  try {
    const fd = fs.openSync(stagedPath, "w", 0o600);
    try {
      fs.writeFileSync(fd, content, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    atomicReplaceTarget({
      targetPath,
      stagedPath,
      protectDacl
    });
  } catch (err: unknown) {
    if (fs.existsSync(stagedPath)) {
      try {
        fs.unlinkSync(stagedPath);
      } catch {
        // best-effort cleanup
      }
    }
    throw err;
  }
}

export function resolveVersionTxDir(canonicalProjectRoot: string, options?: StateStoreOptions): string {
  return path.join(resolveWorkspaceStateDir(canonicalProjectRoot, options), "versioning");
}

export function resolveActiveVersionTxPath(
  canonicalProjectRoot: string,
  options?: StateStoreOptions
): string {
  return path.join(resolveVersionTxDir(canonicalProjectRoot, options), "active-version-tx.json");
}

/**
 * Inspects static package.json + app.json Android version state.
 * Fails closed if dynamic app.config.{ts,js,mjs} is used without static app.json version fields.
 */
export function inspectAndroidVersionState(
  projectRoot: string,
  bumpType: ReleaseBumpType
): AndroidVersionState {
  const resolvedRoot = path.resolve(projectRoot);
  const packageJsonPath = path.join(resolvedRoot, "package.json");
  const appJsonPath = path.join(resolvedRoot, "app.json");

  for (const dyn of ["app.config.ts", "app.config.js", "app.config.mjs"]) {
    if (fs.existsSync(path.join(resolvedRoot, dyn)) && !fs.existsSync(appJsonPath)) {
      throw new LaunchFlowError(
        `Dynamic Expo config "${dyn}" detected without static app.json. Automatic version bumping is unsupported for dynamic JS/TS configs.`,
        "DYNAMIC_EXPO_CONFIG_UNSUPPORTED_FOR_AUTO_BUMP",
        "Use static app.json for expo.version and expo.android.versionCode."
      );
    }
  }

  if (!fs.existsSync(packageJsonPath)) {
    throw new LaunchFlowError(
      `Missing package.json at "${packageJsonPath}".`,
      "VERSION_FILE_MISSING"
    );
  }
  if (!fs.existsSync(appJsonPath)) {
    throw new LaunchFlowError(
      `Missing app.json at "${appJsonPath}".`,
      "VERSION_FILE_MISSING"
    );
  }

  let pkgObj: Record<string, unknown>;
  try {
    pkgObj = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as Record<string, unknown>;
  } catch (err: unknown) {
    throw new LaunchFlowError(
      `Failed to parse package.json: ${err instanceof Error ? err.message : String(err)}`,
      "VERSION_FILE_MALFORMED"
    );
  }

  let appObj: Record<string, unknown>;
  try {
    appObj = JSON.parse(fs.readFileSync(appJsonPath, "utf8")) as Record<string, unknown>;
  } catch (err: unknown) {
    throw new LaunchFlowError(
      `Failed to parse app.json: ${err instanceof Error ? err.message : String(err)}`,
      "VERSION_FILE_MALFORMED"
    );
  }

  const expoObj = appObj["expo"] as Record<string, unknown> | undefined;
  if (!expoObj || typeof expoObj !== "object") {
    throw new LaunchFlowError(
      `app.json is missing required "expo" object.`,
      "VERSION_FILE_MALFORMED"
    );
  }

  const pkgVersion = typeof pkgObj["version"] === "string" ? pkgObj["version"] : undefined;
  const appVersion = typeof expoObj["version"] === "string" ? expoObj["version"] : undefined;

  if (!pkgVersion && !appVersion) {
    throw new LaunchFlowError(
      `Neither package.json#version nor app.json#expo.version is defined.`,
      "INVALID_SEMVER"
    );
  }

  const currentVersionName = appVersion ?? pkgVersion!;
  parseSemVer(currentVersionName);
  if (pkgVersion && appVersion && pkgVersion !== appVersion) {
    throw new LaunchFlowError(
      `Version mismatch between package.json ("${pkgVersion}") and app.json ("${appVersion}").`,
      "VERSION_MISMATCH",
      "Align package.json version and app.json expo.version before releasing."
    );
  }

  const androidObj = expoObj["android"] as Record<string, unknown> | undefined;
  if (!androidObj || typeof androidObj !== "object") {
    throw new LaunchFlowError(
      `app.json is missing required "expo.android" configuration.`,
      "INVALID_VERSION_CODE"
    );
  }

  const currentVersionCode = validateAndroidVersionCode(androidObj["versionCode"]);
  const nextVersionName = bumpSemVer(currentVersionName, bumpType);
  const nextVersionCode = bumpAndroidVersionCode(currentVersionCode);

  return {
    currentVersionName,
    currentVersionCode,
    nextVersionName,
    nextVersionCode,
    bumpType,
    packageJsonPath,
    appJsonPath,
    configKind: "static-app-json"
  };
}

/**
 * Rolls back a version transaction using persisted backup files and verifies original SHA-256 hashes.
 */
export function rollbackVersionTransaction(tx: VersionTransactionJournal): void {
  for (let i = tx.files.length - 1; i >= 0; i--) {
    const entry = tx.files[i]!;
    if (!fs.existsSync(entry.backupPath)) {
      throw new LaunchFlowError(
        `Cannot roll back "${entry.targetPath}": backup "${entry.backupPath}" is missing.`,
        "VERSION_ROLLBACK_FAILED"
      );
    }
    if (sha256File(entry.backupPath) !== entry.originalSha256) {
      throw new LaunchFlowError(
        `Backup integrity mismatch for "${entry.backupPath}".`,
        "VERSION_ROLLBACK_FAILED"
      );
    }
    const backupContent = fs.readFileSync(entry.backupPath, "utf8");
    writeStagedAndReplace(entry.targetPath, backupContent, false);
  }
}

function cleanupVersionTxArtifacts(
  tx: VersionTransactionJournal,
  txFilePath: string
): void {
  for (const f of tx.files) {
    if (fs.existsSync(f.backupPath)) {
      try {
        fs.unlinkSync(f.backupPath);
      } catch {
        // best-effort
      }
    }
  }
  if (fs.existsSync(txFilePath)) {
    try {
      fs.unlinkSync(txFilePath);
    } catch {
      // best-effort
    }
  }
}

/**
 * Recovers an incomplete version transaction after a crash between package.json and app.json updates.
 * Rolls back partial writes to original pre-bump hashes.
 */
export function recoverPendingVersionTransaction(
  canonicalProjectRoot: string,
  options?: StateStoreOptions
): { recovered: boolean; action: "none" | "rolled-back" | "cleaned-committed" } {
  const txFilePath = resolveActiveVersionTxPath(canonicalProjectRoot, options);
  if (!fs.existsSync(txFilePath)) {
    return { recovered: false, action: "none" };
  }

  const tx = JSON.parse(fs.readFileSync(txFilePath, "utf8")) as VersionTransactionJournal;
  if (tx.state === "VERSION_BUMP_COMMITTED" || tx.state === "VERSION_BUMP_ROLLED_BACK") {
    cleanupVersionTxArtifacts(tx, txFilePath);
    return { recovered: true, action: "cleaned-committed" };
  }

  // VERSION_BUMP_IN_PROGRESS -> roll back to exact pre-bump backups
  rollbackVersionTransaction(tx);
  const rolledBack: VersionTransactionJournal = {
    ...tx,
    state: "VERSION_BUMP_ROLLED_BACK",
    updatedAt: new Date().toISOString()
  };
  writeStagedAndReplace(txFilePath, JSON.stringify(rolledBack, null, 2), true);
  cleanupVersionTxArtifacts(rolledBack, txFilePath);
  return { recovered: true, action: "rolled-back" };
}

/**
 * Crash-consistently bumps package.json#version, app.json#expo.version, and app.json#expo.android.versionCode
 * using a durable VERSION_BUMP_IN_PROGRESS transaction journal and M1.3 atomicReplaceTarget.
 */
export function applyAndroidVersionBump(
  projectRoot: string,
  bumpType: ReleaseBumpType,
  options?: VersionBumpOptions
): VersionBumpResult {
  const resolvedRoot = path.resolve(projectRoot);
  const txDir = resolveVersionTxDir(resolvedRoot, options);
  const txFilePath = resolveActiveVersionTxPath(resolvedRoot, options);
  fs.mkdirSync(txDir, { recursive: true, mode: 0o700 });

  // Fail closed if an active or unrecovered version transaction already exists
  if (fs.existsSync(txFilePath)) {
    let existingState = "UNKNOWN";
    try {
      const existing = JSON.parse(fs.readFileSync(txFilePath, "utf8")) as Partial<VersionTransactionJournal>;
      existingState = existing.state ?? "UNKNOWN";
    } catch {
      // keep UNKNOWN
    }
    throw new LaunchFlowError(
      `Cannot start version bump: active or unrecovered version transaction exists at "${txFilePath}" (state: ${existingState}).`,
      "VERSION_TRANSACTION_IN_PROGRESS",
      "Run recoverPendingVersionTransaction() before retrying."
    );
  }

  // Atomically reserve active-version-tx.json using O_CREAT | O_EXCL ("wx") to prevent concurrent callers
  let lockFd: number;
  try {
    lockFd = fs.openSync(txFilePath, "wx", 0o600);
    fs.closeSync(lockFd);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      throw new LaunchFlowError(
        `Concurrent version bump detected: "${txFilePath}" is already locked.`,
        "VERSION_TRANSACTION_IN_PROGRESS"
      );
    }
    throw err;
  }

  let state: AndroidVersionState;
  try {
    state = inspectAndroidVersionState(resolvedRoot, bumpType);
  } catch (err) {
    if (fs.existsSync(txFilePath)) {
      try {
        fs.unlinkSync(txFilePath);
      } catch {
        // best-effort cleanup on preflight failure
      }
    }
    throw err;
  }

  const pkgRaw = fs.readFileSync(state.packageJsonPath, "utf8");
  const appRaw = fs.readFileSync(state.appJsonPath, "utf8");

  const pkgObj = JSON.parse(pkgRaw) as Record<string, unknown>;
  pkgObj["version"] = state.nextVersionName;
  const pkgNextContent =
    JSON.stringify(pkgObj, null, detectIndent(pkgRaw)) + (pkgRaw.endsWith("\n") ? "\n" : "");

  const appObj = JSON.parse(appRaw) as Record<string, unknown>;
  const expoObj = appObj["expo"] as Record<string, unknown>;
  expoObj["version"] = state.nextVersionName;
  const androidObj = expoObj["android"] as Record<string, unknown>;
  androidObj["versionCode"] = state.nextVersionCode;
  const appNextContent =
    JSON.stringify(appObj, null, detectIndent(appRaw)) + (appRaw.endsWith("\n") ? "\n" : "");

  const txId = `ver_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
  const pkgBackupPath = path.join(txDir, `${txId}-package.json.bak`);
  const appBackupPath = path.join(txDir, `${txId}-app.json.bak`);

  writeStagedAndReplace(pkgBackupPath, pkgRaw, true);
  writeStagedAndReplace(appBackupPath, appRaw, true);

  const tx: VersionTransactionJournal = {
    schemaVersion: "1.0",
    txId,
    state: "VERSION_BUMP_IN_PROGRESS",
    previousVersionName: state.currentVersionName,
    previousVersionCode: state.currentVersionCode,
    nextVersionName: state.nextVersionName,
    nextVersionCode: state.nextVersionCode,
    files: [
      {
        targetPath: state.packageJsonPath,
        backupPath: pkgBackupPath,
        originalSha256: sha256File(state.packageJsonPath),
        targetSha256: crypto.createHash("sha256").update(pkgNextContent, "utf8").digest("hex")
      },
      {
        targetPath: state.appJsonPath,
        backupPath: appBackupPath,
        originalSha256: sha256File(state.appJsonPath),
        targetSha256: crypto.createHash("sha256").update(appNextContent, "utf8").digest("hex")
      }
    ],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  // Persist durable VERSION_BUMP_IN_PROGRESS intent before mutating project files
  writeStagedAndReplace(txFilePath, JSON.stringify(tx, null, 2), true);

  const targets: Array<{ path: string; content: string }> = [
    { path: state.packageJsonPath, content: pkgNextContent },
    { path: state.appJsonPath, content: appNextContent }
  ];

  try {
    for (let i = 0; i < targets.length; i++) {
      if (options?.faultInjectionFailOnFileIndex === i) {
        throw new Error(`Simulated version write failure at file index ${i}`);
      }
      writeStagedAndReplace(targets[i]!.path, targets[i]!.content, false);
      if (options?.faultInjectionCrashAfterFileIndex === i) {
        throw new Error(`SIMULATED_CRASH_AFTER_FILE_${i}`);
      }
    }

    const committed: VersionTransactionJournal = {
      ...tx,
      state: "VERSION_BUMP_COMMITTED",
      updatedAt: new Date().toISOString()
    };
    writeStagedAndReplace(txFilePath, JSON.stringify(committed, null, 2), true);
    cleanupVersionTxArtifacts(committed, txFilePath);

    return {
      txId,
      previousVersionName: state.currentVersionName,
      previousVersionCode: state.currentVersionCode,
      nextVersionName: state.nextVersionName,
      nextVersionCode: state.nextVersionCode,
      modifiedFiles: [state.packageJsonPath, state.appJsonPath]
    };
  } catch (err: unknown) {
    // If simulated crash, leave active-version-tx.json intact so recoverPendingVersionTransaction can be tested!
    if (err instanceof Error && err.message.startsWith("SIMULATED_CRASH_AFTER_FILE_")) {
      throw err;
    }

    rollbackVersionTransaction(tx);
    const rolledBack: VersionTransactionJournal = {
      ...tx,
      state: "VERSION_BUMP_ROLLED_BACK",
      updatedAt: new Date().toISOString()
    };
    writeStagedAndReplace(txFilePath, JSON.stringify(rolledBack, null, 2), true);
    cleanupVersionTxArtifacts(rolledBack, txFilePath);

    throw new LaunchFlowError(
      `Android version bump failed and was rolled back: ${err instanceof Error ? err.message : String(err)}`,
      "VERSION_BUMP_FAILED"
    );
  }
}

