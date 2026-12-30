# LaunchFlow — M1.2 Final Technical Design Consolidation

**Document Status:** Consolidated Technical Design (`STRICT_READ_ONLY_DESIGN_MODE`)  
**Workspace:** `c:\Users\ankit\Downloads\project\launchflow`  
**Date:** 2026-11-17  
**Governance:** M0 Architecture & 6-Milestone Roadmap APPROVED | M1.1 Completed | M1.2 Design Only | M1.3+ NOT AUTHORIZED | Gate 3 STRICTLY LOCKED  

---

## 1. Executive Summary

This document is the single authoritative consolidation of LaunchFlow's **Milestone M1.2** technical design across both:
- **Part A — Windows Reliability & Process Execution** (reconciling all v2.4 corrections and remaining edge cases), and
- **Part B — Provider Architecture Integration** (reconciling `ProviderDescriptor`, capability safety, registry semantics, CLI decoupling, workflow step identification, package dependency boundaries, and M0 roadmap alignment).

All specifications strictly separate **verified source facts**, **official API documentation**, **design proposals**, and **unresolved items**. Zero source files, dependencies, tests, or Git state were modified.

---

## 2. Existing Source Facts vs. Proposed Design

| Area | Existing Source Fact (`SOURCE_VERIFIED`) | Proposed M1.2 Design (`DESIGN_PROPOSAL`) | Target Milestone |
| :--- | :--- | :--- | :--- |
| **Windows Atomic Replace** | `windows-adapter.ts#L63-L86` returns `false` and throws `ATOMIC_REPLACE_UNAVAILABLE`; `apply-engine.ts#L74-L93` and `deployment-store.ts#L73-L97` use unsafe `renameSync`/`unlinkSync`; `checkpoint-store.ts#L226-L245` swallows errors in `catch {}`. | Unified `atomicReplaceTarget` using `MoveFileExW(..., 0)` for no-clobber creation and `ReplaceFileW(..., lpBackup)` with Two-Phase Write-Ahead Journal + `MoveFileExW(..., 0)` rollback. | **M1.3** |
| **Lock Identity & Heartbeats** | `lock-manager.ts#L69-L86` uses `allowLeaseUnlink`; `liveness.ts#L17-L45` checks `process.kill(pid, 0)` only. | Remove `allowLeaseUnlink`; use `atomicReplaceTarget` for heartbeats; verify `OpenProcess` + `GetProcessTimes` raw 64-bit `FILETIME`; fail closed on `ERROR_ACCESS_DENIED`. | **M1.3** |
| **Master Key Security** | `deployment-approval.ts#L62-L65` writes `master.key` with `mode: 0o600` (ignored on Windows NTFS). | Handle-based `SetSecurityInfo` (protected DACL: Current User + `S-1-5-18`), bounds-checked DACL readback parser, `AccessCheck` ancestor validation, and strict preservation of existing keys on verification failure. | **M1.3** |
| **Process Runner & Cancellation** | `process-runner.ts#L23-L105` rejects `npm`/`yarn`/`npx`; `#L162-L195` runs fire-and-forget `taskkill`. | Resolve Node companion scripts (`shell: false`), block remote `npx`/`dlx` under Gate 3, remove `npm_config_yes=true`, and use bounded async cancellation (`OpenProcess` + `FILETIME` + `TerminateProcess`). | **M1.3** |
| **Provider Contracts & Registry** | `SetupProviderAdapter` (8 packages) and `WebDeploymentProvider` (`VercelDeploymentProvider`) are disconnected; `WebProviderRegistry.register()` overwrites silently; CLI hardcodes `"vercel"`. | Add `ProviderDescriptor` in `@launchflow/core`, Approach C capability validation, duplicate guard in `WebProviderRegistry`, `ReconcilableDeploymentProvider`, and `step.providerId?: string`. | **M3** (Design finalized in M1.2) |
| **Mobile / Android Release** | `packages/release-engine/src/index.ts#L6` (`IMPLEMENTED = false`); `buildAndroidWorkflowSteps` isolated & gated. | Keep Android strictly independent from web deployment; implement under Gate 3 in M2. | **M2** |

---

## 3. Final Architecture Decisions

1. **No-Clobber Publication:** Prohibit `open(O_CREAT | O_EXCL)` for final target publication. Stage complete payload in the target directory, `fsyncSync`, and publish atomically via `MoveFileExW(..., 0)` (Windows), `renameat2(..., RENAME_NOREPLACE)` (Linux 3.15+), or `renamex_np(..., RENAME_EXCL)` (macOS 10.12+).
2. **`ReplaceFileW` Flags & Mandatory Backup:** Pass `dwReplaceFlags = 0`. Never use `REPLACEFILE_WRITE_THROUGH` (documented unsupported) or `REPLACEFILE_IGNORE_MERGE_ERRORS` (risks silent ACL loss). Always supply a unique, same-volume `lpBackupFileName`.
3. **Non-Clobbering Recovery:** Error `1177` rollback MUST use `MoveFileExW(backupPath, targetPath, 0)` (never `MOVEFILE_REPLACE_EXISTING`) after verifying `backupPath` SHA-256 against the journal.
4. **Existing `master.key` Preservation:** Never delete an existing `master.key` on DACL verification failure; halt in `SECURITY_DESCRIPTOR_VERIFICATION_FAILED`.
5. **Minimal Provider Integration:** Preserve all 8 `SetupProviderAdapter` packages and `VercelDeploymentProvider` intact. Extend `WebProviderRegistry` rather than replacing it. Keep M0 milestone boundaries (`M1`–`M6`) unchanged.

---

## 4. API Contracts & Responsibilities (Part A & Part B)

### 4.1 Native Win32 Contracts (`OFFICIAL_API_VERIFIED`)
- `MoveFileExW(lpExistingFileName, lpNewFileName, 0)`: Same-volume no-clobber namespace publication; fails with `ERROR_ALREADY_EXISTS` (`183`) / `ERROR_FILE_EXISTS` (`80`) if target exists.
- `ReplaceFileW(lpReplacedFileName, lpReplacementFileName, lpBackupFileName, 0, NULL, NULL)`: Same-volume namespace replacement; error codes `1175`, `1176`, `1177` handled per Section 7.
- `GetFinalPathNameByHandleW(hFile, ..., VOLUME_NAME_GUID)` & `GetFileInformationByHandle`: Handle-derived volume GUID (`\\?\Volume{GUID}\`) and `dwVolumeSerialNumber` verification.
- `SetSecurityInfo` / `GetSecurityInfo` (`advapi32.dll`): Return `DWORD` status directly (not `GetLastError()`).
- `AccessCheck` (`advapi32.dll`): Evaluates effective access using `DuplicateToken(..., SecurityImpersonation)` and `GENERIC_MAPPING`.
- `OpenProcess` / `GetProcessTimes` / `TerminateProcess` / `WaitForSingleObject` / `CloseHandle` (`kernel32.dll`): Handle-pinned process identity and termination.
- `NtOpenFile` (`ntdll.dll`): Native API supporting `OBJECT_ATTRIBUTES.RootDirectory` for parent-handle-pinned directory opens.

### 4.2 Provider Contracts (`DESIGN_PROPOSAL`)
- `ProviderDescriptor` (`@launchflow/core`): `{ id, displayName, domains: readonly ProviderCapabilityDomain[] }`.
- `ReconcilableDeploymentProvider` (`@launchflow/providers`): Optional capability interface for `reconcileIntent`, `attachDeployment`, and `abortIntent`.
- `WorkflowStepDefinition.providerId?: string` (`@launchflow/core`): Optional explicit step provider identifier.

---

## 5. Windows File Replacement Lifecycle

### 5.1 Safe Backup Filename Allocation, Directory Security & Handle-Based Volume Identity
Microsoft's `ReplaceFileW` documentation specifies that `ReplaceFileW` renames `lpReplacedFileName` to `lpBackupFileName` and requires all three paths to reside on the **same volume**. Pre-creating `lpBackupFileName` as a 0-byte placeholder file is unsafe because `ReplaceFileW` expects to rename the replaced file into `lpBackupFileName` and does not guarantee safe acceptance of an arbitrary pre-existing placeholder across all filesystem drivers and permissions.
- **Transaction-ID Reservation vs. Backup-Path Reservation:**
  1. Generate `txId = lf_tx_<epochMs>_<pid>_<128bit_CSPRNG_UUIDv4>`.
  2. **Transaction-ID Reservation:** Atomically reserve `txId` by creating `.lf_tx_<txId>.journal` with `O_CREAT | O_EXCL` (`CREATE_NEW`). This prevents collisions among cooperative LaunchFlow processes.
  3. **Backup-Path Allocation, Directory vs. File-Level DACL Protection & Windows Threat Model:**
     - **Directory Protection vs. Backup-File DACL Preservation (`OFFICIAL_API_VERIFIED`):** On Windows NTFS, same-volume rename/move operations (`MoveFileExW`) and `ReplaceFileW` **preserve the original file's existing security descriptor** rather than automatically inheriting the destination directory's DACL (see [Microsoft Learn — How Permissions Work](https://learn.microsoft.com/en-us/previous-versions/windows/it-pro/windows-server-2003/cc783530(v=ws.10)) and [ReplaceFileW](https://learn.microsoft.com/windows/win32/api/winbase/nf-winbase-replacefilew)). Consequently, `lpBackupFileName` retains the replaced target file's original DACL immediately after `ReplaceFileW` returns.
     - **Private Same-Volume State Directory (Directory-Level Boundary):** Where `targetPath` is inside LaunchFlow's state root (e.g., `%LOCALAPPDATA%\LaunchFlow`) or a DACL-protected same-volume transaction directory (`<projectRoot>\.launchflow\tx\` protected by a User + `S-1-5-18` protected DACL), newly created `.lf_tx_<txId>.journal` files receive the User + SYSTEM protected DACL at creation. While `lpBackupFileName` resides inside this protected parent directory, the directory DACL blocks other local user accounts from **listing (`FILE_LIST_DIRECTORY`)** or **creating/deleting files (`FILE_ADD_FILE` / `FILE_DELETE_CHILD`)** in the directory; however, because standard Windows accounts hold `SeChangeNotifyPrivilege` (Bypass Traverse Checking), any permissive ACE inherited from the original target file on `lpBackupFileName` could still allow direct-path access if the exact backup filename were known.
     - **Explicit Post-`ReplaceFileW` Backup DACL Inspection & Enforcement:** Immediately after `ReplaceFileW` creates `lpBackupFileName` (both on success and on Error `1177` when backup exists), LaunchFlow opens `lpBackupFileName` with `READ_CONTROL | WRITE_DAC | FILE_FLAG_OPEN_REPARSE_POINT`, inspects its DACL via `GetSecurityInfo`, and explicitly applies the User + `S-1-5-18` protected DACL via `SetSecurityInfo(hBackup, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, ...)` followed by readback verification.
     - **Fail-Closed & Crash-Recovery Behavior for Backup DACL:**
       - If `GetSecurityInfo` or `SetSecurityInfo` fails on `lpBackupFileName`, fail closed (`BACKUP_DACL_ENFORCEMENT_FAILED`), preserve all files, and halt in **`RECOVERY_REQUIRED`** (never proceed to `BACKUP_CLEANUP_INTENT` or `COMMITTED`).
       - If the process crashes *after* `ReplaceFileW` creates `lpBackupFileName` but *before* backup DACL verification completes, crash recovery checks `lpBackupFileName`'s DACL via `GetSecurityInfo` / `SetSecurityInfo` before performing any rollback or cleanup, halting in `RECOVERY_REQUIRED` if verification fails.
     - **What a User + SYSTEM DACL Guarantees vs. Cannot Guarantee:**
       - *Other local user accounts (`UserB`, `BUILTIN\Users`, `Everyone`, `Authenticated Users`):* **Blocked** from listing/creating/deleting in the protected directory, and blocked from reading/writing `.lf_tx_<txId>.journal` and (once secured) `lpBackupFileName`.
       - *SYSTEM-level processes (`NT AUTHORITY\SYSTEM`, `S-1-5-18`):* **Explicitly permitted** (required for OS volume servicing, VSS, and system backup).
       - *Same-user processes (processes running under the same Windows user SID):* **NOT blocked**—any non-isolated process running as the same user shares the user SID and can access or race files in the directory.
       - *Elevated Administrators:* **NOT blocked**—privileged processes with `SeTakeOwnershipPrivilege`, `SeBackupPrivilege`, or `SeRestorePrivilege` can override DACLs.
     - **Project-Directory Fallback Limitation:** When project-directory storage in `targetDir` remains necessary (e.g. `apply-engine.ts` when a private same-volume tx directory is unavailable), LaunchFlow checks `!fs.existsSync(backupPath)`, applies a User + SYSTEM DACL to the newly created journal file and post-`ReplaceFileW` backup file where permitted, and explicitly documents that same-user, co-owner, or privileged external processes with write access to `targetDir` can still race the narrow TOCTOU window between `existsSync(backupPath)` and `ReplaceFileW`.
- **Handle-Based Volume Identity Verification & Handle-to-Path TOCTOU Limitation:**
  - Comparing `GetVolumePathNameW` or `GetVolumeNameForVolumeMountPointW` mount-point strings is decoupled from handle-derived identity and can be misled by junctions or path changes between check and use.
  - **Acceptance Criteria:** Open handles to `targetDir`, `stagedDir`, and `backupDir` with `FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT` (rejecting any reparse point). Call **`GetFinalPathNameByHandleW(hDir, ..., VOLUME_NAME_GUID)`** directly on each open handle to extract the kernel-resolved `\\?\Volume{GUID}\` prefix, and also verify `dwVolumeSerialNumber` via `GetFileInformationByHandle(hDir)`.
  - **Handle-to-Path TOCTOU Limitation:** `ReplaceFileW` accepts string paths (`LPCWSTR`), **not** open `HANDLE`s. Consequently, handle-based volume verification does **not** pin the subsequent path-based `ReplaceFileW` call—an attacker with write access to an ancestor directory (or a same-user/elevated process) could theoretically redirect a directory component between handle verification and `ReplaceFileW` path resolution.
  - **Mitigation & Fail-Closed Rule:** Keep the verified directory handles open across the `ReplaceFileW` call, perform ancestor reparse/effective-access validation (Section 10), and re-verify target SHA-256 and handle identity post-call. If `GetFinalPathNameByHandleW(..., VOLUME_NAME_GUID)` fails, returns a non-`\\?\Volume{...}\` path (e.g., `\\?\UNC\...` network share), or if the volume GUID or `dwVolumeSerialNumber` differs across `targetDir`, `stagedDir`, and `backupDir`, abort fail-closed (`VOLUME_IDENTITY_UNVERIFIED`). If post-call identity/hash verification fails, halt in `RECOVERY_REQUIRED`.

### 5.2 Atomicity Terminology & Exact Durability Boundaries
LaunchFlow strictly separates six distinct guarantees and never claims durability stronger than official API documentation supports:
1. **No-Clobber Behavior:** `MoveFileExW(..., 0)` / `renameat2(..., RENAME_NOREPLACE)` / `renamex_np(..., RENAME_EXCL)` prevents overwriting an existing target.
2. **Same-Volume Namespace Replacement:** `ReplaceFileW` / POSIX `rename()` swaps directory entries on the same volume (subject to failure states in Section 7).
3. **Journal-Based Crash Recovery:** Two-Phase Write-Ahead Intent Journal enables deterministic post-crash hash reconciliation.
4. **File-Content Flushing:** `fs.fsyncSync(fd)` (`FlushFileBuffers`) flushes OS file buffers to the storage driver before replacement.
5. **Directory Metadata Durability (LIMITATION):** Calling `FlushFileBuffers` on a file handle on Windows NTFS does **not** guarantee parent directory index (`$I30`) persistence.
6. **Physical Power-Loss Durability (LIMITATION):** Consumer SSDs/HDDs with volatile write caching may lose flushed buffers on sudden power cut unless protected by hardware Power Loss Protection (PLP) or a UPS. LaunchFlow **does not** claim physical power-loss durability.

---

## 6. Transaction Journal State Machine & Torn-Record Handling

```mermaid
stateDiagram-v2
    [*] --> INIT: Reserve txId via CREATE_NEW journal
    INIT --> INTENT_COMMITTED: Append seq=1 + recordSha256 + fsyncSync
    INTENT_COMMITTED --> REPLACE_DISPATCHED: Call ReplaceFileW(..., 0)
    REPLACE_DISPATCHED --> SWAP_COMPLETED: ReplaceFileW TRUE -> seq=2 + fsyncSync
    REPLACE_DISPATCHED --> ROLLBACK_REQUIRED: Error 1177 (with backup)
    REPLACE_DISPATCHED --> ABORTED_SAFE: Error 1175 or 1176 (with backup)
    REPLACE_DISPATCHED --> RECOVERY_REQUIRED: 1176/1177 (NULL backup) or unexpected state
    ROLLBACK_REQUIRED --> ROLLED_BACK: Backup SHA-256 verified & MoveFileExW(backup, target, 0) succeeds
    ROLLBACK_REQUIRED --> RECOVERY_REQUIRED: Hash mismatch or MoveFileExW collision/failure
    SWAP_COMPLETED --> BACKUP_CLEANUP_INTENT: Verify target==stagedSha256 AND backup==targetPreSha256 -> seq=3 + fsyncSync
    SWAP_COMPLETED --> RECOVERY_REQUIRED: Target ok but backup missing/hash mismatch (preserve evidence)
    BACKUP_CLEANUP_INTENT --> COMMITTED: Unlink backup -> seq=4 + fsyncSync -> unlink journal
    ABORTED_SAFE --> [*]: Retain staged for diagnostics; unlink journal
    ROLLED_BACK --> [*]: Retain staged; unlink journal
    COMMITTED --> [*]
```

### Torn-Record Handling, Sequence Ordering & Crash Recovery
- **Framing & Integrity (`recordSha256` Only):** Every journal transition appends a newline-delimited JSON record `{ seq, txId, state, targetPath, stagedPath, backupPath, targetPreSha256, stagedSha256, timestamp, recordSha256 }` (canonical SHA-256 of all fields excluding `recordSha256`) and flushes via `fs.fsyncSync`.
- **Sequence Ordering & Duplicate Detection:** `seq` must increment monotonically (`1, 2, 3, 4...`). Duplicate `seq` numbers, backward jumps, or checksum mismatches in non-trailing records fail closed into **`RECOVERY_REQUIRED`**.
- **Torn-Tail & Stale-Record Handling:** Only an incomplete or `recordSha256`-invalid *trailing* line at EOF is discarded as a torn tail write; recovery evaluates the last valid committed record. Stale journals whose owning PID/host is verified dead (`FILETIME` check) enter recovery; journals owned by an active process fail closed (`TRANSACTION_IN_PROGRESS`).
- **Durable Cleanup Intent (`BACKUP_CLEANUP_INTENT`, `seq=3`):** After `SWAP_COMPLETED` (`seq=2`), LaunchFlow verifies **both** `SHA256(targetPath) === stagedSha256` **and** `SHA256(backupPath) === targetPreSha256`. Only when both match does it persist `BACKUP_CLEANUP_INTENT` (`seq=3`, `fsyncSync`) *before* unlinking `backupPath`, followed by `COMMITTED` (`seq=4`, `fsyncSync`) and journal unlink:
  - **Crash between `unlink(backupPath)` and `COMMITTED` (`seq=4`):** Recovery sees `BACKUP_CLEANUP_INTENT` (`seq=3`), verifies `SHA256(targetPath) === stagedSha256`, confirms `backupPath` is absent as intended, records `COMMITTED` (`seq=4`), and cleans up the journal.
  - **Missing backup before `BACKUP_CLEANUP_INTENT` (last state is `SWAP_COMPLETED` `seq=2`):** A missing backup is **NEVER** treated as successful cleanup; even if `targetPath` matches `stagedSha256`, the system halts in **`RECOVERY_REQUIRED`**.
- **Non-Idempotent Guard:** Recovery **NEVER** blindly re-invokes `ReplaceFileW`. It inspects actual disk hashes and restores via **`MoveFileExW(backupPath, targetPath, 0)`** (NO `MOVEFILE_REPLACE_EXISTING`), halting in `RECOVERY_REQUIRED` if `ERROR_ALREADY_EXISTS` occurs.

### `BACKUP_CLEANUP_INTENT` Recovery Matrix (`SWAP_COMPLETED → BACKUP_CLEANUP_INTENT → COMMITTED`)

| Crash / Disk Condition | Last Valid Journal State | Target Hash vs `stagedSha256` | Backup State & Hash vs `targetPreSha256` | Required Recovery Action |
| :--- | :--- | :--- | :--- | :--- |
| **Backup exists & hash matches** | `SWAP_COMPLETED` (`seq=2`) or `BACKUP_CLEANUP_INTENT` (`seq=3`) | Match | Exists & matches | If `seq=2`, append `BACKUP_CLEANUP_INTENT` (`seq=3`, `fsyncSync`); unlink backup; append `COMMITTED` (`seq=4`, `fsyncSync`); unlink journal. |
| **Backup exists & hash mismatches** | `SWAP_COMPLETED` (`seq=2`) or `BACKUP_CLEANUP_INTENT` (`seq=3`) | Match | Exists & **mismatches** | **Preserve backup & journal** as forensic evidence. Never unlink or mark `COMMITTED`. Halt in **`RECOVERY_REQUIRED`**. |
| **Backup absent after `BACKUP_CLEANUP_INTENT`** | `BACKUP_CLEANUP_INTENT` (`seq=3`) | Match | **Absent** | Cleanup was durably authorized and target is verified; append `COMMITTED` (`seq=4`, `fsyncSync`) and unlink journal. |
| **Backup absent before `BACKUP_CLEANUP_INTENT`** | `SWAP_COMPLETED` (`seq=2`) | Match | **Absent** | **NEVER** treat as successful cleanup. Preserve journal and halt in **`RECOVERY_REQUIRED`** for operator audit. |
| **Target hash mismatches** | `SWAP_COMPLETED` (`seq=2`) or `BACKUP_CLEANUP_INTENT` (`seq=3`) | **Mismatch** (or missing) | Any | **NEVER** mark `COMMITTED`. Preserve target, backup, staged, and journal; halt in **`RECOVERY_REQUIRED`**. |
| **Journal incomplete or corrupted** | Non-trailing `recordSha256` invalid, duplicate/backward `seq`, or unreadable | Any | Any | Discard only a torn *trailing* EOF line; for any non-trailing corruption or sequence violation, preserve all files and halt in **`RECOVERY_REQUIRED`**. |

---

## 7. `ReplaceFileW` Error Handling & File-State Matrix (`OFFICIAL_API_VERIFIED`)

Reference: [Microsoft Learn — ReplaceFileW](https://learn.microsoft.com/windows/win32/api/winbase/nf-winbase-replacefilew)

| Error Code | Backup Param | Documented Microsoft Behavior | Target Path State | Staged Path State | Backup Path State | Safe Recovery Action |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`1175`** `ERROR_UNABLE_TO_REMOVE_REPLACED` | Non-Null or Null | Documented: *"The replaced file could not be dropped and was not replaced."* | **Intact** (original) | **Intact** (staging) | **Absent** | Verify target SHA-256 == `targetPreSha256`; safe abort (`REPLACE_TARGET_LOCKED`). |
| **`1176`** `ERROR_UNABLE_TO_MOVE_REPLACEMENT` | Non-Null (`lpBackupFileName != NULL`) | Documented: *"If lpBackupFileName was specified, the replaced and replacement files retain their original filenames."* | **Intact** (original) | **Intact** (staging) | **Absent** | Verify target & staged hashes; safe abort (`REPLACE_STAGED_MOVE_FAILED`). |
| **`1176`** `ERROR_UNABLE_TO_MOVE_REPLACEMENT` | Null (`lpBackupFileName == NULL`) | **Documented:** The original replaced file is **deleted/gone**, and the replacement file retains its original temporary/replacement name. | **DELETED** (absent) | **Intact** (staging) | **Absent** | **Forbidden by LaunchFlow policy.** If ever observed, inspect disk and halt in `RECOVERY_REQUIRED`. |
| **`1177`** `ERROR_UNABLE_TO_MOVE_REPLACEMENT_2` | Non-Null (`lpBackupFileName != NULL`) | Documented: Replaced file has been renamed to `lpBackupFileName`; replacement file remains under its original name and may have combined attributes/streams. | **MISSING** | **Exists** (streams/attrs may have merged) | **EXISTS** (original target) | Verify backup SHA-256 == `targetPreSha256`; restore via `MoveFileExW(backup, target, 0)`. On mismatch/collision → `RECOVERY_REQUIRED`. |
| **`1177`** `ERROR_UNABLE_TO_MOVE_REPLACEMENT_2` | Null (`lpBackupFileName == NULL`) | **Documented:** Replacement file remains under its original name (with inherited streams/attributes); **the replaced file still exists under a different, unspecified filename**. | **MISSING** (at target path) | **Exists** (streams/attrs may have merged) | **NO KNOWN BACKUP PATH** (different, unspecified filename) | **Forbidden by LaunchFlow policy.** Never assume a backup path exists; because the replaced file's location cannot be safely identified, halt in **`RECOVERY_REQUIRED`**. |

---

## 8. Provider Identity, Capability & Reconciliation Architecture (Part B)

1. **Canonical Identity (`@launchflow/core`):**
   - `ProviderDescriptor` (`{ id, displayName, domains }`) owned by `@launchflow/core`.
   - Associates `VercelSetupAdapter` (`domains: ["setup"]`) and `VercelDeploymentProvider` (`domains: ["web-deployment"]`) via shared `id: "vercel"`, without merging interfaces or rewriting any of the 8 existing `SetupProviderAdapter` packages.
2. **Capability Modeling (Approach C — Operational Contracts, Not Stubs):**
   - Preserve existing `WebDeploymentProvider` and `SetupProviderAdapter` method signatures for backward compatibility.
   - Define explicit optional capability contracts (`RollbackCapableProvider`, `ReconcilableDeploymentProvider`) with concrete operational invariants:
     - **Rollback contract:** Must pre-validate target deployment readiness, perform provider-specific rollback (`RollbackRequest` → `RollbackResult`), execute post-rollback health verification (`verify()`), and persist `DeploymentRecord` + audit event.
     - **Reconciliation contract:** Must perform bounded read-only intent lookup (`reconcileIntent`) returning `matched | ambiguous | not_found` and **never** auto-retry non-idempotent dispatches.
   - Do **not** treat `typeof provider.rollback === "function"` or throwing stub methods as proof of capability:
     - `WebProviderRegistry.resolveWithCapability(id, cap)` checks `provider.capabilities[cap]` **before** returning the provider, throwing `ProviderError("PROVIDER_CAPABILITY_UNSUPPORTED")` fail-closed when `false` so unsupported methods are never invoked.
     - Providers declaring `supportsRollback: true` or `supportsCancellation: true` must implement the corresponding operational contract (verified by M3 provider contract tests, never throwing `NOT_IMPLEMENTED` at runtime).
3. **Duplicate Registration:** `WebProviderRegistry.register(provider, { replace?: boolean })` throws `ProviderError("PROVIDER_ALREADY_REGISTERED")` on duplicate `provider.provider` unless `{ replace: true }` is explicitly passed for test overrides.
4. **CLI Decoupling & Reconciliation:**
   - `VercelDeploymentProvider` implements `ReconcilableDeploymentProvider` by delegating to existing `reconcileVercelDeploymentIntent`, `executeReconcileAttach`, and `executeReconcileAbort` (preserving 100% of Vercel's 5-point verification).
   - `apps/cli/src/commands/lifecycle-commands.ts` and `rollback.ts` read `config.web?.provider`, check `isReconcilableDeploymentProvider(provider)` / `resolveWithCapability(..., "supportsRollback")`, and fail closed with `PROVIDER_CAPABILITY_UNSUPPORTED` if unsupported.
5. **Workflow Backward Compatibility:**
   - Add `readonly providerId?: string | undefined` to `WorkflowStepDefinitionInput` / `WorkflowStepDefinition`.
   - `canonicalizeForHash()` drops `undefined` (`plan-hasher.ts#L31-L33`), so legacy plans and approval tokens retain **identical `planHash` values**.
   - `ProviderStepExecutor` resolves `step.providerId ?? legacyPrefixParse(step.stepId)` and fails closed if both exist and conflict.

---

## 9. Dependency Boundaries & Package Ownership

```
@launchflow/core (leaf: ProviderDescriptor, WorkflowStepDefinition.providerId)
  └── @launchflow/snapshot-manager (M1.3 atomicReplaceTarget, ReplaceFileW, journal)
        └── @launchflow/providers (WebDeploymentProvider, WebProviderRegistry, DACL master.key, shared SSRF/store)
              └── @launchflow/executor (ProviderStepExecutor, process-runner companion resolution)
                    └── @launchflow/workflow-engine (locks/liveness FILETIME, checkpoint-store, plan-engine)
```
- **No Circular Dependencies:** Placing `atomicReplaceTarget` in `@launchflow/snapshot-manager` (or a dedicated internal module imported by `snapshot-manager` and `workflow-engine`) allows `providers/security/deployment-store.ts`, `snapshot-manager/apply-engine.ts`, and `workflow-engine/checkpoint-store.ts` to share one implementation cleanly.
- **Setup Adapter Catalog:** Kept in `apps/cli/src/commands/apply.ts` (`createDefaultCliAdapters`), avoiding circular dependencies in `@launchflow/setup-engine`.

---

## 10. Security Considerations (`NtOpenFile`, DACL, PID Reuse & Process Limits)

1. **`NtOpenFile` Compatibility & Windows Versions (`OFFICIAL_API_VERIFIED`):**
   - `ntdll.dll!NtOpenFile` with `OBJECT_ATTRIBUTES.RootDirectory` is supported across Windows Vista / 7 / 10 / 11 / Server 2016+, but is documented in the WDK (`ntifs.h`) as a native NT API and may be blocked in restricted/AppContainer environments.
   - **Fallback:** If `NtOpenFile` is unavailable or blocked, fall back to Win32 `CreateFileW(..., FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)` + `GetFinalPathNameByHandleW` + `FileIdInfo` + `AccessCheck`, explicitly documenting that only `NtOpenFile` provides kernel-enforced relative handle binding.
2. **DACL Validation & Unknown ACEs:**
   - Memory-safe parser validates `AclSize`, `AceSize`, `IsValidSid`, `GetLengthSid` bounds, `SE_DACL_PROTECTED`, owner SID, zero `INHERITED_ACE` flags, and rejects **any** deny ACE, callback ACE, or unknown trustee SID fail-closed. Frees all descriptors via `LocalFree` on every return path.
   - Existing `master.key` is **preserved** on verification failure (`SECURITY_DESCRIPTOR_VERIFICATION_FAILED`).
3. **PID Reuse & Process-Tree Limitations:**
   - **Spawn-to-`OpenProcess` Race:** Because Node.js `ChildProcess` exposes `pid` (not `HANDLE`), a narrow race window exists between `spawn()` and `OpenProcess(pid)`. LaunchFlow mitigates subsequent reuse by acquiring `GetProcessTimes` raw 64-bit `FILETIME` immediately and holding the verified `HANDLE` across `TerminateProcess` → `WaitForSingleObject` → `CloseHandle`. `ERROR_ACCESS_DENIED` fails closed (`IDENTITY_UNVERIFIABLE`).
   - **Process-Tree Limitation:** Async `taskkill` (2000ms) + direct child `exit` (3000ms) + `TerminateProcess` escalation (2000ms) + stdio `close` (1000ms) confirms only direct child termination (`DIRECT_CHILD_TERMINATED_TREE_UNVERIFIED`). Detached descendants can escape until **M4** Win32 Job Objects / Linux `setpgid`.

---

## 11. Roadmap Alignment & Test Strategy (`DESIGN_ONLY` — Not Executed)

| Milestone | Scope | Status |
| :--- | :--- | :--- |
| **M1** | Windows reliability (`ReplaceFileW`, `atomicReplaceTarget`, DACL, `FILETIME` liveness, package-manager companions, bounded async cancel) | M1.1 Complete; M1.2 Consolidated; **M1.3 NOT AUTHORIZED** |
| **M2** | Android release automation (isolated `buildAndroidWorkflowSteps`, `@launchflow/release-engine`, Gate 3 controlled) | **NOT AUTHORIZED** |
| **M3** | Netlify / Railway / Render runtime deployment (`ProviderDescriptor`, `ReconcilableDeploymentProvider`, CLI decoupling, runtime adapters) | **NOT AUTHORIZED** |
| **M4–M6** | Parallel DAG + Job Objects (M4), Cross-platform verification (M5), Headless API / Dashboard (M6) | **NOT AUTHORIZED** |

- **Test Strategy:** 35 M1 reliability tests (unit mocks vs. real OS NTFS/POSIX integration tests; explicitly excluding hardware power-pull durability) plus M3 provider contract/reconciliation tests. **No tests were executed in this `DESIGN_ONLY` phase.**

---

## 12. Unresolved Questions & Items Explicitly Marked `UNRESOLVED`

1. **`UNRESOLVED` — Native Helper Distribution Mechanism:** Koffi FFI vs. standalone `launchflow-winhelper.exe` compatibility under enterprise AppLocker/WDAC policies requires empirical M1.3 testing.
2. **`UNRESOLVED` — `NtOpenFile` Availability Under Hardened Windows Policies:** Whether target enterprise hosts permit dynamic `ntdll.dll!NtOpenFile` invocation via FFI requires M1.3 verification.
3. **`UNRESOLVED` — Netlify / Railway / Render Reconciliation Metadata:** Whether those providers' REST/GraphQL APIs support custom metadata tags comparable to Vercel's `meta.launchflowIntentId` must be verified against live API specs prior to M3.

---

## 13. Acceptance Criteria & M1.3 Implementation Readiness Assessment

- All Part A (1–10) and Part B (1–8) technical corrections resolved and reconciled: **YES**
- Undocumented `ReplaceFileW` / hardware power-loss guarantees excluded: **YES**
- Existing `SetupProviderAdapter`, `WebDeploymentProvider`, and Vercel behavior preserved: **YES**
- M0 roadmap (`M1`–`M6`) preserved without conflict: **YES**
- Gate 3 strictly locked; zero source, dependency, test, or Git mutations: **YES**
- **M1.3 Readiness:** Design prerequisites are complete; M1.3 awaits explicit owner authorization to begin implementation and resolve the empirical `UNRESOLVED` items above.

---

### **FINAL STATUS:** `READY WITH DOCUMENTED LIMITATIONS`

*(M1.3 implementation is **NOT AUTHORIZED**. Gate 3 remains **STRICTLY LOCKED**.)*

