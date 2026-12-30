import os from "node:os";
import type { ProcessLivenessStatus } from "@launchflow/core";
import {
  checkWindowsProcessLivenessWithIdentity,
  getWindowsProcessIdentity
} from "@launchflow/snapshot-manager";

export interface CheckProcessLivenessOptions {
  readonly currentHostname?: string | undefined;
  /**
   * Optional raw 64-bit Windows FILETIME creation timestamp (decimal string)
   * recorded when the lock/journal was created. Used to detect PID reuse on Windows.
   */
  readonly expectedCreationTime?: string | undefined;
}

/**
 * Returns the OS-level process creation identity token for the specified local PID
 * (raw 64-bit FILETIME decimal string on Windows; `undefined` on POSIX).
 */
export function getProcessCreationIdentity(pid: number): string | undefined {
  if (process.platform !== "win32") {
    return undefined;
  }
  try {
    const id = getWindowsProcessIdentity(pid);
    return id.status === "alive" ? id.creationTimeFileTime : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Checks whether a process with the specified PID (and optional creation timestamp)
 * is currently alive on the local host.
 *
 * Fail-closed rules:
 * 1. If recordedHostname does not match the current machine hostname, return "unknown"
 *    (cross-host liveness cannot be safely determined; never assume a remote process is dead).
 * 2. If PID is not a positive integer, return "dead".
 * 3. On Windows (`win32`):
 *    - Uses `OpenProcess` + `GetProcessTimes` raw 64-bit `FILETIME` creation identity.
 *    - Detects PID reuse when `expectedCreationTime` does not match the live process's `FILETIME` ("dead").
 *    - Fails closed ("unknown") on `ERROR_ACCESS_DENIED` or unverifiable identity.
 * 4. On POSIX (Linux/macOS):
 *    - `process.kill(pid, 0)` returns without throwing if the process is alive.
 *    - `process.kill(pid, 0)` throwing `ESRCH` proves the process does not exist ("dead").
 *    - `process.kill(pid, 0)` throwing `EPERM` proves the process exists under another user ("alive").
 *    - Any other error code or unexpected condition returns "unknown" (fail-closed).
 */
export function checkProcessLiveness(
  pid: number,
  recordedHostname: string,
  options: CheckProcessLivenessOptions = {}
): ProcessLivenessStatus {
  const currentHost = options.currentHostname ?? os.hostname();

  if (recordedHostname.trim().toLowerCase() !== currentHost.trim().toLowerCase()) {
    return "unknown";
  }

  if (!Number.isInteger(pid) || pid <= 0) {
    return "dead";
  }

  if (process.platform === "win32") {
    try {
      return checkWindowsProcessLivenessWithIdentity(pid, options.expectedCreationTime);
    } catch {
      return "unknown";
    }
  }

  try {
    process.kill(pid, 0);
    return "alive";
  } catch (err: unknown) {
    const error = err as NodeJS.ErrnoException;
    if (error.code === "ESRCH") {
      return "dead";
    }
    if (error.code === "EPERM") {
      return "alive";
    }
    return "unknown";
  }
}
