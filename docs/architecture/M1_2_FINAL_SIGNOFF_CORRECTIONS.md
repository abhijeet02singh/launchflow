# LaunchFlow M1.2 — Final Sign-off Corrections

**Document Status:** Sign-off Correction Report (`DESIGN-ONLY`)  
**Workspace:** `c:\Users\ankit\Downloads\project\launchflow`  
**Target Document Updated:** [`M1_2_FINAL_TECHNICAL_DESIGN.md`](file:///c:/Users/ankit/Downloads/project/launchflow/docs/architecture/M1_2_FINAL_TECHNICAL_DESIGN.md)  
**Date:** 2026-11-17  
**Governance:** M1.3 NOT AUTHORIZED | Gate 3 STRICTLY LOCKED | Zero Source/Git/Dependency Changes  

---

## 1. `ReplaceFileW` `1177` with `NULL` Backup

- **Issue:** Claimed Error `1177` (`ERROR_UNABLE_TO_MOVE_REPLACEMENT_2`) is not a documented outcome when `lpBackupFileName == NULL`.
- **Previous Statement:** *"Not a documented outcome when `lpBackupFileName == NULL` (failure at that stage without backup yields `1176`)."*
- **Correction:** Microsoft's `ReplaceFileW` documentation explicitly covers `1177` even when `lpBackupFileName == NULL`: the replacement file remains under its original name (with inherited streams/attributes), and **the replaced file still exists under a different, unspecified filename**. Because no backup path was supplied, LaunchFlow never assumes a backup path exists.
- **Official Evidence:** [Microsoft Learn — ReplaceFileW](https://learn.microsoft.com/windows/win32/api/winbase/nf-winbase-replacefilew)
- **Recovery Implications & Remaining Limitations:** Since the replaced file's different filename cannot be safely identified, any `1177` without a backup path transitions immediately to `RECOVERY_REQUIRED`. LaunchFlow policy continues to prohibit calling `ReplaceFileW` with `lpBackupFileName == NULL`.

---

## 2. Journal and Backup Directory Security

- **Issue:** Inconsistency between creating journals/backups in `targetDir` vs. claiming they reside in DACL-protected state directories.
- **Previous Statement:** Placed `.lf_tx_<txId>.journal` and `backupPath` in `targetDir` while also advising DACL-protected state directories.
- **Correction:** Distinguished two cases:
  1. **Private Same-Volume State Directory (Preferred):** When `targetPath` is inside LaunchFlow's state root (`%LOCALAPPDATA%\LaunchFlow`) or a DACL-protected same-volume transaction directory (`<projectRoot>\.launchflow\tx\` with User + SYSTEM DACL), both journal and backup files reside inside that private directory, keeping `ReplaceFileW` on the same volume while blocking untrusted local processes.
  2. **Project-Directory Fallback:** When project-directory storage in `targetDir` remains necessary, journal files receive User + SYSTEM DACLs, and the external co-owner/privileged TOCTOU limitation in `targetDir` is explicitly documented.
- **Official Evidence:** [Microsoft Learn — ReplaceFileW](https://learn.microsoft.com/windows/win32/api/winbase/nf-winbase-replacefilew) (requires all three files on the same volume).
- **Recovery Implications & Remaining Limitations:** Cross-volume `%LOCALAPPDATA%` storage cannot be used for workspaces on other drives (e.g. `D:\`). In unprotected `targetDir` fallbacks, a co-owner process could race the `existsSync(backupPath)` → `ReplaceFileW` window.

---

## 3. Journal Cleanup Crash Consistency (`BACKUP_CLEANUP_INTENT`)

- **Issue:** Crash between `unlink(backupPath)` and `COMMITTED` (`seq=3`) left ambiguity over whether backup deletion was authorized or whether the backup disappeared unexpectedly.
- **Previous Statement:** Transitioned from `BACKUP_VERIFIED` directly to `COMMITTED` by unlinking backup before recording durable cleanup intent.
- **Correction:** Added durable **`BACKUP_CLEANUP_INTENT` (`seq=3`, `fsyncSync`)** after verifying `SHA256(targetPath) === stagedSha256` and `SHA256(backupPath) === targetPreSha256`, **before** calling `fs.unlinkSync(backupPath)`, followed by `COMMITTED` (`seq=4`, `fsyncSync`).
- **Official Evidence:** Standard write-ahead logging invariants combined with Win32 `FlushFileBuffers` semantics.
- **Recovery Implications & Remaining Limitations:** If a crash occurs after `BACKUP_CLEANUP_INTENT` (`seq=3`) and `backupPath` is absent with valid target hash, recovery safely completes `COMMITTED` (`seq=4`). If `backupPath` is missing when the last valid state is `SWAP_COMPLETED` (`seq=2`), missing backup is **never** treated as successful cleanup and halts in `RECOVERY_REQUIRED`.

---

## 4. Handle-Based Volume Identity (`GetFinalPathNameByHandleW` + `VOLUME_NAME_GUID`)

- **Issue:** Using `GetVolumeNameForVolumeMountPointW` couples volume identity to mount-point path lookups rather than open kernel handles.
- **Previous Statement:** Combined `GetFileInformationByHandle` (`dwVolumeSerialNumber`) with `GetVolumeNameForVolumeMountPointW`.
- **Correction:** Separated handle-derived identity from mount-point path lookups: open `targetDir`, `stagedDir`, and `backupDir` with `FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT` (rejecting reparse points), query **`GetFinalPathNameByHandleW(hDir, ..., VOLUME_NAME_GUID)`** directly on each open handle to extract `\\?\Volume{GUID}\`, and cross-check `dwVolumeSerialNumber` via `GetFileInformationByHandle`.
- **Official Evidence:** [Microsoft Learn — GetFinalPathNameByHandleW](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-getfinalpathnamebyhandlew) (`VOLUME_NAME_GUID = 0x1`).
- **Recovery Implications & Remaining Limitations:** Fails closed (`VOLUME_IDENTITY_UNVERIFIED`) if `GetFinalPathNameByHandleW` fails, returns a UNC/non-GUID prefix, or if GUIDs/serial numbers differ across directories.

---

## 5. Atomicity Terminology Alignment

- **Issue:** Section 4.1 still used "Atomic no-clobber rename" and "Atomic replacement swap" without aligning to the six reliability layers.
- **Previous Statement:** Section 4.1 described `MoveFileExW` and `ReplaceFileW` with unqualified "Atomic" phrasing.
- **Correction:** Aligned Section 4.1 terminology with the six explicit layers: *"Same-volume no-clobber namespace publication"* (`MoveFileExW(..., 0)`) and *"Same-volume namespace replacement"* (`ReplaceFileW`), making zero claims of undocumented atomicity or physical power-loss durability.
- **Official Evidence:** Microsoft Learn `MoveFileExW`, `ReplaceFileW`, `FlushFileBuffers`.
- **Recovery Implications & Remaining Limitations:** NTFS directory index (`$I30`) persistence and physical power-loss durability remain outside OS/Node.js guarantees without hardware PLP/UPS.

---

## Final Status

**`READY FOR OWNER SIGN-OFF`**  
*(DESIGN-ONLY execution; M1.3 implementation remains **NOT AUTHORIZED**; Gate 3 remains **STRICTLY LOCKED**.)*

