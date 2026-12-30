import {
  ERROR_ACCESS_DENIED,
  ERROR_INVALID_PARAMETER,
  PROCESS_QUERY_LIMITED_INFORMATION,
  PROCESS_TERMINATE,
  SYNCHRONIZE,
  WAIT_OBJECT_0,
  WAIT_TIMEOUT,
  getWin32Bindings,
  isInvalidHandle
} from "./ffi.js";

export interface WindowsProcessIdentity {
  readonly status: "alive" | "dead" | "unknown";
  readonly pid: number;
  /**
   * Raw 64-bit Windows FILETIME (100-nanosecond intervals since 1601-01-01 UTC) as decimal string.
   */
  readonly creationTimeFileTime?: string | undefined;
  readonly reason?: string | undefined;
  readonly win32ErrorCode?: number | undefined;
}

function fileTimeToString(ft: { dwLowDateTime: number; dwHighDateTime: number }): string {
  const val = (BigInt(ft.dwHighDateTime >>> 0) << 32n) | BigInt(ft.dwLowDateTime >>> 0);
  return val.toString();
}

/**
 * Queries a Windows process's liveness and raw 64-bit FILETIME creation timestamp.
 * Fails closed ("unknown") on ERROR_ACCESS_DENIED or unverifiable identity.
 */
export function getWindowsProcessIdentity(pid: number): WindowsProcessIdentity {
  if (process.platform !== "win32") {
    throw new Error("getWindowsProcessIdentity is only supported on Windows.");
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    return { status: "dead", pid, reason: "INVALID_PID" };
  }

  const { koffi, kernel32 } = getWin32Bindings();
  const hProcess = kernel32.OpenProcess(
    PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE,
    false,
    pid
  );

  if (isInvalidHandle(koffi, hProcess)) {
    const err = kernel32.GetLastError();
    if (err === ERROR_INVALID_PARAMETER) {
      return { status: "dead", pid, reason: "PROCESS_NOT_FOUND", win32ErrorCode: err };
    }
    if (err === ERROR_ACCESS_DENIED) {
      return {
        status: "unknown",
        pid,
        reason: "IDENTITY_UNVERIFIABLE_ACCESS_DENIED",
        win32ErrorCode: err
      };
    }
    return {
      status: "unknown",
      pid,
      reason: "OPEN_PROCESS_FAILED",
      win32ErrorCode: err
    };
  }

  try {
    // Check if the process has already exited (handle still open in system)
    const waitRes = kernel32.WaitForSingleObject(hProcess, 0);
    if (waitRes === WAIT_OBJECT_0) {
      return { status: "dead", pid, reason: "PROCESS_EXITED" };
    }

    const creationTime = { dwLowDateTime: 0, dwHighDateTime: 0 };
    const exitTime = { dwLowDateTime: 0, dwHighDateTime: 0 };
    const kernelTime = { dwLowDateTime: 0, dwHighDateTime: 0 };
    const userTime = { dwLowDateTime: 0, dwHighDateTime: 0 };

    if (!kernel32.GetProcessTimes(hProcess, creationTime, exitTime, kernelTime, userTime)) {
      const err = kernel32.GetLastError();
      return {
        status: "unknown",
        pid,
        reason: "GET_PROCESS_TIMES_FAILED",
        win32ErrorCode: err
      };
    }

    return {
      status: "alive",
      pid,
      creationTimeFileTime: fileTimeToString(creationTime)
    };
  } finally {
    kernel32.CloseHandle(hProcess);
  }
}

/**
 * Checks whether a Windows PID is alive AND matches an expected FILETIME creation timestamp.
 * If the PID is alive with a different creation timestamp, PID reuse occurred -> returns "dead".
 */
export function checkWindowsProcessLivenessWithIdentity(
  pid: number,
  expectedCreationTimeFileTime?: string
): "alive" | "dead" | "unknown" {
  const identity = getWindowsProcessIdentity(pid);
  if (identity.status !== "alive") {
    return identity.status;
  }
  if (expectedCreationTimeFileTime !== undefined) {
    if (!identity.creationTimeFileTime) {
      return "unknown";
    }
    if (identity.creationTimeFileTime !== expectedCreationTimeFileTime) {
      // PID was reused by a new process; the original process is dead
      return "dead";
    }
  }
  return "alive";
}

export interface TerminateVerifiedResult {
  readonly terminated: boolean;
  readonly reason:
    | "TERMINATED"
    | "ALREADY_EXITED"
    | "PID_REUSED"
    | "IDENTITY_UNVERIFIABLE"
    | "TERMINATE_CALL_FAILED"
    | "WAIT_TIMEOUT"
    | "WAIT_FAILED";
  readonly win32ErrorCode?: number | undefined;
}

/**
 * Opens a process handle pinned to `expectedCreationTimeFileTime`, calls TerminateProcess,
 * and awaits WaitForSingleObject(hProcess, timeoutMs).
 */
export function terminateWindowsProcessVerified(
  pid: number,
  expectedCreationTimeFileTime: string | undefined,
  timeoutMs: number
): TerminateVerifiedResult {
  if (process.platform !== "win32") {
    throw new Error("terminateWindowsProcessVerified is only supported on Windows.");
  }
  const { koffi, kernel32 } = getWin32Bindings();
  const hProcess = kernel32.OpenProcess(
    PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE,
    false,
    pid
  );

  if (isInvalidHandle(koffi, hProcess)) {
    const err = kernel32.GetLastError();
    if (err === ERROR_INVALID_PARAMETER) {
      return { terminated: true, reason: "ALREADY_EXITED", win32ErrorCode: err };
    }
    return { terminated: false, reason: "IDENTITY_UNVERIFIABLE", win32ErrorCode: err };
  }

  try {
    // Check if already exited before calling TerminateProcess
    if (kernel32.WaitForSingleObject(hProcess, 0) === WAIT_OBJECT_0) {
      return { terminated: true, reason: "ALREADY_EXITED" };
    }

    if (expectedCreationTimeFileTime !== undefined) {
      const creationTime = { dwLowDateTime: 0, dwHighDateTime: 0 };
      const exitTime = { dwLowDateTime: 0, dwHighDateTime: 0 };
      const kernelTime = { dwLowDateTime: 0, dwHighDateTime: 0 };
      const userTime = { dwLowDateTime: 0, dwHighDateTime: 0 };

      if (!kernel32.GetProcessTimes(hProcess, creationTime, exitTime, kernelTime, userTime)) {
        const err = kernel32.GetLastError();
        return { terminated: false, reason: "IDENTITY_UNVERIFIABLE", win32ErrorCode: err };
      }

      if (fileTimeToString(creationTime) !== expectedCreationTimeFileTime) {
        return { terminated: true, reason: "PID_REUSED" };
      }
    }

    if (!kernel32.TerminateProcess(hProcess, 1)) {
      const err = kernel32.GetLastError();
      // Check if it exited concurrently right before TerminateProcess
      if (kernel32.WaitForSingleObject(hProcess, 0) === WAIT_OBJECT_0) {
        return { terminated: true, reason: "ALREADY_EXITED" };
      }
      return { terminated: false, reason: "TERMINATE_CALL_FAILED", win32ErrorCode: err };
    }

    const waitRes = kernel32.WaitForSingleObject(hProcess, Math.max(0, Math.floor(timeoutMs)));
    if (waitRes === WAIT_OBJECT_0) {
      return { terminated: true, reason: "TERMINATED" };
    }
    if (waitRes === WAIT_TIMEOUT) {
      return { terminated: false, reason: "WAIT_TIMEOUT" };
    }
    return { terminated: false, reason: "WAIT_FAILED", win32ErrorCode: kernel32.GetLastError() };
  } finally {
    kernel32.CloseHandle(hProcess);
  }
}

