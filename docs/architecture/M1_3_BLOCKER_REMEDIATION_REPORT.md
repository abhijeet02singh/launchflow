# LaunchFlow M1.3 — Targeted Blocker Remediation Report

**Date:** 2026-11-17  
**Workspace:** `c:\Users\ankit\Downloads\project\launchflow`  
**Platform Verified:** Windows 11 (`win32` x64, NTFS), Node.js `v24.13.0`, `pnpm@10.0.0`  
**Governance:** Gate 3 STRICTLY LOCKED | Zero M2/M3+ code | Zero external/cloud/git mutations  
**Final Status:** **`M1.3 ACCEPTED WITH DOCUMENTED LIMITATIONS`**

---

## 1. Exact Root Causes & Fixes Implemented

### Fix 1 — P0: NTFS DACL Unsigned `DWORD` & `char16` Pointer Decode (`packages/snapshot-manager/src/win32/dacl.ts`)
- **Root Causes:**
  1. `DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION` (`0x00000004 | 0x80000000`) evaluated to signed negative `-2147483644` in JavaScript instead of unsigned `DWORD` `0x80000004` (`2147483652`).
  2. `sidPointerToString` in [`dacl.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/snapshot-manager/src/win32/dacl.ts#L54-L64) called `koffi.decode(strPtrOut[0], "str16")`, which in Koffi dereferences the pointer as `wchar_t**` instead of reading a null-terminated UTF-16 string from `wchar_t*`, causing `0xC0000005` (`STATUS_ACCESS_VIOLATION`) on real Windows NTFS outside the sandbox.
  3. Inside the Windows terminal sandbox, a filesystem/security filter intercepts `SetSecurityInfo` / `icacls /inheritance:r` and blocks `WRITE_DAC` changes silently.
- **Fixes Applied:**
  - Converted `securityInformation` to unsigned 32-bit `DWORD` via `(DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION) >>> 0` (`2147483652`).
  - Changed `sidPointerToString` to `koffi.decode(strPtrOut[0], "char16", -1)`.
- **Real Windows NTFS Evidence (Unsandboxed):**
  - `applyAndVerifyProtectedDacl` returned `{ valid: true, ownerSid: 'S-1-5-21-78271740-3157697558-1802181218-1001', aceCount: 2, protectedDacl: true }`.
  - `icacls` confirmed `BUILTIN\Administrators:(F)` and inherited `(I)` ACEs were completely removed, leaving only `ABHIJEET\ankit:(F)` and `NT AUTHORITY\SYSTEM:(F)`.

### Fix 2 — P1: Gate 3 Remote Package Execution Guard (`packages/executor/src/process-runner.ts`)
- **Root Cause:** `resolveWindowsInvocation` resolved `npx.cmd` and `pnpm.cmd` with `shell: false`, but did not enforce Gate 3 (`EXTERNAL_ACTIONS_BLOCKED`) against remote package download/execution commands.
- **Fix Applied:**
  - Added [`assertGate3PackageExecutionPolicy`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/executor/src/process-runner.ts#L149-L217) in `packages/executor/src/process-runner.ts` (and exported from `packages/executor/src/index.ts`), invoked at the execution boundary of `runProcess` before and after Windows companion resolution (enforced identically on Windows, Linux, and macOS).
  - Blocks `npx` without `--no-install`/`--offline` (or with `--yes`/`-y`), `pnpm dlx`/`create`, `yarn dlx`/`create`, `npm exec`/`x` without `--no-install`/`--offline`, `npm init`/`create`, and equivalent `corepack` / `node <companion.js>` invocations with `LaunchFlowError(..., "EXTERNAL_ACTIONS_BLOCKED")`.
  - Preserves local installed package execution (`npx --no-install ...`, `npx --offline ...`, `pnpm run ...`, `npm exec --no-install ...`, `corepack pnpm --version`).

### Fix 3 — P2: Real NTFS Junction & UNC Path Rejection (`tests/m1-3-windows-reliability.test.ts`)
- **Root Cause:** `fs.symlinkSync(realSubDir, junctionDir, "junction")` threw `EPERM` inside the restricted Windows sandbox (`FSCTL_SET_REPARSE_POINT` denied by sandbox).
- **Fix Applied:**
  - Retained the real NTFS junction reparse-point rejection test in [`tests/m1-3-windows-reliability.test.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/tests/m1-3-windows-reliability.test.ts#L285-L315) and added an explicit UNC path rejection check (`\\127.0.0.1\nonexistent-share\file.txt` -> `VOLUME_IDENTITY_UNVERIFIED`).
  - Executed the suite against real Windows NTFS (`BypassSandbox: true`), verifying both junction creation (`junction created: true`) and `VOLUME_IDENTITY_UNVERIFIED` rejection.

---

## 2. Files Changed

- [`packages/snapshot-manager/src/win32/dacl.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/snapshot-manager/src/win32/dacl.ts)
- [`packages/executor/src/process-runner.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/executor/src/process-runner.ts)
- [`packages/executor/src/index.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/executor/src/index.ts)
- [`tests/m1-3-windows-reliability.test.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/tests/m1-3-windows-reliability.test.ts)
- [`docs/architecture/M1_3_VERIFICATION_REPORT.md`](file:///c:/Users/ankit/Downloads/project/launchflow/docs/architecture/M1_3_VERIFICATION_REPORT.md)
- [`docs/architecture/M1_3_BLOCKER_REMEDIATION_REPORT.md`](file:///c:/Users/ankit/Downloads/project/launchflow/docs/architecture/M1_3_BLOCKER_REMEDIATION_REPORT.md)

---

## 3. Before / After Verification Results

| Check | Before Remediation | After Remediation | Status |
| :--- | :--- | :--- | :--- |
| `pnpm typecheck` | 25/25 passed | 25/25 passed | **PASS** |
| `pnpm build` | 25/25 passed | 25/25 passed | **PASS** |
| `vitest run tests/m1-3-windows-reliability.test.ts` | 12 passed, 9 failed | **22 passed, 0 failed** | **PASS** (Real Windows NTFS) |
| `pnpm test` | 39/44 files (1035 passed, 22 failed) | **44/44 files (1058 passed, 0 failed)** | **PASS** (Real Windows NTFS) |
| Linux Regression Suite | NOT RUN | NOT RUN (Windows host only) | **NOT RUN** |

---

## 4. Remaining Limitations & Gate 3 Confirmation

- **Linux Regression:** Not executed on a Linux host (all tests executed on Windows 11 `win32` x64).
- **Documented M1.2/M1.3 Boundaries:**
  - `FlushFileBuffers` (`fs.fsyncSync`) flushes file data but does not guarantee NTFS directory index (`$I30`) persistence or physical power-loss durability without PLP/UPS.
  - Win32 `ReplaceFileW` is path-based (`LPCWSTR`), leaving a narrow handle-to-path TOCTOU window mitigated by holding directory handles open and post-call hash verification.
  - Bounded process cancellation verifies direct child exit (`DIRECT_CHILD_TERMINATED_TREE_UNVERIFIED`); full Win32 Job Object process-tree containment remains deferred to M4.
- **Gate 3 Confirmation:** `EXTERNAL_ACTIONS_BLOCKED` remains strictly enforced; zero M2/M3+ features, live deployments, EAS builds, or external mutations were performed.

