import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { LaunchFlowError } from "@launchflow/core";
import { applyAndVerifyProtectedDacl, WindowsDaclError } from "./win32/dacl.js";
import {
  ERROR_ACCESS_DENIED,
  ERROR_ALREADY_EXISTS,
  ERROR_FILE_EXISTS,
  ERROR_FILE_NOT_FOUND,
  ERROR_NOT_SAME_DEVICE,
  ERROR_SHARING_VIOLATION,
  ERROR_UNABLE_TO_MOVE_REPLACEMENT,
  ERROR_UNABLE_TO_MOVE_REPLACEMENT_2,
  ERROR_UNABLE_TO_REMOVE_REPLACED,
  FILE_ATTRIBUTE_REPARSE_POINT,
  FILE_FLAG_BACKUP_SEMANTICS,
  FILE_FLAG_OPEN_REPARSE_POINT,
  FILE_SHARE_ALL,
  GENERIC_READ,
  OPEN_EXISTING,
  VOLUME_NAME_GUID,
  getWin32Bindings,
  isInvalidHandle
} from "./win32/ffi.js";
import { checkWindowsProcessLivenessWithIdentity, getWindowsProcessIdentity } from "./win32/process-identity.js";

export type AtomicReplaceJournalState =
  | "INTENT_COMMITTED"
  | "SWAP_COMPLETED"
  | "ROLLBACK_REQUIRED"
  | "BACKUP_CLEANUP_INTENT"
  | "COMMITTED"
  | "ABORTED_SAFE"
  | "ROLLED_BACK"
  | "RECOVERY_REQUIRED";

export type AtomicReplaceErrorCode =
  | "VOLUME_IDENTITY_UNVERIFIED"
  | "TARGET_ALREADY_EXISTS"
  | "REPLACE_TARGET_LOCKED"
  | "REPLACE_STAGED_MOVE_FAILED"
  | "REPLACE_FAILED_ROLLED_BACK"
  | "REPLACE_FAILED"
  | "BACKUP_DACL_ENFORCEMENT_FAILED"
  | "RECOVERY_REQUIRED"
  | "TRANSACTION_IN_PROGRESS";

export class AtomicReplaceError extends LaunchFlowError {
  public readonly replaceErrorCode: AtomicReplaceErrorCode;
  public readonly win32ErrorCode?: number | undefined;
  public readonly recoveryState: AtomicReplaceJournalState;
  public readonly targetPath: string;
  public readonly backupPath?: string | undefined;
  public readonly journalPath?: string | undefined;

  constructor(
    replaceErrorCode: AtomicReplaceErrorCode,
    message: string,
    details: {
      recoveryState: AtomicReplaceJournalState;
      targetPath: string;
      win32ErrorCode?: number | undefined;
      backupPath?: string | undefined;
      journalPath?: string | undefined;
      actionableHint?: string | undefined;
    }
  ) {
    super(message, replaceErrorCode, details.actionableHint);
    this.name = "AtomicReplaceError";
    this.replaceErrorCode = replaceErrorCode;
    this.win32ErrorCode = details.win32ErrorCode;
    this.recoveryState = details.recoveryState;
    this.targetPath = details.targetPath;
    this.backupPath = details.backupPath;
    this.journalPath = details.journalPath;
  }
}

export interface AtomicReplaceJournalRecord {
  readonly seq: number;
  readonly txId: string;
  readonly state: AtomicReplaceJournalState;
  readonly pid: number;
  readonly processCreationFileTime?: string | undefined;
  readonly targetPath: string;
  readonly stagedPath: string;
  readonly backupPath: string;
  readonly targetPreSha256: string;
  readonly stagedSha256: string;
  readonly timestamp: string;
  readonly recordSha256: string;
}

export interface AtomicReplaceOptions {
  readonly targetPath: string;
  readonly stagedPath: string;
  /**
   * Optional directory for transaction journal and backup file.
   * Defaults to `path.dirname(targetPath)` (guaranteed same-volume).
   */
  readonly txDir?: string | undefined;
  /**
   * If true, fails if `targetPath` already exists (no-clobber creation).
   */
  readonly noClobber?: boolean | undefined;
  /**
   * If true, enforces protected User + SYSTEM DACL on journal and backup files.
   */
  readonly protectDacl?: boolean | undefined;
}

export interface AtomicReplaceResult {
  readonly txId: string;
  readonly replacedExisting: boolean;
  readonly targetSha256: string;
}

export interface NativeReplaceTestHook {
  replaceFile?: (
    targetPath: string,
    stagedPath: string,
    backupPath: string,
    flags: number
  ) => { ok: boolean; win32ErrorCode?: number };
  moveFileExNoClobber?: (existingPath: string, newPath: string) => { ok: boolean; win32ErrorCode?: number };
  simulateCrashAfterState?: AtomicReplaceJournalState;
  skipDaclEnforcement?: boolean;
}

let testHook: NativeReplaceTestHook | null = null;

/**
 * Registers a test hook for simulating Win32 ReplaceFileW errors (1175/1176/1177),
 * crash points, and hash mismatches in unit/integration tests.
 */
export function setAtomicReplaceTestHook(hook: NativeReplaceTestHook | null): void {
  testHook = hook;
}

export function sha256File(filePath: string): string {
  const hash = crypto.createHash("sha256");
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return hash.digest("hex");
}

export function fsyncFilePath(filePath: string): void {
  const fd = fs.openSync(filePath, "r+");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function computeRecordSha256(recordWithoutHash: Omit<AtomicReplaceJournalRecord, "recordSha256">): string {
  const keys = Object.keys(recordWithoutHash).sort();
  const sorted: Record<string, unknown> = {};
  for (const k of keys) {
    const val = (recordWithoutHash as Record<string, unknown>)[k];
    if (val !== undefined) {
      sorted[k] = val;
    }
  }
  return crypto.createHash("sha256").update(JSON.stringify(sorted), "utf8").digest("hex");
}

function appendJournalRecord(
  journalFd: number,
  recordWithoutHash: Omit<AtomicReplaceJournalRecord, "recordSha256">
): AtomicReplaceJournalRecord {
  const recordSha256 = computeRecordSha256(recordWithoutHash);
  const fullRecord: AtomicReplaceJournalRecord = {
    ...recordWithoutHash,
    recordSha256
  };
  const line = JSON.stringify(fullRecord) + "\n";
  fs.writeSync(journalFd, line, undefined, "utf8");
  fs.fsyncSync(journalFd);
  return fullRecord;
}

export interface DirectoryVolumeIdentity {
  readonly handle: unknown;
  readonly volumeGuidPrefix: string;
  readonly volumeSerialNumber: number;
}

/**
 * Opens a directory handle with FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT
 * and extracts its kernel-resolved `\\?\Volume{GUID}\` prefix and `dwVolumeSerialNumber`.
 * Fails closed on reparse points, UNC shares, or handle/query failures.
 */
export function openAndVerifyDirectoryVolume(dirPath: string): DirectoryVolumeIdentity {
  const { koffi, kernel32 } = getWin32Bindings();
  const resolved = path.resolve(dirPath);

  const attrs = kernel32.GetFileAttributesW(resolved);
  if (attrs === 0xffffffff) {
    const err = kernel32.GetLastError();
    throw new AtomicReplaceError(
      "VOLUME_IDENTITY_UNVERIFIED",
      `Cannot inspect directory attributes for '${resolved}' (Win32 error ${err}).`,
      { recoveryState: "ABORTED_SAFE", targetPath: resolved, win32ErrorCode: err }
    );
  }
  if ((attrs & FILE_ATTRIBUTE_REPARSE_POINT) !== 0) {
    throw new AtomicReplaceError(
      "VOLUME_IDENTITY_UNVERIFIED",
      `Directory '${resolved}' is a reparse point/junction; refusing atomic replacement.`,
      { recoveryState: "ABORTED_SAFE", targetPath: resolved }
    );
  }

  const handle = kernel32.CreateFileW(
    resolved,
    GENERIC_READ,
    FILE_SHARE_ALL,
    null,
    OPEN_EXISTING,
    FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
    null
  );

  if (isInvalidHandle(koffi, handle)) {
    const err = kernel32.GetLastError();
    throw new AtomicReplaceError(
      "VOLUME_IDENTITY_UNVERIFIED",
      `Failed to open directory handle for '${resolved}' (Win32 error ${err}).`,
      { recoveryState: "ABORTED_SAFE", targetPath: resolved, win32ErrorCode: err }
    );
  }

  try {
    const buf = Buffer.alloc(2048);
    const len = kernel32.GetFinalPathNameByHandleW(handle, buf, 1024, VOLUME_NAME_GUID);
    if (len === 0 || len >= 1024) {
      const err = kernel32.GetLastError();
      throw new AtomicReplaceError(
        "VOLUME_IDENTITY_UNVERIFIED",
        `GetFinalPathNameByHandleW failed for '${resolved}' (Win32 error ${err}).`,
        { recoveryState: "ABORTED_SAFE", targetPath: resolved, win32ErrorCode: err }
      );
    }

    const finalGuidPath = buf.subarray(0, len * 2).toString("utf16le");
    const match = /^(\\\\\?\\Volume\{[0-9a-fA-F-]+\}\\)/.exec(finalGuidPath);
    if (!match) {
      throw new AtomicReplaceError(
        "VOLUME_IDENTITY_UNVERIFIED",
        `Directory '${resolved}' resolved to non-volume path '${finalGuidPath}' (UNC/network shares are not supported for atomic replacement).`,
        { recoveryState: "ABORTED_SAFE", targetPath: resolved }
      );
    }

    const fileInfo: Record<string, unknown> = {
      dwFileAttributes: 0,
      ftCreationTime: { dwLowDateTime: 0, dwHighDateTime: 0 },
      ftLastAccessTime: { dwLowDateTime: 0, dwHighDateTime: 0 },
      ftLastWriteTime: { dwLowDateTime: 0, dwHighDateTime: 0 },
      dwVolumeSerialNumber: 0,
      nFileSizeHigh: 0,
      nFileSizeLow: 0,
      nNumberOfLinks: 0,
      nFileIndexHigh: 0,
      nFileIndexLow: 0
    };

    if (!kernel32.GetFileInformationByHandle(handle, fileInfo)) {
      const err = kernel32.GetLastError();
      throw new AtomicReplaceError(
        "VOLUME_IDENTITY_UNVERIFIED",
        `GetFileInformationByHandle failed for '${resolved}' (Win32 error ${err}).`,
        { recoveryState: "ABORTED_SAFE", targetPath: resolved, win32ErrorCode: err }
      );
    }

    const attrsFromHandle = Number(fileInfo["dwFileAttributes"] ?? 0);
    if ((attrsFromHandle & FILE_ATTRIBUTE_REPARSE_POINT) !== 0) {
      throw new AtomicReplaceError(
        "VOLUME_IDENTITY_UNVERIFIED",
        `Opened directory handle for '${resolved}' is a reparse point.`,
        { recoveryState: "ABORTED_SAFE", targetPath: resolved }
      );
    }

    return {
      handle,
      volumeGuidPrefix: match[1]!.toLowerCase(),
      volumeSerialNumber: Number(fileInfo["dwVolumeSerialNumber"] ?? 0)
    };
  } catch (err) {
    kernel32.CloseHandle(handle);
    throw err;
  }
}

export function assertSameVolumeDirectories(dirs: readonly string[], targetPathForError: string): Array<() => void> {
  const { kernel32 } = getWin32Bindings();
  const uniqueDirs = Array.from(new Set(dirs.map((d) => path.resolve(d))));
  const opened: DirectoryVolumeIdentity[] = [];

  try {
    for (const d of uniqueDirs) {
      opened.push(openAndVerifyDirectoryVolume(d));
    }

    const base = opened[0]!;
    for (let i = 1; i < opened.length; i++) {
      const other = opened[i]!;
      if (
        other.volumeGuidPrefix !== base.volumeGuidPrefix ||
        other.volumeSerialNumber !== base.volumeSerialNumber
      ) {
        throw new AtomicReplaceError(
          "VOLUME_IDENTITY_UNVERIFIED",
          `Cross-volume atomic replacement rejected: '${uniqueDirs[0]}' (${base.volumeGuidPrefix}, serial ${base.volumeSerialNumber}) != '${uniqueDirs[i]}' (${other.volumeGuidPrefix}, serial ${other.volumeSerialNumber}).`,
          { recoveryState: "ABORTED_SAFE", targetPath: targetPathForError }
        );
      }
    }

    return opened.map((o) => () => {
      kernel32.CloseHandle(o.handle);
    });
  } catch (err) {
    for (const o of opened) {
      try {
        kernel32.CloseHandle(o.handle);
      } catch {
        // ignore
      }
    }
    throw err;
  }
}

function invokeMoveFileExNoClobber(existingPath: string, newPath: string): { ok: boolean; win32ErrorCode: number } {
  if (testHook?.moveFileExNoClobber) {
    const res = testHook.moveFileExNoClobber(existingPath, newPath);
    return { ok: res.ok, win32ErrorCode: res.win32ErrorCode ?? 0 };
  }
  const { kernel32 } = getWin32Bindings();
  const ok = kernel32.MoveFileExW(existingPath, newPath, 0);
  const err = ok ? 0 : kernel32.GetLastError();
  return { ok, win32ErrorCode: err };
}

function invokeReplaceFileW(
  targetPath: string,
  stagedPath: string,
  backupPath: string
): { ok: boolean; win32ErrorCode: number } {
  if (testHook?.replaceFile) {
    const res = testHook.replaceFile(targetPath, stagedPath, backupPath, 0);
    return { ok: res.ok, win32ErrorCode: res.win32ErrorCode ?? 0 };
  }
  const { kernel32 } = getWin32Bindings();
  // Mandatory non-NULL backupPath and dwReplaceFlags = 0
  const ok = kernel32.ReplaceFileW(targetPath, stagedPath, backupPath, 0, null, null);
  const err = ok ? 0 : kernel32.GetLastError();
  return { ok, win32ErrorCode: err };
}

function safeUnlink(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // best-effort
  }
}

function enforceBackupDaclIfNeeded(
  backupPath: string,
  targetPath: string,
  journalPath: string,
  protectDacl: boolean
): void {
  if (!protectDacl || testHook?.skipDaclEnforcement || process.platform !== "win32") {
    return;
  }
  try {
    applyAndVerifyProtectedDacl(backupPath, false);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new AtomicReplaceError(
      "BACKUP_DACL_ENFORCEMENT_FAILED",
      `Failed to enforce protected DACL on backup file '${backupPath}': ${msg}`,
      {
        recoveryState: "RECOVERY_REQUIRED",
        targetPath,
        backupPath,
        journalPath,
        win32ErrorCode: err instanceof WindowsDaclError ? err.win32ErrorCode : undefined,
        actionableHint: "Inspect backup and journal files; do not delete backup evidence."
      }
    );
  }
}

/**
 * Atomically publishes `stagedPath` to `targetPath`.
 *
 * - On POSIX: flushes staged file and executes atomic `fs.renameSync`.
 * - On Windows NTFS:
 *   - New target: verifies same-volume handle identity and calls `MoveFileExW(..., 0)` (no-clobber).
 *   - Existing target: executes Two-Phase Write-Ahead Intent Journal + `ReplaceFileW(..., 0)` with mandatory
 *     non-NULL backup path, backup DACL enforcement, hash verification, and deterministic `1175`/`1176`/`1177` handling.
 */
export function atomicReplaceTarget(options: AtomicReplaceOptions): AtomicReplaceResult {
  const targetPath = path.resolve(options.targetPath);
  const stagedPath = path.resolve(options.stagedPath);
  const targetDir = path.dirname(targetPath);
  const stagedDir = path.dirname(stagedPath);
  const txDir = path.resolve(options.txDir ?? targetDir);
  const protectDacl = options.protectDacl ?? true;

  if (!fs.existsSync(stagedPath)) {
    throw new AtomicReplaceError(
      "REPLACE_FAILED",
      `Staged file '${stagedPath}' does not exist.`,
      { recoveryState: "ABORTED_SAFE", targetPath }
    );
  }

  // Always flush staged file contents before replacement dispatch
  fsyncFilePath(stagedPath);
  const stagedSha256 = sha256File(stagedPath);
  const txId = `lf_tx_${Date.now()}_${process.pid}_${crypto.randomUUID()}`;

  // POSIX path
  if (process.platform !== "win32") {
    if (options.noClobber && fs.existsSync(targetPath)) {
      throw new AtomicReplaceError(
        "TARGET_ALREADY_EXISTS",
        `Target '${targetPath}' already exists (no-clobber mode).`,
        { recoveryState: "ABORTED_SAFE", targetPath }
      );
    }
    const existed = fs.existsSync(targetPath);
    fs.renameSync(stagedPath, targetPath);
    return { txId, replacedExisting: existed, targetSha256: stagedSha256 };
  }

  // Windows NTFS path
  const targetExists = fs.existsSync(targetPath);

  if (!targetExists) {
    const closers = assertSameVolumeDirectories([targetDir, stagedDir], targetPath);
    try {
      const moveRes = invokeMoveFileExNoClobber(stagedPath, targetPath);
      if (!moveRes.ok) {
        if (moveRes.win32ErrorCode === ERROR_ALREADY_EXISTS || moveRes.win32ErrorCode === ERROR_FILE_EXISTS) {
          throw new AtomicReplaceError(
            "TARGET_ALREADY_EXISTS",
            `Target '${targetPath}' appeared concurrently during MoveFileExW no-clobber creation.`,
            { recoveryState: "ABORTED_SAFE", targetPath, win32ErrorCode: moveRes.win32ErrorCode }
          );
        }
        throw new AtomicReplaceError(
          "REPLACE_FAILED",
          `MoveFileExW('${stagedPath}', '${targetPath}', 0) failed with Win32 error ${moveRes.win32ErrorCode}.`,
          { recoveryState: "ABORTED_SAFE", targetPath, win32ErrorCode: moveRes.win32ErrorCode }
        );
      }
      return { txId, replacedExisting: false, targetSha256: stagedSha256 };
    } finally {
      for (const close of closers) close();
    }
  }

  if (options.noClobber) {
    throw new AtomicReplaceError(
      "TARGET_ALREADY_EXISTS",
      `Target '${targetPath}' already exists (no-clobber mode).`,
      { recoveryState: "ABORTED_SAFE", targetPath }
    );
  }

  // Existing target replacement via Write-Ahead Journal + ReplaceFileW
  const targetPreSha256 = sha256File(targetPath);
  const journalPath = path.join(txDir, `.lf_tx_${txId}.journal`);
  const backupPath = path.join(txDir, `.lf_bak_${txId}.bak`);

  if (fs.existsSync(backupPath)) {
    throw new AtomicReplaceError(
      "REPLACE_FAILED",
      `Backup path '${backupPath}' unexpectedly exists prior to replacement.`,
      { recoveryState: "ABORTED_SAFE", targetPath, backupPath }
    );
  }

  // Reserve txId atomically with O_CREAT | O_EXCL ("wx")
  let journalFd: number;
  try {
    journalFd = fs.openSync(journalPath, "wx", 0o600);
  } catch (err: unknown) {
    throw new AtomicReplaceError(
      "REPLACE_FAILED",
      `Failed to reserve transaction journal '${journalPath}': ${err instanceof Error ? err.message : String(err)}`,
      { recoveryState: "ABORTED_SAFE", targetPath, journalPath }
    );
  }

  let closers: Array<() => void> = [];
  let processCreationFileTime: string | undefined;
  try {
    if (protectDacl && !testHook?.skipDaclEnforcement) {
      try {
        applyAndVerifyProtectedDacl(journalPath, false);
      } catch {
        // Best-effort on project-dir fallback; state dirs already inherit/enforce
      }
    }

    const identity = getWindowsProcessIdentity(process.pid);
    processCreationFileTime = identity.creationTimeFileTime;

    closers = assertSameVolumeDirectories([targetDir, stagedDir, txDir], targetPath);

    let seq = 1;
    appendJournalRecord(journalFd, {
      seq: seq++,
      txId,
      state: "INTENT_COMMITTED",
      pid: process.pid,
      processCreationFileTime,
      targetPath,
      stagedPath,
      backupPath,
      targetPreSha256,
      stagedSha256,
      timestamp: new Date().toISOString()
    });

    if (testHook?.simulateCrashAfterState === "INTENT_COMMITTED") {
      throw new Error("SIMULATED_CRASH_AFTER_INTENT_COMMITTED");
    }

    const replaceRes = invokeReplaceFileW(targetPath, stagedPath, backupPath);

    if (replaceRes.ok) {
      if (testHook?.simulateCrashAfterState === "SWAP_COMPLETED") {
        // Simulate crash right after ReplaceFileW succeeded, before seq=2 or after seq=2
        appendJournalRecord(journalFd, {
          seq: seq++,
          txId,
          state: "SWAP_COMPLETED",
          pid: process.pid,
          processCreationFileTime,
          targetPath,
          stagedPath,
          backupPath,
          targetPreSha256,
          stagedSha256,
          timestamp: new Date().toISOString()
        });
        throw new Error("SIMULATED_CRASH_AFTER_SWAP_COMPLETED");
      }

      if (fs.existsSync(backupPath)) {
        enforceBackupDaclIfNeeded(backupPath, targetPath, journalPath, protectDacl);
      }

      appendJournalRecord(journalFd, {
        seq: seq++,
        txId,
        state: "SWAP_COMPLETED",
        pid: process.pid,
        processCreationFileTime,
        targetPath,
        stagedPath,
        backupPath,
        targetPreSha256,
        stagedSha256,
        timestamp: new Date().toISOString()
      });

      // Verify BOTH target == stagedSha256 AND backup == targetPreSha256
      if (!fs.existsSync(targetPath) || sha256File(targetPath) !== stagedSha256) {
        throw new AtomicReplaceError(
          "RECOVERY_REQUIRED",
          `Post-replace target hash mismatch on '${targetPath}'. Preserving backup and journal evidence.`,
          {
            recoveryState: "RECOVERY_REQUIRED",
            targetPath,
            backupPath,
            journalPath,
            actionableHint: "Run recovery inspection before retrying; do not delete backup or journal."
          }
        );
      }

      if (!fs.existsSync(backupPath) || sha256File(backupPath) !== targetPreSha256) {
        throw new AtomicReplaceError(
          "RECOVERY_REQUIRED",
          `Post-replace backup '${backupPath}' is missing or hash-mismatched. Preserving evidence.`,
          {
            recoveryState: "RECOVERY_REQUIRED",
            targetPath,
            backupPath,
            journalPath,
            actionableHint: "Preserve backup and journal for forensic audit."
          }
        );
      }

      appendJournalRecord(journalFd, {
        seq: seq++,
        txId,
        state: "BACKUP_CLEANUP_INTENT",
        pid: process.pid,
        processCreationFileTime,
        targetPath,
        stagedPath,
        backupPath,
        targetPreSha256,
        stagedSha256,
        timestamp: new Date().toISOString()
      });

      if (testHook?.simulateCrashAfterState === "BACKUP_CLEANUP_INTENT") {
        throw new Error("SIMULATED_CRASH_AFTER_BACKUP_CLEANUP_INTENT");
      }

      fs.unlinkSync(backupPath);

      appendJournalRecord(journalFd, {
        seq: seq++,
        txId,
        state: "COMMITTED",
        pid: process.pid,
        processCreationFileTime,
        targetPath,
        stagedPath,
        backupPath,
        targetPreSha256,
        stagedSha256,
        timestamp: new Date().toISOString()
      });

      fs.closeSync(journalFd);
      journalFd = -1;
      safeUnlink(journalPath);

      return { txId, replacedExisting: true, targetSha256: stagedSha256 };
    }

    // Handle ReplaceFileW failure codes
    const errCode = replaceRes.win32ErrorCode;

    if (errCode === ERROR_UNABLE_TO_REMOVE_REPLACED || errCode === ERROR_UNABLE_TO_MOVE_REPLACEMENT) {
      // 1175 or 1176 (with non-NULL backup): original target & staged are intact, backup absent
      const targetIntact = fs.existsSync(targetPath) && sha256File(targetPath) === targetPreSha256;
      if (!targetIntact) {
        throw new AtomicReplaceError(
          "RECOVERY_REQUIRED",
          `ReplaceFileW failed with Win32 error ${errCode}, and target '${targetPath}' hash verification failed.`,
          { recoveryState: "RECOVERY_REQUIRED", targetPath, backupPath, journalPath, win32ErrorCode: errCode }
        );
      }

      appendJournalRecord(journalFd, {
        seq: seq++,
        txId,
        state: "ABORTED_SAFE",
        pid: process.pid,
        processCreationFileTime,
        targetPath,
        stagedPath,
        backupPath,
        targetPreSha256,
        stagedSha256,
        timestamp: new Date().toISOString()
      });
      fs.closeSync(journalFd);
      journalFd = -1;
      safeUnlink(journalPath);

      throw new AtomicReplaceError(
        errCode === ERROR_UNABLE_TO_REMOVE_REPLACED ? "REPLACE_TARGET_LOCKED" : "REPLACE_STAGED_MOVE_FAILED",
        `ReplaceFileW failed with Win32 error ${errCode}; original target '${targetPath}' was preserved intact.`,
        { recoveryState: "ABORTED_SAFE", targetPath, win32ErrorCode: errCode }
      );
    }

    if (errCode === ERROR_UNABLE_TO_MOVE_REPLACEMENT_2) {
      // 1177: target is missing, original target was renamed to backupPath
      appendJournalRecord(journalFd, {
        seq: seq++,
        txId,
        state: "ROLLBACK_REQUIRED",
        pid: process.pid,
        processCreationFileTime,
        targetPath,
        stagedPath,
        backupPath,
        targetPreSha256,
        stagedSha256,
        timestamp: new Date().toISOString()
      });

      if (!fs.existsSync(backupPath)) {
        throw new AtomicReplaceError(
          "RECOVERY_REQUIRED",
          `ReplaceFileW returned error 1177 but backup '${backupPath}' does not exist.`,
          { recoveryState: "RECOVERY_REQUIRED", targetPath, backupPath, journalPath, win32ErrorCode: errCode }
        );
      }

      enforceBackupDaclIfNeeded(backupPath, targetPath, journalPath, protectDacl);

      if (sha256File(backupPath) !== targetPreSha256) {
        throw new AtomicReplaceError(
          "RECOVERY_REQUIRED",
          `ReplaceFileW returned error 1177 and backup '${backupPath}' SHA-256 mismatch prevented safe rollback.`,
          { recoveryState: "RECOVERY_REQUIRED", targetPath, backupPath, journalPath, win32ErrorCode: errCode }
        );
      }

      // Non-clobbering restore via MoveFileExW(backupPath, targetPath, 0)
      const restoreRes = invokeMoveFileExNoClobber(backupPath, targetPath);
      if (!restoreRes.ok || !fs.existsSync(targetPath) || sha256File(targetPath) !== targetPreSha256) {
        throw new AtomicReplaceError(
          "RECOVERY_REQUIRED",
          `Error 1177 rollback via MoveFileExW(backup, target, 0) failed (Win32 error ${restoreRes.win32ErrorCode}). Backup preserved at '${backupPath}'.`,
          {
            recoveryState: "RECOVERY_REQUIRED",
            targetPath,
            backupPath,
            journalPath,
            win32ErrorCode: restoreRes.win32ErrorCode
          }
        );
      }

      appendJournalRecord(journalFd, {
        seq: seq++,
        txId,
        state: "ROLLED_BACK",
        pid: process.pid,
        processCreationFileTime,
        targetPath,
        stagedPath,
        backupPath,
        targetPreSha256,
        stagedSha256,
        timestamp: new Date().toISOString()
      });
      fs.closeSync(journalFd);
      journalFd = -1;
      safeUnlink(journalPath);

      throw new AtomicReplaceError(
        "REPLACE_FAILED_ROLLED_BACK",
        `ReplaceFileW failed with Win32 error 1177; original target '${targetPath}' was safely restored from backup.`,
        { recoveryState: "ROLLED_BACK", targetPath, win32ErrorCode: errCode }
      );
    }

    // Handle 2, 5, 17, 32, and other Win32 errors without ever deleting original target
    const targetStillIntact = fs.existsSync(targetPath) && sha256File(targetPath) === targetPreSha256;
    if (targetStillIntact && !fs.existsSync(backupPath)) {
      appendJournalRecord(journalFd, {
        seq: seq++,
        txId,
        state: "ABORTED_SAFE",
        pid: process.pid,
        processCreationFileTime,
        targetPath,
        stagedPath,
        backupPath,
        targetPreSha256,
        stagedSha256,
        timestamp: new Date().toISOString()
      });
      fs.closeSync(journalFd);
      journalFd = -1;
      safeUnlink(journalPath);

      const errorDetail =
        errCode === ERROR_FILE_NOT_FOUND
          ? "ERROR_FILE_NOT_FOUND (2)"
          : errCode === ERROR_ACCESS_DENIED
            ? "ERROR_ACCESS_DENIED (5)"
            : errCode === ERROR_NOT_SAME_DEVICE
              ? "ERROR_NOT_SAME_DEVICE (17)"
              : errCode === ERROR_SHARING_VIOLATION
                ? "ERROR_SHARING_VIOLATION (32)"
                : `Win32 error ${errCode}`;

      throw new AtomicReplaceError(
        errCode === ERROR_SHARING_VIOLATION ? "REPLACE_TARGET_LOCKED" : "REPLACE_FAILED",
        `ReplaceFileW failed with ${errorDetail}; original target '${targetPath}' was preserved intact.`,
        { recoveryState: "ABORTED_SAFE", targetPath, win32ErrorCode: errCode }
      );
    }

    throw new AtomicReplaceError(
      "RECOVERY_REQUIRED",
      `ReplaceFileW failed with Win32 error ${errCode} and filesystem state requires recovery.`,
      { recoveryState: "RECOVERY_REQUIRED", targetPath, backupPath, journalPath, win32ErrorCode: errCode }
    );
  } finally {
    if (journalFd >= 0) {
      try {
        fs.closeSync(journalFd);
      } catch {
        // ignore
      }
    }
    for (const close of closers) {
      try {
        close();
      } catch {
        // ignore
      }
    }
  }
}

export interface JournalRecoveryResult {
  readonly recoveredState: AtomicReplaceJournalState;
  readonly journalRemoved: boolean;
  readonly targetPath: string;
}

/**
 * Recovers an incomplete `.lf_tx_*.journal` transaction according to the Section 6 Recovery Matrix.
 */
export function recoverAtomicReplaceJournal(
  journalPath: string,
  options: { readonly ignoreProcessLiveness?: boolean; readonly protectDacl?: boolean } = {}
): JournalRecoveryResult {
  const resolvedJournal = path.resolve(journalPath);
  const raw = fs.readFileSync(resolvedJournal, "utf8");
  const lines = raw.split(/\r?\n/).filter((l) => l.length > 0);

  if (lines.length === 0) {
    throw new AtomicReplaceError(
      "RECOVERY_REQUIRED",
      `Journal '${resolvedJournal}' is empty; cannot recover safely.`,
      { recoveryState: "RECOVERY_REQUIRED", targetPath: "", journalPath: resolvedJournal }
    );
  }

  const validRecords: AtomicReplaceJournalRecord[] = [];
  for (let i = 0; i < lines.length; i++) {
    const isTrailing = i === lines.length - 1;
    let parsed: AtomicReplaceJournalRecord;
    try {
      parsed = JSON.parse(lines[i]!) as AtomicReplaceJournalRecord;
    } catch {
      if (isTrailing) {
        // Torn trailing EOF line: discard and recover from last valid record
        break;
      }
      throw new AtomicReplaceError(
        "RECOVERY_REQUIRED",
        `Non-trailing JSON corruption at line ${i + 1} in '${resolvedJournal}'.`,
        { recoveryState: "RECOVERY_REQUIRED", targetPath: "", journalPath: resolvedJournal }
      );
    }

    const { recordSha256, ...rest } = parsed;
    const expectedHash = computeRecordSha256(rest);
    if (!recordSha256 || recordSha256 !== expectedHash) {
      if (isTrailing) {
        break;
      }
      throw new AtomicReplaceError(
        "RECOVERY_REQUIRED",
        `Non-trailing recordSha256 mismatch at line ${i + 1} in '${resolvedJournal}'.`,
        { recoveryState: "RECOVERY_REQUIRED", targetPath: parsed.targetPath ?? "", journalPath: resolvedJournal }
      );
    }

    if (validRecords.length > 0 && parsed.seq !== validRecords[validRecords.length - 1]!.seq + 1) {
      throw new AtomicReplaceError(
        "RECOVERY_REQUIRED",
        `Sequence ordering violation at line ${i + 1} (expected ${validRecords[validRecords.length - 1]!.seq + 1}, got ${parsed.seq}).`,
        { recoveryState: "RECOVERY_REQUIRED", targetPath: parsed.targetPath, journalPath: resolvedJournal }
      );
    }

    validRecords.push(parsed);
  }

  if (validRecords.length === 0) {
    throw new AtomicReplaceError(
      "RECOVERY_REQUIRED",
      `No valid journal records found in '${resolvedJournal}'.`,
      { recoveryState: "RECOVERY_REQUIRED", targetPath: "", journalPath: resolvedJournal }
    );
  }

  const last = validRecords[validRecords.length - 1]!;
  const protectDacl = options.protectDacl ?? true;

  // Verify owning process is dead before recovering (unless explicitly bypassed in tests)
  if (!options.ignoreProcessLiveness && process.platform === "win32") {
    const liveness = checkWindowsProcessLivenessWithIdentity(last.pid, last.processCreationFileTime);
    if (liveness === "alive" || liveness === "unknown") {
      throw new AtomicReplaceError(
        "TRANSACTION_IN_PROGRESS",
        `Journal '${resolvedJournal}' is owned by active or unverifiable PID ${last.pid}.`,
        { recoveryState: last.state, targetPath: last.targetPath, journalPath: resolvedJournal }
      );
    }
  }

  if (last.state === "COMMITTED" || last.state === "ABORTED_SAFE" || last.state === "ROLLED_BACK") {
    safeUnlink(resolvedJournal);
    return { recoveredState: last.state, journalRemoved: true, targetPath: last.targetPath };
  }

  if (last.state === "RECOVERY_REQUIRED") {
    throw new AtomicReplaceError(
      "RECOVERY_REQUIRED",
      `Journal '${resolvedJournal}' is already halted in RECOVERY_REQUIRED.`,
      {
        recoveryState: "RECOVERY_REQUIRED",
        targetPath: last.targetPath,
        backupPath: last.backupPath,
        journalPath: resolvedJournal
      }
    );
  }

  const targetExists = fs.existsSync(last.targetPath);
  const backupExists = fs.existsSync(last.backupPath);
  const targetMatchesStaged = targetExists && sha256File(last.targetPath) === last.stagedSha256;
  const targetMatchesPre = targetExists && sha256File(last.targetPath) === last.targetPreSha256;
  const backupMatchesPre = backupExists && sha256File(last.backupPath) === last.targetPreSha256;

  if (last.state === "SWAP_COMPLETED" || last.state === "BACKUP_CLEANUP_INTENT") {
    if (!targetMatchesStaged) {
      throw new AtomicReplaceError(
        "RECOVERY_REQUIRED",
        `Target '${last.targetPath}' is missing or fails stagedSha256 verification during recovery of ${last.state}.`,
        {
          recoveryState: "RECOVERY_REQUIRED",
          targetPath: last.targetPath,
          backupPath: last.backupPath,
          journalPath: resolvedJournal
        }
      );
    }

    if (backupExists) {
      if (!backupMatchesPre) {
        throw new AtomicReplaceError(
          "RECOVERY_REQUIRED",
          `Backup '${last.backupPath}' hash mismatches targetPreSha256; preserving forensic evidence.`,
          {
            recoveryState: "RECOVERY_REQUIRED",
            targetPath: last.targetPath,
            backupPath: last.backupPath,
            journalPath: resolvedJournal
          }
        );
      }

      enforceBackupDaclIfNeeded(last.backupPath, last.targetPath, resolvedJournal, protectDacl);

      const fd = fs.openSync(resolvedJournal, "a");
      let nextSeq = last.seq + 1;
      try {
        if (last.state === "SWAP_COMPLETED") {
          appendJournalRecord(fd, {
            seq: nextSeq++,
            txId: last.txId,
            state: "BACKUP_CLEANUP_INTENT",
            pid: process.pid,
            targetPath: last.targetPath,
            stagedPath: last.stagedPath,
            backupPath: last.backupPath,
            targetPreSha256: last.targetPreSha256,
            stagedSha256: last.stagedSha256,
            timestamp: new Date().toISOString()
          });
        }
        fs.unlinkSync(last.backupPath);
        appendJournalRecord(fd, {
          seq: nextSeq++,
          txId: last.txId,
          state: "COMMITTED",
          pid: process.pid,
          targetPath: last.targetPath,
          stagedPath: last.stagedPath,
          backupPath: last.backupPath,
          targetPreSha256: last.targetPreSha256,
          stagedSha256: last.stagedSha256,
          timestamp: new Date().toISOString()
        });
      } finally {
        fs.closeSync(fd);
      }
      safeUnlink(resolvedJournal);
      return { recoveredState: "COMMITTED", journalRemoved: true, targetPath: last.targetPath };
    }

    // Backup is absent
    if (last.state === "BACKUP_CLEANUP_INTENT") {
      const fd = fs.openSync(resolvedJournal, "a");
      try {
        appendJournalRecord(fd, {
          seq: last.seq + 1,
          txId: last.txId,
          state: "COMMITTED",
          pid: process.pid,
          targetPath: last.targetPath,
          stagedPath: last.stagedPath,
          backupPath: last.backupPath,
          targetPreSha256: last.targetPreSha256,
          stagedSha256: last.stagedSha256,
          timestamp: new Date().toISOString()
        });
      } finally {
        fs.closeSync(fd);
      }
      safeUnlink(resolvedJournal);
      return { recoveredState: "COMMITTED", journalRemoved: true, targetPath: last.targetPath };
    }

    // last.state === "SWAP_COMPLETED" && backup is absent -> NEVER treat as successful cleanup!
    throw new AtomicReplaceError(
      "RECOVERY_REQUIRED",
      `Backup '${last.backupPath}' is missing prior to BACKUP_CLEANUP_INTENT; halting in RECOVERY_REQUIRED.`,
      {
        recoveryState: "RECOVERY_REQUIRED",
        targetPath: last.targetPath,
        backupPath: last.backupPath,
        journalPath: resolvedJournal
      }
    );
  }

  if (last.state === "INTENT_COMMITTED" || last.state === "ROLLBACK_REQUIRED") {
    if (last.state === "INTENT_COMMITTED" && targetMatchesPre && !backupExists) {
      safeUnlink(resolvedJournal);
      return { recoveredState: "ABORTED_SAFE", journalRemoved: true, targetPath: last.targetPath };
    }

    if (last.state === "INTENT_COMMITTED" && targetMatchesStaged && backupMatchesPre) {
      enforceBackupDaclIfNeeded(last.backupPath, last.targetPath, resolvedJournal, protectDacl);
      const fd = fs.openSync(resolvedJournal, "a");
      let nextSeq = last.seq + 1;
      try {
        appendJournalRecord(fd, {
          seq: nextSeq++,
          txId: last.txId,
          state: "SWAP_COMPLETED",
          pid: process.pid,
          targetPath: last.targetPath,
          stagedPath: last.stagedPath,
          backupPath: last.backupPath,
          targetPreSha256: last.targetPreSha256,
          stagedSha256: last.stagedSha256,
          timestamp: new Date().toISOString()
        });
        appendJournalRecord(fd, {
          seq: nextSeq++,
          txId: last.txId,
          state: "BACKUP_CLEANUP_INTENT",
          pid: process.pid,
          targetPath: last.targetPath,
          stagedPath: last.stagedPath,
          backupPath: last.backupPath,
          targetPreSha256: last.targetPreSha256,
          stagedSha256: last.stagedSha256,
          timestamp: new Date().toISOString()
        });
        fs.unlinkSync(last.backupPath);
        appendJournalRecord(fd, {
          seq: nextSeq++,
          txId: last.txId,
          state: "COMMITTED",
          pid: process.pid,
          targetPath: last.targetPath,
          stagedPath: last.stagedPath,
          backupPath: last.backupPath,
          targetPreSha256: last.targetPreSha256,
          stagedSha256: last.stagedSha256,
          timestamp: new Date().toISOString()
        });
      } finally {
        fs.closeSync(fd);
      }
      safeUnlink(resolvedJournal);
      return { recoveredState: "COMMITTED", journalRemoved: true, targetPath: last.targetPath };
    }

    if (!targetExists && backupMatchesPre) {
      enforceBackupDaclIfNeeded(last.backupPath, last.targetPath, resolvedJournal, protectDacl);
      const restoreRes = invokeMoveFileExNoClobber(last.backupPath, last.targetPath);
      if (!restoreRes.ok || !fs.existsSync(last.targetPath) || sha256File(last.targetPath) !== last.targetPreSha256) {
        throw new AtomicReplaceError(
          "RECOVERY_REQUIRED",
          `Recovery rollback via MoveFileExW(backup, target, 0) failed (Win32 error ${restoreRes.win32ErrorCode}).`,
          {
            recoveryState: "RECOVERY_REQUIRED",
            targetPath: last.targetPath,
            backupPath: last.backupPath,
            journalPath: resolvedJournal,
            win32ErrorCode: restoreRes.win32ErrorCode
          }
        );
      }
      safeUnlink(resolvedJournal);
      return { recoveredState: "ROLLED_BACK", journalRemoved: true, targetPath: last.targetPath };
    }
  }

  throw new AtomicReplaceError(
    "RECOVERY_REQUIRED",
    `Unable to safely recover journal '${resolvedJournal}' in state '${last.state}'.`,
    {
      recoveryState: "RECOVERY_REQUIRED",
      targetPath: last.targetPath,
      backupPath: last.backupPath,
      journalPath: resolvedJournal
    }
  );
}

