# LaunchFlow M1.2 — Final Technical Closure Review

**Document Status:** Final Technical Closure Review (`DESIGN-ONLY`)  
**Workspace:** `c:\Users\ankit\Downloads\project\launchflow`  
**Reviewed Documents:**  
- [`M1_2_FINAL_TECHNICAL_DESIGN.md`](file:///c:/Users/ankit/Downloads/project/launchflow/docs/architecture/M1_2_FINAL_TECHNICAL_DESIGN.md)  
- [`M1_2_FINAL_SIGNOFF_CORRECTIONS.md`](file:///c:/Users/ankit/Downloads/project/launchflow/docs/architecture/M1_2_FINAL_SIGNOFF_CORRECTIONS.md)  
**Date:** 2026-11-17  
**Governance:** M1.3 NOT AUTHORIZED | Gate 3 STRICTLY LOCKED | Zero Source/Git/Dependency/Test/Build/External Mutations  

---

## 1. P0 — Windows DACL Threat Model

- **Issue:** Ambiguity around what a User + `S-1-5-18` (SYSTEM) protected DACL protects against on Windows, and whether both journal and backup files are covered.
- **Previous Design:** Stated that placing journals and backups in a User + SYSTEM DACL-protected directory prevented untrusted local processes from racing the TOCTOU window, without explicitly distinguishing same-user processes or elevated Administrators.
- **Correction:** Distinguished **directory-level** access protection from **backup-file-level** DACL protection in Section 5.1:
  - Clarified that Windows same-volume renames and `ReplaceFileW` **preserve the original target file's security descriptor** rather than automatically inheriting the destination directory's DACL.
  - Defined explicit post-`ReplaceFileW` inspection (`GetSecurityInfo`) and enforcement (`SetSecurityInfo` with `DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION`) on `lpBackupFileName`, with fail-closed `RECOVERY_REQUIRED` (`BACKUP_DACL_ENFORCEMENT_FAILED`) if either call fails or if a crash occurs prior to backup DACL verification.
  - Explained why the protected parent directory still blocks other local users from directory listing (`FILE_LIST_DIRECTORY`) and file creation/deletion (`FILE_ADD_FILE` / `FILE_DELETE_CHILD`), while noting that `SeChangeNotifyPrivilege` (Bypass Traverse Checking) makes explicit post-`ReplaceFileW` backup DACL enforcement necessary.
  - Explicitly distinguished all four Windows security principal classes:
    1. **Other local user accounts** (`UserB`, `BUILTIN\Users`, `Everyone`, `Authenticated Users`): **Blocked** at the directory boundary (and on journal/secured backup files).
    2. **Same-user processes** (processes running under the same Windows user SID): **Not blocked**—they share the user SID and can access/race files in the directory.
    3. **Elevated Administrators** (`SeTakeOwnershipPrivilege`, `SeBackupPrivilege`, `SeRestorePrivilege`): **Not blocked** when elevated.
    4. **SYSTEM-level processes** (`NT AUTHORITY\SYSTEM`, `S-1-5-18`): **Explicitly permitted** for OS servicing/VSS/backup.
  Preserved the `targetDir` project-directory fallback limitation.
- **Technical Rationale:** Windows DACLs isolate *across* security principals (different local users), not *within* the same non-sandboxed user token or against elevated system privileges; furthermore, same-volume renames preserve source file ACLs rather than inheriting destination directory ACLs.
- **Remaining Limitations:** Same-user processes and elevated Administrators can still access the directory; a brief window exists between `ReplaceFileW` returning and `SetSecurityInfo` securing `lpBackupFileName` (mitigated by CSPRNG filename entropy + directory listing denial); in `targetDir` fallbacks, co-owner processes can race `existsSync(backupPath)` → `ReplaceFileW`.
- **Evidence / Reference:** [Microsoft Learn — ReplaceFileW](https://learn.microsoft.com/windows/win32/api/winbase/nf-winbase-replacefilew), [How Permissions Work (Move/Rename Preserves Permissions)](https://learn.microsoft.com/en-us/previous-versions/windows/it-pro/windows-server-2003/cc783530(v=ws.10)), [SetSecurityInfo](https://learn.microsoft.com/en-us/windows/win32/api/aclapi/nf-aclapi-setsecurityinfo), [GetSecurityInfo](https://learn.microsoft.com/en-us/windows/win32/api/aclapi/nf-aclapi-getsecurityinfo), [Bypass Traverse Checking](https://learn.microsoft.com/en-us/windows/security/threat-protection/security-policy-settings/bypass-traverse-checking).

---

## 2. P1 — `BACKUP_CLEANUP_INTENT` Recovery Matrix

- **Issue:** Needed an explicit, exhaustive recovery matrix covering every crash and hash-mismatch combination across `SWAP_COMPLETED → BACKUP_CLEANUP_INTENT → COMMITTED`.
- **Previous Design:** Described the happy-path `BACKUP_CLEANUP_INTENT` (`seq=3`) and missing-backup-before-intent case in prose without a complete 6-case matrix.
- **Correction:** Added the 6-case **`BACKUP_CLEANUP_INTENT` Recovery Matrix** to Section 6 covering: (1) backup exists & hash matches, (2) backup exists & hash mismatches (preserved as forensic evidence → `RECOVERY_REQUIRED`), (3) backup absent after `BACKUP_CLEANUP_INTENT` with verified target (`COMMITTED`), (4) backup absent before `BACKUP_CLEANUP_INTENT` (`RECOVERY_REQUIRED`), (5) target hash mismatches (`RECOVERY_REQUIRED`), and (6) incomplete/corrupted journal (only torn trailing EOF line discarded; non-trailing corruption/sequence errors → `RECOVERY_REQUIRED`).
- **Technical Rationale:** Prevents silent deletion of forensic backup artifacts or false-positive `COMMITTED` transitions when filesystem state diverges from durable journal intent.
- **Remaining Limitations:** Relies on `fs.fsyncSync` (`FlushFileBuffers`); does not guarantee NTFS directory index (`$I30`) persistence or physical power-loss durability without PLP/UPS.
- **Evidence / Reference:** [`M1_2_FINAL_TECHNICAL_DESIGN.md`](file:///c:/Users/ankit/Downloads/project/launchflow/docs/architecture/M1_2_FINAL_TECHNICAL_DESIGN.md) Section 6.

---

## 3. P1 — Handle-to-Path TOCTOU

- **Issue:** Needed explicit clarification that handle-based volume identity verification (`GetFinalPathNameByHandleW` + `GetFileInformationByHandle`) does **not** pin subsequent path-based `ReplaceFileW` calls.
- **Previous Design:** Specified opening directory handles to verify volume GUID and serial number without explicitly noting the handle-to-path TOCTOU gap at `ReplaceFileW` invocation.
- **Correction:** Explicitly documented in Section 5.1 that `ReplaceFileW` accepts string paths (`LPCWSTR`), not open `HANDLE`s; therefore, handle-based verification does not prevent directory redirection or path replacement between handle verification and `ReplaceFileW` path resolution. Specified mitigation (holding verified handles open, ancestor reparse/`AccessCheck` validation, and post-call target SHA-256 + handle identity re-verification) and fail-closed `RECOVERY_REQUIRED` behavior.
- **Technical Rationale:** Win32 provides no handle-based `ReplaceFileByHandle` equivalent; acknowledging the handle-to-path boundary prevents overstating TOCTOU immunity.
- **Remaining Limitations:** A same-user or elevated process with write access to an ancestor directory could theoretically redirect a path component between verification and `ReplaceFileW`.
- **Evidence / Reference:** [Microsoft Learn — ReplaceFileW](https://learn.microsoft.com/windows/win32/api/winbase/nf-winbase-replacefilew), [GetFinalPathNameByHandleW](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-getfinalpathnamebyhandlew).

---

## 4. Cross-Document Consistency Verification

Verified across [`M1_2_FINAL_TECHNICAL_DESIGN.md`](file:///c:/Users/ankit/Downloads/project/launchflow/docs/architecture/M1_2_FINAL_TECHNICAL_DESIGN.md) and [`M1_2_FINAL_SIGNOFF_CORRECTIONS.md`](file:///c:/Users/ankit/Downloads/project/launchflow/docs/architecture/M1_2_FINAL_SIGNOFF_CORRECTIONS.md):
- `ReplaceFileW` `1175`, `1176`, and `1177` (both with and without `lpBackupFileName`): **Consistent** with Microsoft Learn documentation.
- Mandatory non-NULL backup policy & `MoveFileExW(..., 0)` non-clobbering rollback: **Consistent**.
- Same-volume requirements (`GetFinalPathNameByHandleW(..., VOLUME_NAME_GUID)` + `dwVolumeSerialNumber`): **Consistent**.
- Journal sequence (`1: INTENT_COMMITTED`, `2: SWAP_COMPLETED`, `3: BACKUP_CLEANUP_INTENT`, `4: COMMITTED`): **Consistent**.
- DACL & `master.key` preservation on failure: **Consistent**.
- Six-layer atomicity & durability terminology: **Consistent**.
- Provider architecture boundaries (`SetupProviderAdapter`, `WebDeploymentProvider`, `ProviderDescriptor`, Approach C) & M0 roadmap alignment (`M1`–`M6`): **Consistent**; zero approved M0 decisions altered.

---

## Final Status

**`READY FOR OWNER SIGN-OFF`**

*(Executed in strict `DESIGN-ONLY` mode. Zero source, dependency, test, build, Git, or external mutations occurred. **M1.3 implementation remains NOT AUTHORIZED**. **Gate 3 remains STRICTLY LOCKED**.)*

