# LaunchFlow M2 — Android Release Automation Gap Analysis

**Date:** 2026-11-17  
**Mode:** `STRICT_READ_ONLY_AUDIT`  
**Reference:** [`M2_ANDROID_RELEASE_READINESS_AUDIT.md`](file:///c:/Users/ankit/Downloads/project/launchflow/docs/architecture/M2_ANDROID_RELEASE_READINESS_AUDIT.md)  
**Governance:** Gate 3 STRICTLY LOCKED

---

## 1. Detailed Gap Matrix (Expected M2 Workflow vs. Current Source)

| Workflow Stage | Expected M2 Capability | Current Source State | Gap / Missing Implementation |
| :--- | :--- | :--- | :--- |
| **1. ANALYZE** | Detect & validate Expo Android project (`app.json`, `eas.json`, `android.package`, `version`, `versionCode`, `eas` profile). | [`detectDeploymentConfigs`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/detector/src/deployment-config-detector.ts#L38) extracts `appName`, `expoVersion`, `androidPackage`, `expoVersionCode`, `easProfiles`. | Missing validation that selected `buildProfile` in `eas.json` produces an APK (`buildType: "apk"` / `android.buildType`), missing check for `android.package` presence, and missing `eas-cli` / `EXPO_TOKEN` / `GITHUB_TOKEN` preflight checks. |
| **2. PLAN** | Generate deterministic release plan: target SemVer, next `versionCode`, EAS profile, GitHub tag/release, metadata file target. | [`buildAndroidWorkflowSteps`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/lifecycle/src/android-pipeline-steps.ts#L30) builds static 7-step DAG; `@launchflow/versioning` is `IMPLEMENTED = false`. | No SemVer bump calculation (`patch`/`minor`/`major`), no `versionCode` increment calculation, no release plan payload binding version + profile + target repo into `planHash`. |
| **3. APPROVE** | Require explicit user approval (`ReleaseApprovalToken`) before external actions (`eas build`, `github-release`). | `DeployApprovalToken` / `RollbackApprovalToken` exist for Web in `@launchflow/providers`; Gate 3 blocks all `external-actions`. | Need `ReleaseApprovalToken` (HMAC-SHA256 via `master.key`), single-use token consumption, and explicit M2 Gate 3 authorization policy. |
| **4. EXECUTE (Local)** | Atomically bump `package.json`, `app.json` (`expo.version`, `expo.android.versionCode`), and sync metadata. | `LocalFileMutationStepExecutor` is a no-op stub; `atomicReplaceTarget` exists in `@launchflow/snapshot-manager`. | Implement `@launchflow/versioning` atomic writers using `atomicReplaceTarget` + rollback snapshot integration. |
| **5. EXECUTE (EAS)** | Trigger EAS signed APK build (`eas build --platform android --profile <profile> --non-interactive --wait --json`). | `android-eas-build-apk` step exists declaratively; `ProviderStepExecutor` blocks `pipelineId !== "web"`; `eas.cmd` not in `WINDOWS_COMPANION_SPECS`. | Need `EasBuildProvider` / `EasCliClient`, `eas.cmd` companion JS resolution on Windows, pre-trigger intent persistence (`active-android-intent.json`), and JSON build ID/URL parsing. |
| **6. VERIFY (APK)** | Download APK securely, verify size/format, calculate SHA-256 checksum. | `android-verify-apk-checksum` step exists declaratively; `InternalCheckStepExecutor` only checks static file/dir inputs. | Need SSRF-safe APK downloader (reusing `ssrf-verifier`), APK integrity/ZIP-header validation, streaming SHA-256 calculation, and artifact manifest persistence. |
| **7. EXECUTE (GitHub)** | Publish APK + checksum as GitHub Release assets idempotently. | `GitHubClient` has repo & Actions secret methods only; `android-publish-github-release` is blocked by `ExternalActionGatedExecutor`. | Add GitHub Releases REST + `uploads.github.com` methods to `GitHubClient` (`getReleaseByTag`, `createRelease`, `listReleaseAssets`, `uploadReleaseAsset` with idempotent duplicate-asset check). |
| **8. EXECUTE (Metadata)** | Synchronize landing-page download metadata (`version`, `versionCode`, `sha256`, `downloadUrl`, `releasedAt`). | `@launchflow/metadata-manager` is `IMPLEMENTED = false`. | Implement `@launchflow/metadata-manager` schema, atomic update via `atomicReplaceTarget`, and optional checksum/release-notes generation. |
| **9. RECOVER** | Journal every state transition; recover/reconcile without duplicate EAS builds or duplicate GitHub Releases/assets. | `ExecutionJournal`, `CheckpointStore`, and `acquirePipelineLock` exist in `@launchflow/workflow-engine`. | Need Android release intent/reconciliation state machine (matching Vercel's `PreTriggerIntent` pattern) for interrupted EAS builds (`eas build:view <id> --json`) and interrupted GitHub Release uploads. |
| **10. CLI** | `launchflow release android` manual trigger with `--bump`, `--profile`, `--dry-run`, `--approve`, `--reconcile`. | `executeReleaseCommand` is a Phase 1 scaffold (`implemented: false`). | Implement full `launchflow release` command in `apps/cli/src/commands/release.ts` (or `lifecycle-commands.ts`). |

---

## 2. Proposed M2 Workstreams & Dependency Order

1. **M2-WS1: `@launchflow/versioning` (SemVer & Android `versionCode` Engine)**
   - SemVer parse/compare/bump (`patch` | `minor` | `major`), `versionCode` positive-integer increment, atomic `package.json` & `app.json` updates via `atomicReplaceTarget`.
   - **Effort:** ~2–3 days.
2. **M2-WS2: `@launchflow/github-adapter` Releases & Asset Upload**
   - Extend `GitHubClient` with `getReleaseByTag`, `createRelease`, `listReleaseAssets`, `uploadReleaseAsset` (streaming/buffered binary upload to `uploads.github.com` with `Content-Type: application/vnd.android.package-archive`, duplicate asset detection, and secret redaction).
   - **Effort:** ~2–3 days.
3. **M2-WS3: `@launchflow/metadata-manager` (Landing-Page Download Metadata Sync)**
   - Define `ReleaseDownloadMetadata` schema (version, versionCode, tag, apkAssetName, apkUrl, sha256, byteLength, releasedAt) and atomic JSON writer via `atomicReplaceTarget`.
   - **Effort:** ~1–2 days.
4. **M2-WS4: `@launchflow/release-engine` (EAS Build, APK Verification, Approval & Reconciliation)**
   - `ReleaseApprovalToken` (HMAC-SHA256 via `master.key`), `PreTriggerReleaseIntent` + `ReleaseRecord` persistence, `eas.cmd` Windows companion resolution in `@launchflow/executor`, EAS build invocation & JSON output parser, SSRF-safe APK download + SHA-256 verification, and crash reconciliation.
   - **Effort:** ~5–6 days.
5. **M2-WS5: Executor & CLI Integration (`launchflow release`)**
   - Wire `LocalFileMutationStepExecutor`, Android `EasStepExecutor` / `GitHubReleaseStepExecutor` (gated behind `ReleaseApprovalToken` + explicit M2 Gate 3 policy), and `executeReleaseCommand` CLI flags (`--bump`, `--profile`, `--dry-run`, `--approve`, `--json`).
   - **Effort:** ~3–4 days.

**Total Estimated Effort:** ~13–18 engineering days (including unit, mock-transport, and local NTFS integration tests).

---

## 3. Acceptance Criteria per Workstream

- **M2-WS1:** Deterministic SemVer & `versionCode` bumps; invalid `app.json`/`package.json` fails closed; updates use `atomicReplaceTarget` with rollback on partial failure.
- **M2-WS2:** Idempotent release creation (reuses existing draft/tag release on retry if matching intent); never uploads duplicate assets; redacts `GITHUB_TOKEN` from all errors/logs.
- **M2-WS3:** Metadata file updated atomically via `atomicReplaceTarget`; contains verified `sha256`, `version`, `versionCode`, and `downloadUrl`; zero secrets.
- **M2-WS4:** `ReleaseApprovalToken` bound to `planHash`, `version`, `versionCode`, `profile`, `repo`; single-use consumption; APK download rejects SSRF/non-HTTPS; SHA-256 verified before release upload; interrupted runs reconcile via persisted `PreTriggerReleaseIntent`.
- **M2-WS5:** `launchflow release` is manual-only (never triggered by git push); `--dry-run` performs zero mutations; missing approval token fails closed.

---

## 4. Test Strategy

1. **Unit Tests:** SemVer/versionCode edge cases, `ReleaseApprovalToken` tampering/expiry/replay, `eas.json` APK profile validation, metadata schema validation.
2. **Mocked Provider / Transport Tests:** Mocked `eas build --json` & `eas build:view --json` outputs, mocked GitHub Releases REST + `uploads.github.com` responses (including HTTP 422 tag-already-exists, 502 ambiguous network failure, and retry reconciliation).
3. **Real Local NTFS Integration Tests:** Atomic `app.json`/`package.json`/`release-metadata.json` updates, SHA-256 checksum computation on test `.apk` (ZIP) binaries, and pipeline lock + checkpoint + journal recovery across simulated crashes.
4. **Negative Security Tests:** SSRF-blocked APK URLs, corrupted/truncated APK checksums, `EXPO_TOKEN`/`GITHUB_TOKEN` redaction in stdout/stderr, and missing/replayed `ReleaseApprovalToken`.

---

## 5. Explicit Blockers & Unresolved Decisions (For M2 Design Phase)

1. **`UNRESOLVED` — M2 Gate 3 Policy Scope:** Confirm exact authorization mechanism to unlock `eas` and `github-release` executors in M2 while keeping Web deployment / M3+ providers gated if desired.
2. **`UNRESOLVED` — `eas.cmd` Distribution on Windows:** Determine whether `eas-cli` is resolved as a local/global npm companion JS entry point (like `pnpm`/`npm`) or invoked via `npx --no-install eas-cli`.
3. **`UNRESOLVED` — Version Bump Ordering vs. Rollback:** Decide whether `package.json`/`app.json` version bumps happen *before* `eas build` (and are rolled back if `eas build` fails) or are committed only after `eas build` succeeds.
4. **`UNRESOLVED` — Metadata Sync Timing & Target Path:** In `buildAndroidWorkflowSteps`, `android-sync-metadata` currently runs *before* `android-eas-build-apk`, which is too early to know the final APK `sha256` and GitHub Release `downloadUrl`. M2 design must split or move landing-page metadata sync to run *after* `android-publish-github-release` (and optionally commit/PR or write locally).
5. **`UNRESOLVED` — `app.config.ts` / `app.config.js` Dynamic Configs:** Projects using dynamic Expo configs instead of static `app.json` cannot be safely regex-mutated for `version`/`versionCode`; M2 must define whether dynamic configs are read-only/env-driven or unsupported for auto-bump.

