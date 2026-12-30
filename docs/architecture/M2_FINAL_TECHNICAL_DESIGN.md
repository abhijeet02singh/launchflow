# LaunchFlow M2.1 — Android Release Automation Final Technical Design

**Document Status:** Technical Design & Contract Freeze (`STRICT_DESIGN_ONLY_MODE`)  
**Workspace:** `c:\Users\ankit\Downloads\project\launchflow`  
**Date:** 2026-11-17  
**Baseline:** M0 Approved ADRs | M1.3 Accepted | M2 Readiness Audit (`READY FOR M2 IMPLEMENTATION PLANNING`)  
**Governance:** Gate 3 STRICTLY LOCKED | Zero Source/Dependency/Git/External Mutations  
**Final Verdict:** **`READY FOR M2 IMPLEMENTATION AUTHORIZATION`**

---

## 1. Executive Summary & Design Principles

This document freezes the technical contracts for **Milestone M2 — Android Release Automation** across the immutable LaunchFlow lifecycle:

`ANALYZE → PLAN → APPROVE → EXECUTE → VERIFY → RECOVER`

All specifications strictly distinguish **`SOURCE_VERIFIED`** (existing repository facts) from **`DESIGN_PROPOSAL`** (proposed M2 contracts).

### Core Architectural Principles
1. **Strict Web/Android Isolation (`SOURCE_VERIFIED`):** Pipeline B (`android`) remains completely independent from Pipeline A (`web`). Triggering `android` is `explicit-release-only` (`manualOnly: true`), never automatic on `git push`.
2. **Reuse M1.3 Reliability Primitives (`DESIGN_PROPOSAL`):** All local file mutations (`package.json`, `app.json`, `release-metadata.json`, `active-android-intent.json`, `latest-android-release.json`) use M1.3 `atomicReplaceTarget` (`@launchflow/snapshot-manager`) and `master.key` protected NTFS DACLs.
3. **Zero Duplicate Cloud Builds or Releases (`DESIGN_PROPOSAL`):** Follow M0 FCR-02, FCR-03, and FCR-06: persist `PreTriggerReleaseIntent` before dispatching `eas build` or `github-release`, and never blindly re-dispatch non-idempotent external mutations after ambiguous network failures.
4. **Gate 3 Remains Strictly Locked (`SOURCE_VERIFIED` + `DESIGN_PROPOSAL`):** `ReleaseApprovalToken` authorizes user intent for a specific plan, but **does not** unlock Gate 3. Real `eas build` and `github-release` mutations require **both** a valid `ReleaseApprovalToken` **and** Gate 3 explicitly unlocked; while Gate 3 is locked, only `--dry-run` or mock/sandbox adapters execute.

---

## 2. Package Architecture & Dependency Boundaries (`DESIGN_PROPOSAL`)

No new packages are created. M2 reuses existing monorepo packages with zero circular dependencies:

```text
@launchflow/core (leaf: ReleaseApprovalToken, ReleaseIntent, ReleaseMetadata types & errors)
  ├── @launchflow/snapshot-manager (M1.3 atomicReplaceTarget, DACL, FILETIME)
  │     ├── @launchflow/versioning (SemVer, versionCode, atomic package.json/app.json bump)
  │     ├── @launchflow/metadata-manager (ReleaseDownloadMetadata schema & atomic sync)
  │     └── @launchflow/providers (master.key HMAC signing/verification, SSRF verifier)
  ├── @launchflow/github-adapter (GitHub Releases REST + uploads.github.com client)
  ├── @launchflow/release-engine (Release plan, EAS runner/parser, APK verifier, intent/recovery)
  │     └── @launchflow/executor (process-runner eas.cmd companion, Android step executors)
  │           └── @launchflow/workflow-engine (plan-engine, locks, checkpoints, journal)
  └── @launchflow/lifecycle (updated buildAndroidWorkflowSteps DAG)
        └── apps/cli (launchflow release android)
```

| Package | Existing State (`SOURCE_VERIFIED`) | M2 Responsibility (`DESIGN_PROPOSAL`) |
| :--- | :--- | :--- |
| **`@launchflow/versioning`** | Placeholder (`IMPLEMENTED = false`) | SemVer parse/compare/bump, `versionCode` monotonicity, atomic `package.json`/`app.json` updates via `atomicReplaceTarget`. |
| **`@launchflow/metadata-manager`** | Placeholder (`IMPLEMENTED = false`) | `ReleaseDownloadMetadata` Zod schema, atomic metadata file sync via `atomicReplaceTarget` post-release. |
| **`@launchflow/github-adapter`** | Repo + Actions secrets only | Extend `GitHubClient` with `getReleaseByTag`, `createRelease`, `listReleaseAssets`, `uploadReleaseAsset`, `verifyRelease`. |
| **`@launchflow/release-engine`** | Placeholder (`IMPLEMENTED = false`) | `ReleaseApprovalToken` issuance/verification, `PreTriggerReleaseIntent` & `ReleaseRecord` store, `EasBuildClient` + JSON parser, SSRF-safe APK downloader & SHA-256/ZIP verifier, crash reconciliation. |
| **`@launchflow/executor`** | `eas.cmd` blocked; `LocalFileMutationStepExecutor` stub; `ProviderStepExecutor` gates `android` | Add verified `eas-cli` Windows companion JS resolution (`shell: false`), wire `LocalFileMutationStepExecutor` & Android release executors (still gated by Gate 3). |
| **`@launchflow/lifecycle`** | `buildAndroidWorkflowSteps` puts `android-sync-metadata` before `eas build` | Reorder DAG so `android-sync-metadata` executes *after* `android-verify-apk-checksum` & `android-publish-github-release`. |
| **`apps/cli`** | `executeReleaseCommand` is Phase 1 stub (`implemented: false`) | Implement `launchflow release android` with `--bump`, `--profile`, `--dry-run`, `--approve`, `--reconcile`, `--json`. |

---

## 3. Versioning Contract (`@launchflow/versioning` — `DESIGN_PROPOSAL`)

```typescript
export type ReleaseBumpType = "patch" | "minor" | "major"; // SOURCE_VERIFIED in @launchflow/core

export interface SemVer {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease?: readonly string[] | undefined;
}

export interface AndroidVersionState {
  readonly currentVersionName: string;
  readonly currentVersionCode: number;
  readonly nextVersionName: string;
  readonly nextVersionCode: number;
  readonly bumpType: ReleaseBumpType;
  readonly configKind: "static-app-json" | "dynamic-app-config";
}

export interface VersionBumpResult {
  readonly previousVersionName: string;
  readonly previousVersionCode: number;
  readonly nextVersionName: string;
  readonly nextVersionCode: number;
  readonly modifiedFiles: readonly string[];
  readonly rollbackSnapshotId?: string | undefined;
}
```

### Rules & Invariants
1. **SemVer Validation & Bump:** Strict `MAJOR.MINOR.PATCH` parsing. `patch` increments `patch`, `minor` increments `minor` and resets `patch=0`, `major` increments `major` and resets `minor=0, patch=0`. Pre-release tags are stripped on standard release bumps.
2. **Android `versionCode` Monotonicity:** Must be a positive integer (`>= 1`, `<= 2100000000` per Google Play limit). `nextVersionCode = currentVersionCode + 1`. Fails closed if `expo.android.versionCode` is missing, non-integer, or `<= 0` in static `app.json`.
3. **Static `app.json` & `package.json` Updates (Crash-Consistent Transaction Intent):** Updates `package.json#version`, `app.json#expo.version`, and `app.json#expo.android.versionCode` using a durable version transaction intent (`VERSION_BUMP_IN_PROGRESS`) recording original file SHA-256 hashes and backup snapshots before writing each file via `atomicReplaceTarget`. Never assumes two independent file replacements form one atomic transaction; crashes between `package.json` and `app.json` are deterministically rolled back or recovered.
4. **Dynamic `app.config.js` / `app.config.ts` Handling:** Static regex/AST mutation of arbitrary JS/TS configs is **prohibited** (unsafe). If `app.config.ts`/`app.config.js` is present without static `app.json` version fields, fail closed with `DYNAMIC_EXPO_CONFIG_UNSUPPORTED_FOR_AUTO_BUMP` unless an explicit `--version` / env-driven mode is configured.
5. **Failure Behavior:** If any file write fails, roll back all previously modified version files via `atomicReplaceTarget` before returning `VERSION_BUMP_FAILED`.

---

## 4. EAS Integration (`@launchflow/release-engine` & `@launchflow/executor` — `DESIGN_PROPOSAL`)

### 4.1 Local `eas-cli` Discovery & Windows Companion Resolution
- **No Remote `npx`:** Remote `npx eas-cli` is strictly blocked by M1.3 `assertGate3PackageExecutionPolicy` (`EXTERNAL_ACTIONS_BLOCKED`).
- **Windows Companion Resolution:** Extend `WINDOWS_COMPANION_SPECS` in `packages/executor/src/process-runner.ts` to allowlist `eas` (`eas.cmd` → `<exeDir>/node_modules/eas-cli/bin/run` or `bin/run.js`, verified via `package.json` `name === "eas-cli"` and path containment, executed via `process.execPath` with `shell: false`). Also support project-local `node_modules/.bin/eas` (`eas.cmd` / `node_modules/eas-cli/bin/run`).

### 4.2 Build Dispatch, JSON Parsing & Secret Redaction
- **Command:** `eas build --platform android --profile <profile> --non-interactive --wait --json` (invoked with `shell: false`, `EXPO_TOKEN` injected via `buildProcessEnvironment`, and registered in `StreamingSecretRedactor`).
- **Build Timeout & Cancellation:** Default `timeoutMs = 3_600_000` (60 min), bounded async cancellation via M1.3 `runProcess` (`AbortSignal` + `TERMINATION_FAILED` verification).

```typescript
export interface EasBuildResult {
  readonly buildId: string;
  readonly status: "finished" | "errored" | "canceled" | "in-progress" | "in-queue";
  readonly platform: "android";
  readonly profile: string;
  readonly artifactUrl?: string | undefined;
  readonly appVersion?: string | undefined;
  readonly appBuildVersion?: string | undefined;
  readonly createdAt: string;
  readonly completedAt?: string | undefined;
}
```

### 4.3 Artifact URL & SSRF Protection
- `artifactUrl` must be `https://`, must pass `@launchflow/providers`'s `assertSafeRemoteUrl` / `ssrf-verifier` (blocking RFC1918, loopback, link-local, metadata IPs), and must match allowlisted Expo/EAS artifact hosts (`*.expo.dev`, `*.expo.io`, `storage.googleapis.com` / EAS CDN).

### 4.4 Build Status Reconciliation (Per M0 FCR-02 & FCR-06)
- On ambiguous failure or crash after `eas build` dispatch, query read-only `eas build:view <buildId> --json` (if `buildId` was captured) or bounded `eas build:list --platform android --profile <profile> --limit 10 --json`, matching against **all** of: `easProjectId`, `platform: "android"`, `buildProfile`, `versionName`, `versionCode`, and `createdAt >= intent.createdAt`.
- If 0 builds or >1 ambiguous builds match after bounded polling, halt in **`RECONCILIATION_REQUIRED`** — never auto-dispatch a second cloud build.

---

## 5. APK Verification Contract (`@launchflow/release-engine` — `DESIGN_PROPOSAL`)

```typescript
export interface VerifiedApkManifest {
  readonly localPath: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly zipMagicVerified: boolean;
  readonly androidManifestPresent: boolean;
  readonly expectedPackageName?: string | undefined;
  readonly verifiedAt: string;
}
```

1. **Download Limits:** Enforce configurable `maxBytes` (default `500 * 1024 * 1024` = 500 MiB) and streaming timeout during download over HTTPS with SSRF validation to a uniquely named `.tmp-<uuid>.apk` in LaunchFlow's state directory.
2. **APK/ZIP Structure & Metadata Checks:** Verify PKZIP magic header (`0x50 0x4B 0x03 0x04`), valid ZIP central directory, presence of `AndroidManifest.xml` (do **not** require `classes*.dex` universally), and expected `applicationId` + `versionCode` verification when inspectable.
3. **APK Signature Verification:** Invoke Android SDK `apksigner verify` (with `shell: false`) when `apksigner` is available on the host; record signature verification status in the manifest.
4. **Streaming SHA-256:** Compute SHA-256 incrementally while streaming/verifying the downloaded APK; compare against any EAS-provided checksum if available.
5. **Corrupted/Truncated Handling & Cleanup:** If `Content-Length` mismatches actual bytes, ZIP signature fails, `applicationId`/`versionCode` mismatches, or download aborts, unlink `.tmp-*.apk` in `finally` and fail closed with `APK_VERIFICATION_FAILED`.

---

## 6. GitHub Releases Contract (`@launchflow/github-adapter` — `DESIGN_PROPOSAL`)

Extend `GitHubClient` in `packages/github-adapter/src/github-client.ts`:

```typescript
export interface GitHubReleaseAsset {
  readonly id: number;
  readonly name: string;
  readonly size: number;
  readonly contentType: string;
  readonly browserDownloadUrl: string;
  readonly state: "uploaded" | "open";
}

export interface GitHubReleaseRecord {
  readonly id: number;
  readonly tagName: string;
  readonly name: string;
  readonly draft: boolean;
  readonly prerelease: boolean;
  readonly htmlUrl: string;
  readonly uploadUrl: string;
  readonly assets: readonly GitHubReleaseAsset[];
}

export interface CreateGitHubReleaseOptions {
  readonly owner: string;
  readonly repo: string;
  readonly tagName: string;
  readonly targetCommitish?: string | undefined;
  readonly name: string;
  readonly body: string;
  readonly draft?: boolean | undefined;
  readonly prerelease?: boolean | undefined;
}
```

### Methods & Idempotency Rules
1. `getReleaseByTag(owner, repo, tagName): Promise<GitHubReleaseRecord | null>` — `GET /repos/{owner}/{repo}/releases/tags/{tag}` (plus `GET /repos/{owner}/{repo}/releases` fallback for drafts).
2. `createRelease(options): Promise<GitHubReleaseRecord>` — `POST /repos/{owner}/{repo}/releases`. Creates as `draft: true` first (recommended) or checks `getReleaseByTag` on HTTP `422 already_exists` to reconcile idempotently.
3. `listReleaseAssets(owner, repo, releaseId): Promise<readonly GitHubReleaseAsset[]>` — `GET /repos/{owner}/{repo}/releases/{releaseId}/assets`.
4. `uploadReleaseAsset(options: { owner, repo, releaseId, assetName, filePath, contentType, expectedSha256 }): Promise<GitHubReleaseAsset>` — Checks `listReleaseAssets` first: if an existing asset matches `name`, `size`, and verified SHA-256 in `"uploaded"` state, returns it idempotently; if incomplete (`state !== "uploaded"`, e.g. `"starter"`/`"new"`) or size/checksum mismatches, rejects or deletes the broken asset (`DELETE /repos/{owner}/{repo}/releases/assets/{assetId}`) before re-uploading to `https://uploads.github.com/repos/{owner}/{repo}/releases/{releaseId}/assets?name=...`.
5. `verifyRelease(owner, repo, releaseId, expectedAssetName, expectedSize): Promise<GitHubReleaseRecord>` — Re-fetches release and confirms published state + asset size + `"uploaded"` state match.

---

## 7. Metadata Manager Contract (`@launchflow/metadata-manager` — `DESIGN_PROPOSAL`)

```typescript
export interface ReleaseDownloadMetadata {
  readonly schemaVersion: "1.0";
  readonly applicationId: string;
  readonly version: string;
  readonly versionCode: number;
  readonly tag: string;
  readonly apkAssetName: string;
  readonly apkUrl: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly releasedAt: string;
}
```

- **Strict Ordering:** Metadata synchronization **must** execute **only after** (1) APK verification, (2) GitHub Release publication, and (3) Release asset verification succeed. If GitHub publishing is disabled and no permanent artifact destination is configured, skip public metadata synchronization (never publish a temporary EAS artifact URL as a permanent download URL).
- **Atomic Persistence:** Writes staged JSON (`fsyncSync`) and publishes via M1.3 `atomicReplaceTarget` (never overwrites with partial JSON).

---

## 8. Final Android Workflow DAG (`@launchflow/lifecycle` — `DESIGN_PROPOSAL`)

15-step explicit-release-only DAG (`manualOnly: true`):
1. `android-prepare-release` (`internal-check`, `read-only`, `idempotent`)
2. `android-validate-eas-config` (`internal-check`, `read-only`, `idempotent`, deps: `["android-prepare-release"]`)
3. `android-verify-version-state` (`internal-check`, `read-only`, `idempotent`, deps: `["android-validate-eas-config"]`)
4. `android-create-release-plan` (`internal-check`, `read-only`, `idempotent`, deps: `["android-verify-version-state"]`)
5. `android-request-approval` (`internal-check`, `read-only`, `idempotent`, deps: `["android-create-release-plan"]`)
6. `android-persist-release-intent` (`local-file-mutation`, `local-write`, `conditionally-idempotent`, deps: `["android-request-approval"]`)
7. `android-bump-version` (`local-file-mutation`, `local-write`, `conditionally-idempotent`, deps: `["android-persist-release-intent"]`)
8. `android-eas-build-apk` (`provider-cli`, `external-actions`, `non-idempotent`, deps: `["android-bump-version"]`, env: `["EXPO_TOKEN"]`)
9. `android-download-apk` (`internal-check`, `read-only`, `idempotent`, deps: `["android-eas-build-apk"]`)
10. `android-verify-apk-checksum` (`internal-check`, `read-only`, `idempotent`, deps: `["android-download-apk"]`)
11. `android-create-github-release` (`github-release`, `external-actions`, `non-idempotent`, deps: `["android-verify-apk-checksum"]`, env: `["GITHUB_TOKEN"]`, conditional on `publishToGitHubReleases`)
12. `android-upload-release-assets` (`github-release`, `external-actions`, `conditionally-idempotent`, deps: `["android-create-github-release"]`, env: `["GITHUB_TOKEN"]`, conditional on `publishToGitHubReleases`)
13. `android-verify-github-release` (`internal-check`, `read-only`, `idempotent`, deps: `["android-upload-release-assets"]`, env: `["GITHUB_TOKEN"]`, conditional on `publishToGitHubReleases`)
14. `android-sync-metadata` (`local-file-mutation`, `local-write`, `idempotent`, deps: `["android-verify-github-release"]`, conditional on `syncReleaseMetadata && publishToGitHubReleases`)
15. `android-release-complete` (`internal-check`, `read-only`, `idempotent`, deps: `[last step]`)

Trigger remains strictly `triggerType: "explicit-release-only"`, `manualOnly: true`.

---

## 9. CLI Contract (`apps/cli` — `DESIGN_PROPOSAL`)

```text
launchflow release android [options]
  --bump <patch|minor|major>   Required for new release (unless --reconcile)
  --profile <profile>          EAS build profile (defaults to launchflow.yml android.buildProfile)
  --dry-run                    Simulate full DAG without local or external mutations
  --approve                    Issue/consume ReleaseApprovalToken after plan confirmation
  --reconcile                  Resume/reconcile an interrupted active-android-intent.json
  --json                       Emit structured JSON output
```

- **Validation:** Rejects missing `launchflow.yml` android config, invalid `--bump`, or combining `--bump` with `--reconcile`.
- **Gate 3 Behavior:** While Gate 3 is locked, `launchflow release android` without `--dry-run` fails closed with `EXTERNAL_ACTIONS_BLOCKED` at the `external-actions` boundary (and `--dry-run` simulates the full plan safely).

---

## 10. Test Strategy (`DESIGN_PROPOSAL`)

1. **Unit Tests:** SemVer/versionCode bumps, `ReleaseDownloadMetadata` Zod validation, `ReleaseApprovalToken` HMAC/expiry/replay/binding checks, DAG topological order (`android-sync-metadata` after `android-publish-github-release`).
2. **Mock Transport Tests:** Mocked `EasBuildClient` (`finished`, `errored`, 502/ambiguous timeout + `eas build:view` reconciliation), mocked `GitHubClient` (422 tag exists, partial `"open"` asset cleanup + re-upload, idempotent retry).
3. **Real Local NTFS Integration Tests:** Atomic `app.json`, `package.json`, and `release-metadata.json` updates via `atomicReplaceTarget`, real ZIP/APK SHA-256 verification, and pipeline lock + checkpoint + journal crash recovery.
4. **Gate 3 & Security Negative Tests:** Verify `EXTERNAL_ACTIONS_BLOCKED` cannot be bypassed by `ReleaseApprovalToken`, SSRF-blocked APK URLs are rejected, and `EXPO_TOKEN`/`GITHUB_TOKEN` are redacted.

---

## 11. Final Verdict

**`READY FOR M2 IMPLEMENTATION AUTHORIZATION`**

