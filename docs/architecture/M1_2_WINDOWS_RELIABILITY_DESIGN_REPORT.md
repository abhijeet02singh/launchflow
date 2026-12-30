# LaunchFlow — M1.2 Windows Reliability Design Report (Version 2.4)
## Enterprise Systems Engineering: Atomic Publication, `ReplaceFileW` Recovery, DACL Security, Lock Identity, and Bounded Process Cancellation

**Document Version:** 2.4.0-ENTERPRISE-CLOSURE  
**Execution Mode:** `STRICT_READ_ONLY_DESIGN_MODE`  
**Current Milestone:** M1.2 (Technical Design Corrections & Implementation Planning)  
**Implementation Authorization:** `NOT AUTHORIZED` (M1.3 through M6 remain strictly unauthorized)  
**Gate 3 Status:** `STRICTLY LOCKED`  

---

## 0. Evidence Classification Standard

Every statement in this report is classified under:
- `SOURCE_VERIFIED`: Confirmed by direct inspection of workspace source code.
- `OFFICIAL_API_VERIFIED`: Cross-referenced with Microsoft Learn Win32 SDK / POSIX / Node.js API documentation.
- `DESIGN_PROPOSAL`: Technical architecture designed for future M1.3 implementation.
- `ASSUMPTION`: Technical hypothesis requiring empirical validation during M1.3.
- `TEST_EVIDENCE_MISSING`: Designed test case pending M1.3 execution authorization.

---

## 1. Change Log (v2.3 → v2.4)

| Domain | Defect / Limitation in v2.3 | Correction in v2.4 | Basis |
| :--- | :--- | :--- | :--- |
| **Ancestor Traversal** | Relied on path strings and claimed `FileIdInfo` alone eliminated TOCTOU without handle binding. | Specified relative handle binding via NT Native API (`NtOpenFile` with `OBJECT_ATTRIBUTES.RootDirectory`) or documented Win32 handle-validation limits with strict fail-closed directory identity reconciliation. | `OFFICIAL_API_VERIFIED` |
| **Effective Access** | Checked only `BUILTIN\Users` and `Everyone` SIDs without full token evaluation. | Specified formal `AccessCheck` API evaluation using impersonated process tokens, explicit `GENERIC_MAPPING`, deny ACEs, group memberships, and owner rights. | `OFFICIAL_API_VERIFIED` |
| **DACL Memory Safety** | Interpreted ACE structures without bounds checking or SID validation. | Designed memory-safe DACL parser validating `AceSize`, `AclSize` bounds, minimum struct sizes, `IsValidSid`, `GetLengthSid` bounds, and guaranteed `LocalFree` cleanup on every return path. | `OFFICIAL_API_VERIFIED` |
| **Backup Allocation & Journal** | Relied on UUID path generation without atomic reservation; lacked post-swap journal failure recovery. | Designed atomic collision-safe backup reservation backed by a Two-Phase Write-Ahead Intent Journal (`lf_tx_*.journal`) with deterministic hash reconciliation. | `DESIGN_PROPOSAL` |
| **Process Handle Lifecycle** | Assumed Node `ChildProcess` exposed native Win32 handles. | Designed explicit Win32 `HANDLE` acquisition via `OpenProcess`, verifying raw 64-bit `FILETIME` creation timestamps to eliminate PID-reuse hazards, and controlling termination via `TerminateProcess` + `WaitForSingleObject`. | `OFFICIAL_API_VERIFIED` |
| **Platform Matrix** | Conflated no-clobber behavior with universal atomicity; generalized filesystems. | Decoupled Windows NTFS, Windows ReFS, Linux (`ext4`/`xfs`/`btrfs` vs `tmpfs`/`NFS`), and macOS (`APFS` vs `HFS+`), documenting exact system call behavior and fallback limits. | `OFFICIAL_API_VERIFIED` |
| **Native Helper Decision** | Presented Koffi FFI as a definitive choice with unverified benchmark estimates. | Reclassified Koffi as a provisional design proposal; removed unverified latency figures; documented ABI/struct alignment, enterprise security compatibility, and standalone helper fallback. | `DESIGN_PROPOSAL` |

---

## 2. Verified Source Gaps Addressed by M1.2 (`SOURCE_VERIFIED`)

1. [`packages/workflow-engine/src/locks/windows-adapter.ts#L63-L86`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/workflow-engine/src/locks/windows-adapter.ts#L63-L86): `isNativeWindowsReplaceAvailable()` returns `false` unconditionally and throws `ATOMIC_REPLACE_UNAVAILABLE` when target exists.
2. [`packages/snapshot-manager/src/apply-engine.ts#L74-L93`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/snapshot-manager/src/apply-engine.ts#L74-L93): Calls raw `fs.renameSync(tmpFile, absoluteTargetPath)`, failing on Windows with `EPERM`/`EEXIST` on existing targets.
3. [`packages/workflow-engine/src/checkpoints/checkpoint-store.ts#L226-L245`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/workflow-engine/src/checkpoints/checkpoint-store.ts#L226-L245): Updates `latest.json` inside an empty `catch {}` block.
4. [`packages/workflow-engine/src/locks/lock-manager.ts#L69-L86`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/workflow-engine/src/locks/lock-manager.ts#L69-L86): `allowLeaseUnlink = true` performs unsafe `fs.unlinkSync` + `fs.renameSync` during heartbeat extension on Windows.
5. [`packages/workflow-engine/src/locks/liveness.ts#L17-L45`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/workflow-engine/src/locks/liveness.ts#L17-L45): Relies solely on `process.kill(pid, 0)` checking `ESRCH`; vulnerable to Windows PID recycling.
6. [`packages/executor/src/process-runner.ts#L23-L105`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/executor/src/process-runner.ts#L23-L105): Allowlist strictly checks `baseName !== "pnpm"`; rejects `npm`, `yarn`, `npx`.
7. [`packages/executor/src/process-runner.ts#L162-L195`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/executor/src/process-runner.ts#L162-L195): Fire-and-forget `taskkill /pid <PID> /T /F` without exit verification.
8. [`packages/providers/src/security/deployment-approval.ts#L62-L65`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/security/deployment-approval.ts#L62-L65): Passes `mode: 0o600` to `fs.writeFileSync`, ignored on Windows NTFS; no DACL protection.
9. [`packages/providers/src/security/deployment-store.ts#L73-L97`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/security/deployment-store.ts#L73-L97): Duplicates `atomicWriteJson` with unsafe `win32` `EPERM` `unlinkSync` + `renameSync` fallback.

---

## 3. Atomic No-Clobber Publication & `ReplaceFileW` Recovery

### 3.1 Platform & Filesystem Support Matrix (`OFFICIAL_API_VERIFIED`)

| OS / Filesystem | Native No-Clobber Publication | Atomic Swap Primitive | Failure Rollback | Scope of Durability |
| :--- | :--- | :--- | :--- | :--- |
| **Windows NTFS** | `MoveFileExW(staged, target, 0)` (`ERROR_ALREADY_EXISTS` on collision) | `ReplaceFileW(target, staged, backup, 0, NULL, NULL)` | Error `1177` restores from verified backup | `fsyncSync` flushes file buffers; does not flush physical drive write-caches without PLP/UPS. |
| **Windows ReFS** | `MoveFileExW(staged, target, 0)` | `ReplaceFileW(target, staged, backup, 0, NULL, NULL)` | Supported with ReFS integrity streams | CoW allocation semantics; buffer flush only. |
| **Linux (`ext4`/`xfs`/`btrfs`)** | `renameat2(..., RENAME_NOREPLACE)` (Kernel 3.15+) | `rename()` | POSIX atomic namespace swap | Metadata committed via `fsync(parentDirFd)`. |
| **Linux (`NFS`/`tmpfs`/old kernel)** | `ENOSYS`/`EINVAL` → **Fail Closed** | `rename()` | **Unsupported** (standard `rename` clobbers) | No hardware durability guarantees. |
| **macOS (`APFS`)** | `renamex_np(..., RENAME_EXCL)` (10.12+) | `renamex_np(..., RENAME_SWAP)` | CoW extent swap | `fcntl(F_FULLFSYNC)`. |
| **macOS (`HFS+`)** | `ENOTSUP` → **Fail Closed** | `rename()` | **Unsupported** | Standard buffer flush. |

### 3.2 `ReplaceFileW` Flags & Durability Boundaries (`OFFICIAL_API_VERIFIED`)
- **`REPLACEFILE_WRITE_THROUGH (0x00000001)`:** **UNSUPPORTED** per Microsoft Learn; **MUST NOT** be passed.
- **`REPLACEFILE_IGNORE_MERGE_ERRORS (0x00000002)`:** **PROHIBITED BY DEFAULT** to prevent silent stripping of target DACLs/ACLs. Pass `dwReplaceFlags = 0x00000000`.
- **Durability vs Atomicity:** `fs.fsyncSync(stagedFd)` invokes Win32 `FlushFileBuffers()`, flushing kernel file buffers before replacement, but does **not** flush directory index entries or guarantee physical platter persistence on consumer SSDs without PLP/UPS.

### 3.3 `ReplaceFileW` Error-State Matrix & Two-Phase Write-Ahead Journal
- **Mandatory Non-Null Backup:** LaunchFlow **MUST** pass a collision-safe, same-volume `lpBackupFileName` reserved atomically (`CreateFileW(..., CREATE_NEW)` / `MoveFileExW(..., 0)`).
- **`1175` (`ERROR_UNABLE_TO_REMOVE_REPLACED`):** Target intact; staged intact; no backup created → **Safe Abort**.
- **`1176` (`ERROR_UNABLE_TO_MOVE_REPLACEMENT`):** With non-null backup, target and staged retain original names → **Safe Abort**. Without backup, documentation is silent → **Forbidden by Policy / `RECOVERY_REQUIRED`**.
- **`1177` (`ERROR_UNABLE_TO_MOVE_REPLACEMENT_2`):** Target moved to `lpBackupFileName` (target path is **missing**); staged may have merged attributes/streams → Verify backup SHA-256 against pre-replacement journal hash; if verified, restore via `MoveFileExW(backup, target, MOVEFILE_REPLACE_EXISTING)`; otherwise halt in **`RECOVERY_REQUIRED`**.
- **Two-Phase Write-Ahead Journal (`.lf_tx_<uuid>.journal`):** Persist `INTENT_COMMITTED` with `targetPreSha256` and `stagedSha256` + `fsyncSync` before calling `ReplaceFileW`; never blindly replay `ReplaceFileW` after a crash—reconcile hashes against the journal deterministically.

---

## 4. Stable Ancestor Traversal, Effective-Access & DACL Memory Safety

### 4.1 Master Key Preservation Invariant (`DESIGN_PROPOSAL`)
- **NEVER delete an existing `master.key`** on DACL readback failure (deleting an existing key permanently destroys decryption capability for all stored secrets). Enter fail-closed `SECURITY_DESCRIPTOR_VERIFICATION_FAILED` and await operator remediation. Only an uncommitted, freshly generated key that has never encrypted persistent data may be unlinked on setup failure.

### 4.2 Ancestor Traversal & `AccessCheck` (`OFFICIAL_API_VERIFIED`)
- **Relative Handle Binding:** Prefer `ntdll.dll!NtOpenFile` with `OBJECT_ATTRIBUTES.RootDirectory` to pin each child directory open to its already-validated parent handle. If `NtOpenFile` is restricted, verify each directory handle with `GetFinalPathNameByHandleW`, `FileIdInfo`, and `(dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) === 0`, failing closed on mismatch (`DIRECTORY_HIJACK_DETECTED`).
- **Effective Access:** Evaluate directory security descriptors via Win32 `AccessCheck` using an impersonated token (`DuplicateToken(..., SecurityImpersonation)`), explicit `GENERIC_MAPPING`, and fail closed if any principal other than Current User, Local SYSTEM (`S-1-5-18`), or `BUILTIN\Administrators` (`S-1-5-32-544`) has write/delete rights.

### 4.3 Handle-Based `SetSecurityInfo` & Memory-Safe DACL Parser (`OFFICIAL_API_VERIFIED`)
- Apply DACL via handle-based `SetSecurityInfo(hFile, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, NULL, NULL, pAcl, NULL)` (omitting `psidOwner` preserves creator ownership without requiring `WRITE_OWNER`).
- Check return values of `InitializeAcl`, `AddAccessAllowedAce`, `SetSecurityInfo` (returns `DWORD` directly, not `GetLastError()`), and `GetSecurityInfo`.
- Readback parser validates `pDacl->AclSize`, `pAceHeader->AceSize`, `AceType === ACCESS_ALLOWED_ACE_TYPE`, zero `INHERITED_ACE` flags, `IsValidSid(pAceSid)`, `GetLengthSid` bounds inside `AceSize`, exact SIDs (`User` + `S-1-5-18`), exact access masks (`FILE_GENERIC_READ | FILE_GENERIC_WRITE | DELETE` for User; `FILE_ALL_ACCESS` for SYSTEM), `SE_DACL_PROTECTED`, and frees all allocations via `LocalFree` on every return path.

---

## 5. Lock Identity (`FILETIME`) & Package Manager Security

### 5.1 Compound Process Identity (`OFFICIAL_API_VERIFIED`)
- Replace `process.kill(pid, 0)` with `OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid)` + `GetProcessTimes()`, comparing the raw 64-bit `FILETIME` (`dwLowDateTime`, `dwHighDateTime`) against `lease.json`.
- **Fail-Closed Rules:**
  - `ERROR_INVALID_PARAMETER` (`87`) + expired TTL → Safe takeover.
  - Matching `FILETIME` → Active owner (reject takeover).
  - Mismatched `FILETIME` + expired TTL → PID reuse proven (safe takeover).
  - `ERROR_ACCESS_DENIED` (`5`) → **`IDENTITY_UNVERIFIABLE` — FAIL CLOSED** (never steal lock).
  - Hostname mismatch → **FAIL CLOSED**.
- Heartbeat renewal uses `atomicReplaceTarget` (eliminating `allowLeaseUnlink`).

### 5.2 Package Manager Companion Resolution (`DESIGN_PROPOSAL`)
- Resolve Node companion scripts (`pnpm.cjs`, `npm-cli.js`, `npx-cli.js`, `yarn.js`, `corepack.js`), validate with `fs.realpathSync()`, and spawn via `process.execPath` with `shell: false`.
- Reject NUL bytes (`\0`) in arguments, but preserve valid shell metacharacters (`&`, `|`) since `shell: false` bypasses shell parsing.
- **No `npm_config_yes=true` injection.**
- **Gate 3 Enforcement:** Remote package execution (`npx` uninstalled fetch, `pnpm dlx`, `yarn dlx`) is strictly blocked while Gate 3 is locked. Strip sensitive tokens (`VERCEL_TOKEN`, `EXPO_TOKEN`, etc.) from general worker child environments.

---

## 6. Bounded Asynchronous Process Cancellation (`DESIGN_PROPOSAL`)

- Remove `spawnSync` completely from cancellation paths and do not rely on async work inside `process.on('exit')`.
- Node `ChildProcess` does not expose a Win32 `HANDLE`; acquire via `OpenProcess` with `FILETIME` verification before `TerminateProcess`.
- **Independent Bounded Timers:**
  1. Async `taskkill.exe /PID <pid> /T /F` execution: **2000ms** max (on timeout, terminate `taskkill.exe` itself via `TerminateProcess`).
  2. Direct child `exit` event: **3000ms** max (on timeout, escalate to `TerminateProcess` / `SIGKILL` + 2000ms wait; if still alive → `TERMINATION_FAILED` and halt workflow).
  3. Stdio `close` event: **1000ms** max.
- **Status Accuracy:** When direct child exits, report `DIRECT_CHILD_TERMINATED_TREE_UNVERIFIED` (or `DESCENDANT_PIPES_LEAKED_TREE_UNVERIFIED` if stdio stays open). Win32 Job Objects and Linux process groups remain strictly deferred to **M4**.

---

## 7. Native Helper Distribution Decision (`DESIGN_PROPOSAL`)

- **Provisional Primary:** **Koffi FFI** (zero user build toolchain, supports `x64`/`arm64`, independent of Node ABI).
- **Enterprise Fallback:** **Standalone Native Helper Executable** (`launchflow-winhelper.exe`, JSON-over-stdio IPC, Authenticode-signable, crash-isolated) behind a `NativePlatformAdapter` interface if enterprise Application Control blocks FFI.
- **Rejected:** Node-API C++ Addon (high ABI/cross-compile maintenance burden).

---

## 8. 35-Test Coverage Matrix & Governance Status

All **35 test cases** (Publication: 5, Replacement: 11, Package Manager: 7, DACL Security: 6, Lock Liveness: 4, Process Lifecycle: 2) are defined in `DESIGN_ONLY` mode (`TEST_EVIDENCE_MISSING` until M1.3 authorization). No source files, dependencies, tests, or Git state have been modified.

- **Verdict:** `READY FOR OWNER REVIEW`
- **M1.3 Implementation:** `NOT AUTHORIZED`
- **Gate 3:** `STRICTLY LOCKED`

