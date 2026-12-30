# LaunchFlow M1.2 — Final Owner Review Corrections

**Document Status:** Correction Report (`DESIGN-ONLY`)  
**Workspace:** `c:\Users\ankit\Downloads\project\launchflow`  
**Target Document Updated:** [`M1_2_FINAL_TECHNICAL_DESIGN.md`](file:///c:/Users/ankit/Downloads/project/launchflow/docs/architecture/M1_2_FINAL_TECHNICAL_DESIGN.md)  
**Date:** 2026-11-17  
**Governance:** M1.3 NOT AUTHORIZED | Gate 3 STRICTLY LOCKED | Zero Source/Git/Dependency Changes  

---

## 1. P0 — `ReplaceFileW` Error Matrix (`1176` & `1177` with `lpBackupFileName == NULL`)

- **Issue:** The prior consolidated design labeled `1176` with `lpBackupFileName == NULL` as "Documentation silent / Undocumented" and labeled `1177` with `lpBackupFileName == NULL` as "Documentation silent".
- **Previous Design:** Treated both `1176` (`NULL`) and `1177` (`NULL`) as undocumented filesystem states.
- **Corrected Design:**
  - **`1176` (`ERROR_UNABLE_TO_MOVE_REPLACEMENT`) with `lpBackupFileName == NULL`:** Explicitly documented by Microsoft: the original replaced file is **deleted/gone**, and the replacement file retains its original temporary/replacement name.
  - **`1177` (`ERROR_UNABLE_TO_MOVE_REPLACEMENT_2`) with `lpBackupFileName == NULL`:** Documented by Microsoft as occurring when `lpBackupFileName` is specified (failure at that stage without backup yields `1176`); thus `1177` with `NULL` backup is not a documented outcome and triggers immediate `RECOVERY_REQUIRED` if ever observed.
- **Official Evidence:** [Microsoft Learn — ReplaceFileW](https://learn.microsoft.com/windows/win32/api/winbase/nf-winbase-replacefilew)
- **Remaining Limitations:** LaunchFlow prohibits calling `ReplaceFileW` with `lpBackupFileName == NULL`; if an unexpected external/driver state occurs, automated recovery halts in `RECOVERY_REQUIRED`.

---

## 2. P0 — Backup Filename Collision & TOCTOU Window

- **Issue:** Relying on `CREATE_NEW` for `.lf_tx_<txId>.journal` plus `!fs.existsSync(backupPath)` still leaves a TOCTOU window between `existsSync` and `ReplaceFileW`.
- **Previous Design:** Claimed `CREATE_NEW` on the journal + `existsSync(backupPath)` prevented collisions without explicitly isolating the external-process TOCTOU window.
- **Corrected Design:** Explicitly distinguishes **transaction-ID reservation** (`CREATE_NEW` on `.lf_tx_<txId>.journal` among cooperative LaunchFlow workers) from **backup-path reservation** (no Win32 primitive reserves a non-existent `lpBackupFileName` for `ReplaceFileW`, and pre-creating a 0-byte placeholder is unsafe because `ReplaceFileW` renames `lpReplacedFileName` into `lpBackupFileName`). Mitigates collisions via DACL-protected state directories (User + SYSTEM only) and 128-bit CSPRNG UUIDv4 entropy in `txId`.
- **Official Evidence:** [Microsoft Learn — ReplaceFileW](https://learn.microsoft.com/windows/win32/api/winbase/nf-winbase-replacefilew) (`lpBackupFileName` parameter semantics).
- **Remaining Limitations:** In unprotected project directories (`apply-engine.ts`), a co-owner/privileged external process could theoretically create a file at `backupPath` in the narrow TOCTOU window between `existsSync` and `ReplaceFileW`.

---

## 3. P1 — Journal Integrity & Recovery

- **Issue:** Inconsistent mention of `CRC32` in the Mermaid diagram vs. `recordSha256` in prose; missing duplicate-sequence rules, backup-hash verification before cleanup, and handling of valid target + corrupt backup.
- **Previous Design:** Diagram referenced `CRC32`; `SWAP_COMPLETED` proceeded directly to `COMMITTED` by unlinking backup without verifying backup hash first.
- **Corrected Design:** Standardized exclusively on `recordSha256`; added strict monotonic `seq` validation (`1, 2, 3...`) with duplicate/backward-jump rejection; restricted torn-tail discard strictly to the trailing EOF line; required verifying **both** `SHA256(targetPath) === stagedSha256` and `SHA256(backupPath) === targetPreSha256` before unlinking `backupPath` (preserving backup as forensic evidence and halting in `RECOVERY_REQUIRED` if backup hash mismatches); documented NTFS parent-directory (`$I30`) flush limitations.
- **Official Evidence:** [Microsoft Learn — FlushFileBuffers](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-flushfilebuffers) (file handle flushing does not flush directory index metadata).
- **Remaining Limitations:** Physical power-loss durability (Layer 6) and NTFS directory index persistence (Layer 5) are not guaranteed without hardware PLP/UPS.

---

## 4. P1 — Provider Capability Validation

- **Issue:** Method existence (`typeof provider.rollback === "function"`) or throwing stubs on `WebDeploymentProvider` must not be treated as proof of capability.
- **Previous Design:** Mentioned validating capability flags against implemented behavior without defining concrete operational contracts.
- **Corrected Design:** Preserves `WebDeploymentProvider` signatures for backward compatibility, defines explicit operational contracts for `rollback` (`RollbackCapableProvider`: pre-validate readiness, execute rollback, run post-rollback `verify()`, persist audit/record) and `reconcileIntent` (`ReconcilableDeploymentProvider`: bounded read-only lookup, never auto-retry non-idempotent dispatch), and enforces `WebProviderRegistry.resolveWithCapability(id, cap)` fail-closed checks **before** invoking any optional capability.
- **Official Evidence:** Existing [`packages/providers/src/types.ts#L85-L97`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/types.ts#L85-L97) and [`packages/providers/src/provider-registry.ts#L30-L41`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/provider-registry.ts#L30-L41).
- **Remaining Limitations:** Compile-time TypeScript enforcement for future M3 providers requires M3 contract tests verifying no runtime `NOT_IMPLEMENTED` stubs exist when a capability flag is `true`.

---

## 5. P1 — Volume Identity Verification

- **Issue:** String comparison of `GetVolumePathNameW` alone can be misled by mounted volumes, NTFS directory junctions, and drive-letter remappings.
- **Previous Design:** Relied on `GetVolumePathNameW` string matching across `targetPath`, `stagedPath`, and `backupPath`.
- **Corrected Design:** Requires opening directory handles with `FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT` (rejecting any reparse point), and verifying **both** `dwVolumeSerialNumber` (`GetFileInformationByHandle`) **and** the canonical volume GUID path (`GetVolumeNameForVolumeMountPointW`, `\\?\Volume{GUID}\`) match across target, staged, and backup directories.
- **Official Evidence:** [Microsoft Learn — GetVolumeNameForVolumeMountPointW](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-getvolumenameforvolumemountpointw) & [GetFileInformationByHandle](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-getfileinformationbyhandle).
- **Remaining Limitations:** None at design level; empirical validation on mounted volumes/ReFS awaits M1.3.

---

## 6. P1 — Atomicity Terminology

- **Issue:** Clearer separation needed across the six distinct filesystem reliability layers.
- **Previous Design:** Grouped 5 layers; clarified to 6 distinct guarantees: (1) No-clobber behavior, (2) Same-volume namespace replacement, (3) Journal-based crash recovery, (4) File-content flushing, (5) Directory metadata durability, (6) Physical power-loss durability.
- **Official Evidence:** Microsoft Learn `MoveFileExW`, `ReplaceFileW`, `FlushFileBuffers`.
- **Remaining Limitations:** Layers 5 and 6 remain outside OS/Node.js guarantees on consumer hardware.

---

## Final Status

**`READY FOR OWNER REVIEW`**  
*(DESIGN-ONLY execution; M1.3 implementation remains **NOT AUTHORIZED**; Gate 3 remains **STRICTLY LOCKED**.)*

