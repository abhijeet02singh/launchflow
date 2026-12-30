import fs from "node:fs";
import { PipelineLockError } from "@launchflow/core";
import { atomicReplaceTarget, type AtomicReplaceOptions } from "@launchflow/snapshot-manager";

export interface NativeWindowsReplaceAdapter {
  replaceFile(targetPath: string, replacementPath: string, backupPath?: string): boolean;
}

let customAdapter: NativeWindowsReplaceAdapter | null = null;

/**
 * Register a custom or mock native ReplaceFileW adapter (useful for testing or platform plugins).
 */
export function setNativeWindowsReplaceAdapter(adapter: NativeWindowsReplaceAdapter | null): void {
  customAdapter = adapter;
}

/**
 * Determines whether a native Win32 ReplaceFileW adapter is currently available.
 * In M1.3, Koffi FFI Win32 ReplaceFileW is built into @launchflow/snapshot-manager on win32.
 */
export function isNativeWindowsReplaceAvailable(): boolean {
  if (customAdapter) {
    return true;
  }
  return process.platform === "win32";
}

/**
 * Invokes native ReplaceFileW via custom adapter or @launchflow/snapshot-manager's atomicReplaceTarget.
 */
export function replaceFileWithNativeAdapter(
  targetPath: string,
  replacementPath: string,
  backupPath?: string,
  options?: Pick<AtomicReplaceOptions, "txDir" | "protectDacl">
): void {
  if (customAdapter) {
    const ok = customAdapter.replaceFile(targetPath, replacementPath, backupPath);
    if (!ok) {
      throw new PipelineLockError(
        "ATOMIC_REPLACE_UNAVAILABLE",
        `Custom native ReplaceFileW adapter returned false for '${targetPath}'.`,
        { lockPath: targetPath }
      );
    }
    return;
  }

  atomicReplaceTarget({
    targetPath,
    stagedPath: replacementPath,
    txDir: options?.txDir,
    protectDacl: options?.protectDacl
  });
}

/**
 * Atomically replaces an existing target file (or creates a new target with no-clobber semantics).
 *
 * Delegates to `@launchflow/snapshot-manager`'s `atomicReplaceTarget` (which uses Win32 `ReplaceFileW(..., 0)`
 * with mandatory backup + Write-Ahead Journal on existing targets, `MoveFileExW(..., 0)` on new targets,
 * and `fs.renameSync` on POSIX). Never uses unlink-then-rename.
 */
export function atomicReplaceExistingTarget(
  targetPath: string,
  replacementPath: string,
  backupPath?: string,
  options?: Pick<AtomicReplaceOptions, "txDir" | "protectDacl">
): void {
  if (customAdapter && fs.existsSync(targetPath)) {
    replaceFileWithNativeAdapter(targetPath, replacementPath, backupPath, options);
    return;
  }

  atomicReplaceTarget({
    targetPath,
    stagedPath: replacementPath,
    txDir: options?.txDir,
    protectDacl: options?.protectDacl
  });
}
