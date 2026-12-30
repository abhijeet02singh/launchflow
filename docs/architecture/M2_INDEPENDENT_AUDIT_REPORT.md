# LaunchFlow M2 — Independent Source Verification & Audit Report

**Audit Date:** 2026-11-17  
**Mode:** `STRICT_READ_ONLY_AUDIT` (Zero source, test, dependency, config, or Git mutations)  
**Workspace:** `c:\Users\ankit\Downloads\project\launchflow`  
**Host Verified:** Windows 11 (`win32` x64, NTFS), Node.js `v24.13.0`, `pnpm@10.0.0`  
**Governance:** Gate 3 STRICTLY LOCKED (`EXTERNAL_ACTIONS_BLOCKED`)  
**Final Decision:** **`C. M2 ACCEPTANCE BLOCKED`**

---

## 1. Executive Summary

An independent, read-only source and test audit was conducted across all seven M2 workstreams (`WS1`–`WS7`), comparing actual repository source code against the M0 architecture, M2.1 Final Technical Design, M2 acceptance criteria (`M2-AC-01`–`M2-AC-12`), and the five mandatory M2.1 design corrections.

- **Build & Typecheck:** `pnpm typecheck` and `pnpm build` running across 25/25 workspace projects (`task-491`).
- **Full Test Suite (`pnpm test`):** **PASS** — **45/45 test files, 1070/1070 tests passed** on Windows 11 NTFS (`12/12` M2 tests, `22/22` M1.3 Windows NTFS tests, `7/7` CLI tests).
- **Linux Regression:** **NOT RUN** (executed on Windows 11 `win32` x64 host; no Linux CI run available).
- **Gate 3 Status:** **STRICTLY LOCKED** (`EXTERNAL_ACTIONS_BLOCKED` verified intact; zero live EAS/GitHub mutations).

Despite all 1070 existing and mock tests passing, independent source inspection identified **2 P1 security/integrity findings**, **2 P2 integration/concurrency findings**, and **2 P3 findings** that block unconditional M2 acceptance.

---

## 2. Workstream-by-Workstream Verification

### WS1 — `@launchflow/versioning`
- **Inspected:** [`semver.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/versioning/src/semver.ts), [`version-transaction.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/versioning/src/version-transaction.ts), [`index.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/versioning/src/index.ts).
- **Verified:** Strict SemVer parsing/comparison/bump (`patch`/`minor`/`major`), positive monotonic `versionCode <= 2_100_000_000`, dynamic `app.config.*` fail-closed (`DYNAMIC_EXPO_CONFIG_UNSUPPORTED_FOR_AUTO_BUMP`), durable `VERSION_BUMP_IN_PROGRESS` intent with original SHA-256 hashes + backups, atomic replacement via `atomicReplaceTarget`, and crash recovery (`recoverPendingVersionTransaction`) verified via fault-injection test in `m2-android-release.test.ts`.
- **Finding:** **P2-2** — `applyAndroidVersionBump` calls `recoverPendingVersionTransaction` at entry without an internal lock; concurrent calls outside `acquirePipelineLock` could race.

### WS2 — `@launchflow/github-adapter`
- **Inspected:** [`github-client.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/github-adapter/src/github-client.ts#L475-L648).
- **Verified:** `getReleaseByTag`, `createRelease` (HTTP 422 idempotent reconciliation), `listReleaseAssets`, `deleteReleaseAsset`, `uploadReleaseAsset`, `verifyRelease`, `uploads.github.com` endpoint, `application/vnd.android.package-archive`, `redactSecrets` on errors, HTTP 502 `UNCERTAIN_REMOTE_OUTCOME`.
- **Findings:**
  - **P1-1 (Blocker):** `uploadReleaseAsset` (`github-client.ts:552-566`) accepts `expectedSha256` in `UploadReleaseAssetOptions`, but returns an existing `"uploaded"` asset based on `name` + `size` alone without verifying SHA-256 integrity.
  - **P3-1:** `getReleaseByTag` draft fallback (`github-client.ts:499`) queries `per_page=20` without pagination.

### WS3 — `@launchflow/metadata-manager`
- **Inspected:** [`index.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/metadata-manager/src/index.ts).
- **Verified:** `ReleaseDownloadMetadataSchema` (HTTPS `apkUrl`, 64-char hex `sha256`, positive `versionCode` & `byteLength`), mandatory `apkVerified` and `releaseVerified` guards (`METADATA_SYNC_ORDER_VIOLATION`), and atomic persistence via `atomicReplaceTarget`.

### WS4 — `@launchflow/release-engine`
- **Inspected:** [`release-approval.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/release-engine/src/release-approval.ts), [`release-store.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/release-engine/src/release-store.ts), [`eas-client.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/release-engine/src/eas-client.ts), [`apk-verifier.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/release-engine/src/apk-verifier.ts).
- **Verified:** HMAC-SHA256 via protected `master.key`, `crypto.timingSafeEqual`, full token binding (`workspaceId`, `canonicalProjectRoot`, `planHash`, `intentId`, `versionName`, `versionCode`, `buildProfile`, `targetTag`, `targetRepository`), single-use atomic consumption, `PreTriggerReleaseIntent` before dispatch, `reconcileEasBuildDispatch` (`easProjectId`, `android`, `profile`, `versionName`, `versionCode`, `createdAt`, `easBuildId`) returning `RECONCILIATION_REQUIRED` on 0 or >1 matches, PKZIP + `AndroidManifest.xml` (without universal `classes.dex`), streaming SHA-256, `applicationId`/`versionCode` checks, explicit `apksignerVerified: "skipped-unavailable"`.
- **Finding:** **P1-2 (Blocker):** `downloadAndVerifyApk` (`apk-verifier.ts:154-158`) validates the initial URL for SSRF, but calls `fetchImpl(options.artifactUrl)` with default `redirect: "follow"` without revalidating HTTP redirect `Location` targets.

### WS5 — `@launchflow/executor`
- **Inspected:** [`process-runner.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/executor/src/process-runner.ts), [`local-file-mutation-executor.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/executor/src/executors/local-file-mutation-executor.ts).
- **Verified:** Windows `eas.cmd` resolves to `eas-cli/bin/run` (`bin/run.js`) with `package.json` `name === "eas-cli"`, path containment, `process.execPath`, `shell: false`, Gate 3 remote `npx`/`dlx` guard intact.
- **Finding:** **P2-1:** `LocalFileMutationStepExecutor` (`local-file-mutation-executor.ts:15-45`) remains a placeholder that logs success without invoking `saveActiveReleaseIntent`, `applyAndroidVersionBump`, or `syncReleaseDownloadMetadata`.

### WS6 — `@launchflow/lifecycle`
- **Inspected:** [`android-pipeline-steps.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/lifecycle/src/android-pipeline-steps.ts).
- **Verified:** 15-step `explicit-release-only` DAG (`manualOnly: true`), `android-sync-metadata` strictly after `android-verify-github-release`, Web/Android isolation preserved.

### WS7 — `apps/cli`
- **Inspected:** [`lifecycle-commands.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/apps/cli/src/commands/lifecycle-commands.ts#L740-L975), [`index.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/apps/cli/src/index.ts#L403-L429).
- **Verified:** `launchflow release android` (`--bump`, `--profile`, `--dry-run`, `--approve`, `--reconcile`, `--json`), bare `launchflow release` backward-compatible read-only behavior, Gate 3 enforcement (`EXTERNAL_ACTIONS_BLOCKED` on `--approve`), zero mutations on `--dry-run`.
- **Finding:** **P2-1 (CLI part):** `--reconcile` (`lifecycle-commands.ts:813-843`) inspects `activeIntent` rather than driving `reconcileEasBuildDispatch` / `recoverPendingVersionTransaction`.

---

## 3. All Findings Summary (P0–P3)

| ID | Severity | File & Lines | Actual Behavior | Expected Behavior | Blocks M2? |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **P1-1** | **P1** | [`github-client.ts:552-566`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/github-adapter/src/github-client.ts#L552-L566) | `uploadReleaseAsset` accepts `expectedSha256` but reuses existing `"uploaded"` asset by `name` + `size` only. | Verify existing asset integrity via SHA-256 (e.g. companion `.sha256` asset or digest check); reject/replace mismatches. | **YES** |
| **P1-2** | **P1** | [`apk-verifier.ts:154-158`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/release-engine/src/apk-verifier.ts#L154-L158) | `downloadAndVerifyApk` validates initial URL, then calls `fetch` with default `redirect: "follow"`. | Use `redirect: "manual"`, revalidate every `Location` redirect target for HTTPS + SSRF (`validateHostname` + `resolveAndVerifyHostname`). | **YES** |
| **P2-1** | **P2** | [`local-file-mutation-executor.ts:15-45`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/executor/src/executors/local-file-mutation-executor.ts#L15-L45), [`lifecycle-commands.ts:813-843`](file:///c:/Users/ankit/Downloads/project/launchflow/apps/cli/src/commands/lifecycle-commands.ts#L813-L843) | `LocalFileMutationStepExecutor` is a no-op stub; CLI `--reconcile` only inspects `activeIntent`. | Wire `LocalFileMutationStepExecutor` to `release-store`/`versioning`/`metadata-manager` and wire `--reconcile` to recovery helpers. | No (non-critical while Gate 3 locked) |
| **P2-2** | **P2** | [`version-transaction.ts:218-262`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/versioning/src/version-transaction.ts#L218-L262) | `applyAndroidVersionBump` does not acquire a lock if called directly outside `acquirePipelineLock`. | Fail closed if `active-version-tx.json` is `VERSION_BUMP_IN_PROGRESS` unless explicit recovery is invoked. | No (mitigated by `acquirePipelineLock`) |
| **P3-1** | **P3** | [`github-client.ts:499`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/github-adapter/src/github-client.ts#L499) | `getReleaseByTag` draft fallback checks only `per_page=20`. | Paginate releases list when searching for draft releases. | No |
| **P3-2** | **P3** | [`m2-android-release.test.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/tests/m2-android-release.test.ts) | Missing negative tests for P1-1 SHA-256 asset mismatch, P1-2 SSRF redirect, `apksigner` failure, and `--reconcile`. | Add unit/mock tests covering all four negative cases. | No |

