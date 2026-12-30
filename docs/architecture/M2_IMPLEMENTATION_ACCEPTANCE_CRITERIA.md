# LaunchFlow M2.1 — Implementation Acceptance Criteria

**Document Status:** Contract Freeze (`STRICT_DESIGN_ONLY_MODE`)  
**Date:** 2026-11-17  
**Governance:** Gate 3 STRICTLY LOCKED

---

## M2 Acceptance Criteria (`M2-AC-01` – `M2-AC-12`)

| ID | Criterion | Verification Requirement |
| :--- | :--- | :--- |
| **M2-AC-01** | **Manual-Only Trigger** | Android pipeline remains `explicit-release-only` (`manualOnly: true`); never triggered by `git push` or Web pipeline runs. |
| **M2-AC-02** | **SemVer & `versionCode` Engine** | `@launchflow/versioning` parses/bumps SemVer (`patch`/`minor`/`major`), enforces positive monotonic `versionCode`, and atomically updates `package.json` & static `app.json` via `atomicReplaceTarget` (with rollback on failure). Dynamic `app.config.*` fails closed safely. |
| **M2-AC-03** | **`ReleaseApprovalToken` Security** | HMAC-SHA256 signed via protected `master.key`, bound to `planHash`, `versionName`, `versionCode`, `buildProfile`, `targetTag`, `intentId`; single-use consumption prevents replay. |
| **M2-AC-04** | **Gate 3 Enforcement** | Valid `ReleaseApprovalToken` never bypasses `EXTERNAL_ACTIONS_BLOCKED` while Gate 3 is locked; `--dry-run` executes safely with zero external mutations. |
| **M2-AC-05** | **Windows `eas-cli` Companion & `shell: false`** | Local `eas` executes via `process.execPath` + verified companion JS with `shell: false`; remote `npx` downloads remain blocked; `EXPO_TOKEN` is redacted from stdout/stderr. |
| **M2-AC-06** | **Pre-Trigger Intent & No Duplicate Cloud Builds** | `PreTriggerReleaseIntent` is persisted atomically before `eas build`; interrupted runs reconcile via `eas build:view` / bounded `eas build:list` and halt in `RECONCILIATION_REQUIRED` if ambiguous. |
| **M2-AC-07** | **APK Download & Integrity Verification** | Rejects non-HTTPS and SSRF-blocked URLs, enforces max download size, verifies PKZIP header + `AndroidManifest.xml` presence, and computes streaming SHA-256. |
| **M2-AC-08** | **Idempotent GitHub Releases** | `GitHubClient` supports `getReleaseByTag`, `createRelease`, `listReleaseAssets`, `uploadReleaseAsset`, `verifyRelease`; handles HTTP 422 tag collisions and cleans up partial `"open"` assets without uploading duplicates. |
| **M2-AC-09** | **Post-Release Metadata Sync** | `android-sync-metadata` executes *only after* APK verification and GitHub Release publication; writes `ReleaseDownloadMetadata` atomically via `atomicReplaceTarget`. |
| **M2-AC-10** | **CLI `launchflow release android`** | Supports `--bump`, `--profile`, `--dry-run`, `--approve`, `--reconcile`, `--json` with strict validation and secret-free output. |
| **M2-AC-11** | **Web/Android Isolation & Regression** | Existing 1058 tests, `pnpm typecheck`, and `pnpm build` continue to pass with zero Web pipeline regressions. |
| **M2-AC-12** | **Mock/Sandbox Verification vs. Live Production** | All M2 automated tests run against local NTFS + mock EAS/GitHub transports while Gate 3 is locked; live EAS/GitHub production verification requires separate Gate 3 authorization. |

