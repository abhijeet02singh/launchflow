# LaunchFlow M2 — Android Release Automation Readiness Audit

**Audit Date:** 2026-11-17  
**Mode:** `STRICT_READ_ONLY_AUDIT` (Zero code, dependency, config, or Git mutations)  
**Baseline:** M0 Approved Architecture + M1.3 Accepted Implementation (`1058/1058` tests passing on Windows NTFS)  
**Governance:** Gate 3 STRICTLY LOCKED (`EXTERNAL_ACTIONS_BLOCKED`)  
**Final Verdict:** **`READY FOR M2 IMPLEMENTATION PLANNING`**

---

## 1. Executive Summary

This audit evaluates LaunchFlow's readiness to design and implement **Milestone M2 (Android Release Automation)** across the target lifecycle:

`ANALYZE → PLAN → APPROVE → EXECUTE → VERIFY → RECOVER`

**Key Conclusion:** LaunchFlow's core infrastructure—M1.3 atomic NTFS file replacement (`atomicReplaceTarget`), `FILETIME` process identity, protected `master.key` DACLs, DAG execution engine, execution journal, checkpoint store, pipeline locking, Expo/EAS project detection, and Gate 3 permission enforcement—is **ready and reusable**. The Android-specific execution layers (`@launchflow/versioning`, `@launchflow/release-engine`, `@launchflow/metadata-manager`, GitHub Releases API in `@launchflow/github-adapter`, and `executeReleaseCommand` in `apps/cli`) are **unimplemented scaffolds**, and their contracts/security boundaries should be designed before M2 implementation begins.

---

## 2. Verified Source Inventory (`SOURCE_VERIFIED`)

### 2.1 CLI Commands & Release Scaffolds
- [`apps/cli/src/index.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/apps/cli/src/index.ts): Registers `executeReleaseCommand` from [`lifecycle-commands.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/apps/cli/src/commands/lifecycle-commands.ts#L732-L752).
- [`executeReleaseCommand`](file:///c:/Users/ankit/Downloads/project/launchflow/apps/cli/src/commands/lifecycle-commands.ts#L732-L752): Returns `{ success: true, command: "release", permissionLevel: "read-only", implemented: false, phase: "Phase 1 (CLI Scaffold)" }` and logs that Android production releases never run on `git push` and always require explicit approval.
- [`executePlanCommand`](file:///c:/Users/ankit/Downloads/project/launchflow/apps/cli/src/commands/lifecycle-commands.ts#L89-L150): Already plans `android` and `both` targets in read-only mode via `createWorkspaceExecutionPlans`.

### 2.2 Expo / React Native Detection & Config Analysis
- [`detectDeploymentConfigs`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/detector/src/deployment-config-detector.ts#L38-L190):
  - Detects `app.json`, `app.config.ts/js/mjs`, `eas.json`, and Android Gradle files (`build.gradle`, `gradlew`).
  - Extracts `appName`, `expoVersion` (`expo.version`), `androidPackage` (`expo.android.package`), `expoVersionCode` (`expo.android.versionCode`), and sorted `easProfiles` from `eas.json`.
  - Emits structured warnings (`MALFORMED_APP_JSON`, `MALFORMED_EAS_JSON`, `FILE_READ_PERMISSION_DENIED`).
- [`discoverComponents`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/detector/src/component-scanner.ts#L47-L355):
  - Classifies `expo` vs `android-gradle`, avoiding false standalone `android/` detection inside Expo/React Native projects.
- [`AndroidSetupPipelinePlanSchema`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/config/src/index.ts#L77-L105):
  - Enforces `pipelineId: "android"`, `triggerType: "explicit-release-only"`, `provider: "eas"` (rejects unimplemented `gradle`/`custom`), `artifactType: "apk"`, `buildProfile`, `applicationId`, `versionName`, `versionCode`, `publishToGitHubReleases`, and `syncReleaseMetadata`.

### 2.3 Version Management & SemVer
- [`packages/versioning/src/index.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/versioning/src/index.ts): Placeholder only (`IMPLEMENTED = false`).
- [`packages/core/src/index.ts#L73-L74`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/core/src/index.ts#L73-L74): Defines `RELEASE_BUMP_TYPES = ["patch", "minor", "major"]` and `ReleaseBumpType`.
- **Gap:** No SemVer parser/validator/incrementer, no `versionCode` monotonicity check/bump, and no atomic writer for `package.json` / `app.json`.

### 2.4 Approval Tokens, Plan Hashes & Gate 3 Boundaries
- [`packages/providers/src/security/deployment-approval.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/security/deployment-approval.ts):
  - Provides HMAC-SHA256 signed `DeployApprovalToken` and `RollbackApprovalToken` using `master.key` (now protected by M1.3 NTFS User + SYSTEM DACL).
  - **Gap:** Tokens are scoped to `WebProvider` (`"vercel" | "netlify" | ...`). No `ReleaseApprovalToken` exists for Android/EAS/GitHub Release operations.
- [`packages/permissions/src/approval-engine.ts#L16-L24`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/permissions/src/approval-engine.ts#L16-L24):
  - `assertPermissionAllowed` strictly blocks `"external-actions"` with `"EXTERNAL_ACTIONS_BLOCKED"`.
- [`packages/executor/src/executors/external-action-gated-executor.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/executor/src/executors/external-action-gated-executor.ts):
  - Blocks all `"external-actions"` steps (`github-release`, `git-operation`, and Android `provider-cli`) with `EXTERNAL_ACTIONS_BLOCKED` unless `dryRun: true`.
- [`packages/executor/src/executors/provider-step-executor.ts#L37-L40`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/executor/src/executors/provider-step-executor.ts#L37-L40):
  - Explicitly routes `step.pipelineId !== "web"` to `ExternalActionGatedExecutor`.

### 2.5 Workflow Engine, DAG, Journal, Checkpoints & Locking
- [`packages/lifecycle/src/android-pipeline-steps.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/lifecycle/src/android-pipeline-steps.ts):
  - `buildAndroidWorkflowSteps` already defines the 7-step Android DAG:
    1. `android-prepare-release` (`internal-check`, `read-only`)
    2. `android-validate-eas-config` (`internal-check`, `read-only`, inputs: `app.json`, `eas.json`)
    3. `android-verify-version-state` (`internal-check`, `read-only`)
    4. `android-sync-metadata` (`local-file-mutation`, `local-write`, optional if `syncReleaseMetadata`)
    5. `android-eas-build-apk` (`provider-cli`, `external-actions`, `non-idempotent`, `eas build --platform android --profile <profile> --non-interactive --wait`, env: `EXPO_TOKEN`)
    6. `android-verify-apk-checksum` (`internal-check`, `read-only`, outputs: `android.apk.sha256`)
    7. `android-publish-github-release` (`github-release`, `external-actions`, `non-idempotent`, env: `GITHUB_TOKEN`, optional if `publishToGitHubReleases`)
- [`packages/workflow-engine/src/plan-engine.ts#L184-L198`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/workflow-engine/src/plan-engine.ts#L184-L198):
  - `createAndroidExecutionPlan` builds a deterministic `WorkflowExecutionPlan` with `triggerType: "explicit-release-only"`, `manualOnly: true`, and canonical `planHash`.
- **M1.3 Hardened Runtime:** `acquirePipelineLock` (`FILETIME` + atomic `lease.json`), `CheckpointStore` (atomic `latest.json` + immutable `gen-*.json`), `ExecutionJournal`, and `analyzePipelineRecovery` are ready for reuse.

### 2.6 Process Executor & Secret Handling
- [`packages/executor/src/process-runner.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/executor/src/process-runner.ts):
  - Enforces `shell: false`, Windows companion resolution (`pnpm`, `npm`, `npx`, `yarn`, Corepack), Gate 3 remote package execution guard (`EXTERNAL_ACTIONS_BLOCKED`), bounded async cancellation, and `StreamingSecretRedactor` on stdout/stderr.
- [`packages/executor/src/environment-manager.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/executor/src/environment-manager.ts):
  - Whitelists safe system env vars and injects step-declared `requiredEnvVarNames` (`EXPO_TOKEN`, `GITHUB_TOKEN`) while registering them for redaction.

### 2.7 GitHub Adapter Capabilities
- [`packages/github-adapter/src/github-client.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/github-adapter/src/github-client.ts):
  - Implements authenticated user, repo discovery/creation, and GitHub Actions public key/secret upload.
  - **Gap:** Zero GitHub Releases API support (no `createRelease`, `getReleaseByTag`, `uploadReleaseAsset`, `listReleaseAssets`, or `uploads.github.com` binary upload transport).

### 2.8 Metadata Manager & Release Engine
- [`packages/metadata-manager/src/index.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/metadata-manager/src/index.ts): Placeholder only (`IMPLEMENTED = false`).
- [`packages/release-engine/src/index.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/release-engine/src/index.ts): Placeholder only (`IMPLEMENTED = false`).

---

## 3. Reusable vs. Missing Components Summary

| Component | Status | Notes |
| :--- | :--- | :--- |
| M1.3 `atomicReplaceTarget` & Win32 DACL/FILETIME | **REUSABLE** | Ready for atomic `package.json`, `app.json`, `release-metadata.json`, and release intent/record persistence. |
| Workflow Engine (`plan-engine`, `pipeline-runner`, `locks`, `checkpoints`, `journal`) | **REUSABLE** | Android DAG & `explicit-release-only` trigger already modeled. |
| Detector (`detectDeploymentConfigs`, `discoverComponents`) | **REUSABLE** | Reads `app.json` and `eas.json` profiles; needs `app.config.*` dynamic warning/handling if `app.json` absent. |
| Process Runner & `StreamingSecretRedactor` | **REUSABLE** | Supports `shell: false`, secret redaction, bounded cancellation; `eas.cmd` Windows companion resolution needs verification/addition. |
| `@launchflow/versioning` | **MISSING** | SemVer bump, `versionCode` bump, `package.json`/`app.json` atomic updates. |
| `@launchflow/release-engine` | **MISSING** | Release plan builder, `ReleaseApprovalToken`, EAS build runner/JSON parser, APK download/verification/SHA-256, release intent/recovery. |
| `@launchflow/github-adapter` Releases API | **MISSING** | Tag check/create release, idempotent asset upload (`uploads.github.com`), release verification. |
| `@launchflow/metadata-manager` | **MISSING** | Landing-page release metadata schema & atomic file sync. |
| `LocalFileMutationStepExecutor` & Android `ProviderStepExecutor` / `GitHubReleaseStepExecutor` | **MISSING** | Currently stubs/gated. |
| CLI `executeReleaseCommand` | **MISSING** | Currently Phase 1 scaffold (`implemented: false`). |

---

## 4. Security & Governance Risks

1. **Gate 3 Unlock Risk:** M2 requires `external-actions` (EAS build trigger + GitHub Release creation/upload). Gate 3 must remain locked until explicit M2 design approval, and even then must require a cryptographic `ReleaseApprovalToken` bound to `planHash`, `versionName`, `versionCode`, `easProfile`, `targetRepo`, and `artifactSha256` (or two-stage token/intent).
2. **Non-Idempotent External Mutations (`eas build` & `github-release`):** Re-running a failed `eas build` or `github-release` without a pre-trigger intent record (`PreTriggerIntent` pattern used in Vercel M1) risks duplicate EAS builds, duplicate GitHub Releases/tags, or partial asset uploads.
3. **Artifact Integrity & SSRF:** Downloading the built APK from EAS artifact URLs must enforce HTTPS, SSRF protection (reusing `@launchflow/providers`'s `ssrf-verifier` / `pinned-dispatcher`), size limits, ZIP/APK magic-byte & Android package/versionCode verification (if inspectable), and SHA-256 verification before GitHub Release upload.
4. **Windows `eas.cmd` Execution:** `resolveWindowsInvocation` in `process-runner.ts` currently allowlists `pnpm`, `npm`, `npx`, `yarn`. Invoking `eas` on Windows (`eas.cmd`) will fail with `Unsupported Windows batch executable` unless `eas-cli` companion JS resolution (or `npx --no-install` / verified `eas.cjs` entry) is explicitly designed and allowlisted.
5. **Secret Exposure:** `EXPO_TOKEN` and `GITHUB_TOKEN` must flow exclusively through `buildProcessEnvironment` / `StreamingSecretRedactor` and never be written into `WorkflowExecutionPlan`, `ReleaseRecord`, `release-metadata.json`, or GitHub Release notes.

---

## 5. Final Verdict

**`READY FOR M2 IMPLEMENTATION PLANNING`**

All M0/M1 prerequisites—including M1.3 Windows NTFS reliability, DACL protection, `FILETIME` process identity, DAG planning, locking, and Gate 3 boundaries—are verified and sound. M2 can proceed directly to formal technical design and gap remediation planning without architectural or governance blockers.

