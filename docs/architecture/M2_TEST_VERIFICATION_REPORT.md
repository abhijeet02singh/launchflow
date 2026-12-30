# LaunchFlow M2 — Test Verification Report

**Date:** 2026-11-17  
**Host:** Windows 11 (`win32` x64, NTFS), Node.js `v24.13.0`, `pnpm@10.0.0`  
**Governance:** Gate 3 STRICTLY LOCKED (All external providers mocked)

---

## Executed Verification Commands & Exact Results

| Suite / Command | Scope & Mode | Result | Counts |
| :--- | :--- | :--- | :--- |
| `pnpm vitest run tests/m2-android-release.test.ts` | Focused M2 unit, version tx, mocked EAS/GitHub, APK, DAG, CLI tests (real NTFS) | **PASS** | 1 file, **12/12 tests passed** |
| `pnpm vitest run tests/m1-3-windows-reliability.test.ts` | M1.3 Windows NTFS (`ReplaceFileW`, DACL, `FILETIME`, companions, cancel) | **PASS** | 1 file, **22/22 tests passed** |
| `pnpm vitest run tests/cli.test.ts` | CLI backward compatibility (`analyze`, `init`, `preview`, `apply`, `release`) | **PASS** | 1 file, **7/7 tests passed** |
| `pnpm test` | Full monorepo regression suite (real Windows NTFS + mocked providers) | **PASS** | **45/45 files, 1070/1070 tests passed** |
| `pnpm --filter @launchflow/cli typecheck; pnpm --filter @launchflow/cli build` | CLI TypeScript check & production bundle | **PASS** | Exit code 0 (after final edit) |
| Linux Regression Suite | POSIX/Linux execution | **NOT RUN** | Executed on Windows 11 host only |
| Live EAS / GitHub Production Test | Real cloud build & GitHub Release | **BLOCKED** | Intentionally blocked by Gate 3 |

