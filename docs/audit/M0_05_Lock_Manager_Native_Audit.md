# LaunchFlow — Milestone M0: Deliverable 05
## Lock Manager & Native Windows Audit

**Audit Target:** Local workspace `C:\Users\ankit\Downloads\project\launchflow`  
**Audit Date:** 2026-11-11  
**Auditor Roles:** Principal Software Architect, Rust Systems Engineer, Windows Systems Internals Auditor  
**Audit Boundary:** Strictly Read-Only  
**Gate 3 Status:** STRICTLY LOCKED  

---

### 1. Executive Summary

A critical objective of this audit was to inspect the implementation of the Native Windows Lock Manager specified in previous Gate 2 milestones (Gate 2.1 through Gate 2.8).

**AUDIT FINDING:**
- **Zero Native Rust Code Exists:** There is no Cargo manifest (`Cargo.toml`), no Rust source code (`*.rs`), and no Rust workspace in the repository.
- **Zero Native Windows C/C++ or Win32 API Bindings Exist:** There are no C/C++ files (`*.c`, `*.cpp`, `*.h`), no Node-API addons, and no references to Win32 functions (`LockFileEx`, `UnlockFileEx`, `CancelIoEx`, `CreateIoCompletionPort`, `GetOverlappedResult`).
- **All Gate 2.1–2.8 Native Specifications are SPECIFICATION-ONLY or MISSING.**
- The existing Lock Manager is implemented entirely in TypeScript using Node.js filesystem primitives (`fs.mkdirSync`, `fs.writeFileSync`, `fs.unlinkSync`, `fs.rmdirSync`, `process.kill`).

---

### 2. Detailed Technical Audit of Gate 2 Specifications vs. Actual Source Code

| Native Subsystem / Specification | Specified in Gate 2 | Actual Code Status | Evidence / Source Citation |
| :--- | :--- | :---: | :--- |
| **Native Rust Crate / Module** | High-performance safe native locking crate | **MISSING** | No `Cargo.toml` or `*.rs` files found in workspace |
| **Win32 `LockFileEx` Binding** | Byte-range exclusive file locking (`LOCKFILE_EXCLUSIVE_LOCK`) | **MISSING** | 0 occurrences across all codebase files |
| **Win32 `UnlockFileEx` Binding**| Byte-range unlock on release / teardown | **MISSING** | 0 occurrences across all codebase files |
| **Win32 `CancelIoEx` Handling** | Asynchronous IO cancellation on timeout or abort | **MISSING** | 0 occurrences across all codebase files |
| **Windows IOCP (I/O Completion Ports)** | Scalable async completion handling for overlapped locks | **MISSING** | 0 occurrences across all codebase files |
| **`OVERLAPPED` Struct Management**| Pinned memory management for async Windows file I/O | **MISSING** | 0 occurrences across all codebase files |
| **Windows `HANDLE` Lifecycle** | Safe RAII wrapper ensuring handles are closed on drop/crash | **MISSING** | No Win32 handle management implemented |
| **Atomic Reference Accounting** | Atomic reference counting for concurrent handle sharing | **MISSING** | No native reference counting implemented |
| **`Arc` Rust Ownership Model** | Cross-thread ownership of lock structures in Rust | **MISSING** | No Rust runtime present |
| **Pinned Memory & Buffer Guarantees** | Preventing GC / allocator relocation during overlapped I/O | **MISSING** | No native memory pinning present |
| **Thread Quarantine & Teardown** | Isolating deadlocked threads and preventing resource leaks | **MISSING** | No native thread isolation present |
| **Win32 `ReplaceFileW` Adapter** | Atomic file replacement on Windows | **STUB HOOK ONLY** | `packages/workflow-engine/src/locks/windows-adapter.ts#L4-L35` |

---

### 3. Detailed Inspection of Existing TypeScript Lock Manager

The existing Lock Manager is implemented in:
- `packages/workflow-engine/src/locks/lock-manager.ts` (521 lines)
- `packages/workflow-engine/src/locks/liveness.ts` (46 lines)
- `packages/workflow-engine/src/locks/windows-adapter.ts` (91 lines)

#### 3.1 Lock Acquisition Mechanism
- **Implementation:** Directory creation using `fs.mkdirSync(lockDir, { recursive: false })` (`lock-manager.ts#L152`).
- **Mutual Exclusion Principle:** Relies on the operating system's atomic guarantee that `mkdir` fails with `EEXIST` if the directory already exists.
- **Lock Directory Path:** `.launchflow/locks/pipeline-<pipelineId>.lock` (e.g. `pipeline-web.lock`, `pipeline-android.lock`).
- **Metadata:** Creates `.launchflow/locks/pipeline-<pipelineId>.lock/lease.json` containing:
  ```json
  {
    "schemaVersion": "1.0",
    "pipelineId": "web",
    "leaseId": "uuid-...",
    "runId": "run-...",
    "pid": 1234,
    "hostname": "WORKSTATION",
    "createdAt": "2026-11-11T...",
    "expiresAt": "2026-11-11T...",
    "heartbeatAt": "2026-11-11T...",
    "ttlMs": 30000
  }
  ```

#### 3.2 Heartbeat Extension
- Sets a Node.js `setInterval` timer (default 10s) with `timer.unref()` (`lock-manager.ts#L327-L330`).
- Each heartbeat re-reads `lease.json` to verify `leaseId` has not been stolen, extends `expiresAt`, and atomically overwrites `lease.json`.
- If lease ownership is lost, invokes `onOwnershipLost()` callback and aborts the pipeline's `AbortController`.

#### 3.3 Process Liveness & Stale Lock Takeover
- In `liveness.ts#L17-L45`:
  - Compares `recordedHostname` with current hostname. If they differ, returns `"unknown"` (fail-closed rule: cross-host liveness cannot be safely determined).
  - On local host, executes `process.kill(pid, 0)`:
    - If it succeeds: `"alive"`.
    - If it throws `ESRCH`: `"dead"`.
    - If it throws `EPERM`: `"alive"` (process exists under another user).
    - Any other error: `"unknown"`.
- Stale lock takeover rule (`lock-manager.ts#L218-L248`): Automatic takeover is permitted **ONLY IF** the local PID is confirmed dead (`ESRCH`) **AND** the lease expiration timestamp (`expiresAt`) has passed.

#### 3.4 Incomplete Lock Metadata Crash Window
- If `lockDir` exists but `lease.json` is missing, empty, or malformed (`readLeaseMetadata()`), the manager **FAILS CLOSED** with `INCOMPLETE_LOCK_METADATA` (`lock-manager.ts#L167-L175`).
- Manual operator intervention is required via `launchflow unlock <target> --force-incomplete -y`.

---

### 4. Windows Adapter Vulnerability Analysis (`windows-adapter.ts`)

Let us examine the exact source code in `packages/workflow-engine/src/locks/windows-adapter.ts`:

```ts
export function isNativeWindowsReplaceAvailable(): boolean {
  if (customAdapter) {
    return true;
  }
  try {
    if (process.platform === "win32") {
      return false; // Pure Node is default
    }
  } catch {
    return false;
  }
  return false;
}

export function atomicReplaceExistingTarget(
  targetPath: string,
  replacementPath: string,
  backupPath?: string
): void {
  if (fs.existsSync(targetPath)) {
    if (process.platform === "win32") {
      if (isNativeWindowsReplaceAvailable()) {
        replaceFileWithNativeAdapter(targetPath, replacementPath, backupPath);
        return;
      }
      // Pure Node on Windows: fail closed without modifying existing target
      try {
        fs.unlinkSync(replacementPath);
      } catch {
        // ignore
      }
      throw new PipelineLockError(
        "ATOMIC_REPLACE_UNAVAILABLE",
        `Atomic file replacement for existing target '${targetPath}' is unavailable on Windows without native ReplaceFileW. Existing target was preserved intact.`,
        { lockPath: targetPath }
      );
    }
  }

  // Target does not exist, or running on POSIX where renameSync over existing target is atomic
  fs.renameSync(replacementPath, targetPath);
}
```

#### Critical Behavioral & Reliability Implications on Windows:

1. **POSIX vs Windows Asymmetry:**
   - On POSIX (Linux / macOS), `fs.renameSync(tempFile, targetFile)` is guaranteed by the OS kernel to be an atomic overwrite even if `targetFile` already exists.
   - On Windows (NTFS / ReFS), `fs.renameSync(tempFile, targetFile)` throws `EPERM` or `EEXIST` if `targetFile` already exists.
2. **Fail-Closed Failure Mode in Pure Node on Windows:**
   - If `atomicReplaceExistingTarget` is called on Windows when `targetPath` exists and no mock adapter is registered, it **THROWS** `PipelineLockError("ATOMIC_REPLACE_UNAVAILABLE")`.
   - In `lock-manager.ts#L74-L82`, when writing `lease.json`, `allowLeaseUnlink = true` is passed:
     ```ts
     if (allowLeaseUnlink) {
       try {
         fs.unlinkSync(targetPath);
       } catch {}
       fs.renameSync(tempPath, targetPath);
       return;
     }
     ```
     This non-atomic sequence (`unlinkSync` followed by `renameSync`) creates a tiny race condition / crash window on Windows where `targetPath` does not exist.
   - In `apply-engine.ts#L82`, `atomicWriteProjectFile` calls:
     ```ts
     fs.renameSync(tmpFile, absoluteTargetPath);
     ```
     On Windows, if `absoluteTargetPath` already exists, `fs.renameSync` will fail if the file is locked or open, or fail on certain Windows configurations.

---

### 5. Verdict and Recommendation

1. **Gate 3 Status:** Must remain **STRICTLY LOCKED**.
2. **Native Implementation Verdict:** Gate 2.1–2.8 native Windows lock manager specifications **have not been implemented in source code**.
3. **Current Functionality:** The TypeScript directory-based lock implementation (`fs.mkdirSync` + `lease.json` + heartbeat + `process.kill(pid, 0)`) is functional and passes all existing multi-process tests in `tests/phase5-3-recovery-locks.test.ts` and `tests/phase5-3-final-verification.test.ts`.
4. **Target Architecture Decision:**
   - **Do NOT hold up overall product progress** attempting to build a complex Rust IOCP kernel driver if the TypeScript directory lock provides verified process exclusion across pipelines.
   - Implement a lightweight Win32 `ReplaceFileW` Node-API / FFI addon or helper utility to solve the atomic overwrite gap cleanly, or build the native Rust module in a dedicated follow-up phase after M0 alignment.

