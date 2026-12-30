# LaunchFlow — Milestone M0: Deliverable 04
## Workflow and Data-Flow Audit

**Audit Target:** Local workspace `C:\Users\ankit\Downloads\project\launchflow`  
**Audit Date:** 2026-11-11  
**Audit Boundary:** Strictly Read-Only  
**Gate 3 Status:** STRICTLY LOCKED  

---

### 1. Introduction

This document traces actual, verified code execution paths and data flows across the LaunchFlow codebase. Every scenario is backed by explicit source file paths, class/function names, and line ranges. Where an execution path terminates prematurely at a stub, gate, or missing adapter, the exact stopping boundary is documented.

---

### 2. Scenario Audits

#### Scenario A: Project Analysis
```text
Repository Files ──► FileScanner ──► Framework / Database / Git Scanners ──► Intelligence Synthesizer ──► ProjectAnalysis ──► Setup Plan
```
1. **Entry Point:** `launchflow analyze [dir]` or `launchflow report [dir]` (`apps/cli/src/commands/analyze.ts#L14-L80`).
2. **Scanner Invocation:** Calls `analyzeProject(targetDir)` in `packages/detector/src/index.ts#L125-L188`.
3. **Execution Steps:**
   - `file-scanner.ts`: Recursively lists project files while ignoring `.git`, `node_modules`, `dist`, `.launchflow`.
   - `framework-language-detector.ts`: Examines root and subproject `package.json` dependencies and source files for framework markers (`next`, `vite`, `react`, `react-native`, `expo`, `express`, `nestjs`, `fastify`).
   - `database-detector.ts`: Inspects dependencies and schemas for ORMs (Prisma, Drizzle, Mongoose, TypeORM) and drivers (`pg`, `mongodb`, `mysql2`, `@supabase/supabase-js`, `@neondatabase/serverless`).
   - `git-detector.ts`: Reads `.git/config` and `.git/HEAD` or queries `git` CLI to resolve current branch and remote GitHub repository.
   - `deployment-config-detector.ts`: Checks for existing `vercel.json`, `netlify.toml`, `railway.json`, `render.yaml`, `Dockerfile`, `eas.json`, `app.json`.
   - `readiness-evaluator.ts`: Checks whether package scripts (`lint`, `test`, `typecheck`, `build`) exist in `package.json`.
   - `intelligence-synthesizer.ts`: Aggregates all detected elements into a strongly-typed `ProjectAnalysis` object (`category`, `primaryFramework`, `readiness`).
4. **Planning Output:** In `apps/cli/src/commands/init.ts` and `packages/setup-engine/src/setup-wizard.ts`, the `ProjectAnalysis` is passed to `buildWebPipelinePlan` and `buildAndroidPipelinePlan` in `packages/setup-engine/src/plan-builder.ts` to produce a `SetupPlan`.
5. **Verdict:** **100% COMPLETE & VERIFIED IN SOURCE CODE**.

---

#### Scenario B: Approved Configuration Changes
```text
SetupPlan ──► ConfigGenerator ──► DiffEngine Preview ──► Single-Use Approval Token ──► SnapshotManager Apply ──► Immutable Snapshot ──► Revert
```
1. **Plan & Diff Generation:**
   - User runs `launchflow preview` (`apps/cli/src/commands/preview.ts`) or `launchflow apply` (`apps/cli/src/commands/apply.ts`).
   - `generateConfigBundleFromPlan()` in `packages/config/src/config-generator.ts` generates configuration files (`launchflow.yml`, GitHub Actions workflows, hosting configs) in memory.
   - `buildApplyDiffPreview()` in `packages/diff-engine/src/preview-builder.ts` reads existing disk state, compares file content and SHA-256 hashes, and produces `WorkspaceDiffPreview` with unified diffs.
2. **Approval Verification:**
   - `issueSingleUseApprovalToken()` in `packages/permissions/src/approval-engine.ts` calculates a cryptographic SHA-256 `planHash` over the proposed file changes.
   - User grants approval via interactive prompt or `--approve` flag.
3. **Atomic Application & Snapshot Creation:**
   - `applyApprovedChanges()` in `packages/snapshot-manager/src/apply-engine.ts` verifies the approval token, checks that no concurrent disk changes occurred, writes files, and saves an immutable snapshot record in `.launchflow/snapshots/<snapshotId>.json`.
   - Appends an audit event to `.launchflow/history.jsonl`.
   - On error, `rollbackFromJournal()` rolls back any modified files.
4. **Revert Flow:**
   - User runs `launchflow revert [snapshotId]` (`apps/cli/src/commands/revert.ts`).
   - `loadVerifiedSnapshotRecord()` in `packages/snapshot-manager/src/state-store.ts` loads the snapshot.
   - `buildRevertDiffPreview()` in `packages/diff-engine/src/preview-builder.ts` checks for conflicts.
   - User approves revert (`--approve` or interactive prompt).
   - `revertSnapshot()` in `packages/snapshot-manager/src/revert-engine.ts` restores prior file contents.
5. **Verdict:** **100% COMPLETE & VERIFIED IN SOURCE CODE**.

---

#### Scenario C: Web Deployment Flow
```text
launchflow run web ──► Lock Manager ──► Validation & Build Steps ──► Deployment Approval ──► Pre-Trigger Intent ──► Vercel API Deploy ──► Pinned SSRF-Safe Health Check ──► Complete Record
```
1. **Trigger & Planning:**
   - User runs `launchflow run web` (`apps/cli/src/commands/lifecycle-commands.ts#L247-L580`).
   - Reads `launchflow.yml` and creates DAG execution plan via `createWorkspaceExecutionPlans()` (`packages/workflow-engine/src/plan-engine.ts`).
2. **Mutual Exclusion Locking:**
   - `acquirePipelineLock()` in `packages/workflow-engine/src/locks/lock-manager.ts` creates `pipeline-web.lock` with `lease.json` and begins heartbeat extension.
3. **Validation & Build Execution:**
   - `executePipelinePlan()` in `packages/workflow-engine/src/runtime/pipeline-runner.ts` iterates through DAG steps in topological order.
   - Validation steps (`internal-check` or `package-script` for lint, typecheck, test, build) execute via `packages/executor/src/executors/package-script-executor.ts`.
   - Child process execution requires `ProcessApprovalToken` (`--approve-process` or interactive).
4. **Deployment Approval Check:**
   - Reaching step `web-deploy-vercel`, `ProviderStepExecutor` (`packages/executor/src/executors/provider-step-executor.ts#L94-L140`) checks for a valid `DeployApprovalToken`.
   - In production (`--production`), a cryptographically HMAC-signed `DeployApprovalToken` must be provided via `--approval-token`. For preview, `--approve-deploy` or `--approve-process` generates a preview token.
   - `verifyDeploymentApprovalToken()` verifies the HMAC signature and consumes the token to prevent replay attacks.
5. **Deployment Execution:**
   - Passes execution to `VercelDeploymentProvider.deploy()` in `packages/providers/src/vercel/vercel-provider.ts`.
   - Saves active intent to `.launchflow/launchflow-<hash>/deployments/active-pretrigger-intent.json`.
   - Calls Vercel REST API (`/v13/deployments`) via `VercelRestClient`.
   - Polls deployment ready state until `READY` or `ERROR`.
6. **Verification & Audit:**
   - Runs `VercelDeploymentProvider.verify()` with DNS-pinned SSRF validation (`packages/providers/src/security/pinned-dispatcher.ts`).
   - Clears pre-trigger intent and saves deployment record in `deployments.jsonl`.
7. **Rollback (if needed):**
   - User runs `launchflow rollback web --target-deployment <id> --approve` (`apps/cli/src/commands/rollback.ts`).
   - `VercelDeploymentProvider.rollback()` restores the alias on Vercel.
8. **Stopping Boundary for Non-Vercel Providers:**
   - If provider is Netlify, Railway, or Render, `hasWebProvider()` in `packages/providers/src/provider-registry.ts` returns `false`.
   - Execution falls back to `ExternalActionGatedExecutor` (`packages/executor/src/executors/external-action-gated-executor.ts#L45-L50`), which **THROWS** `EXTERNAL_ACTIONS_BLOCKED` in real mode.
9. **Verdict:** **VERCEL FLOW IS 100% COMPLETE. OTHER WEB PROVIDERS ARE BLOCKED / MISSING RUNTIME ADAPTERS**.

---

#### Scenario D: Android Release Flow
```text
launchflow release OR launchflow run android ──► Lifecycle Steps ──► [STOPPING BOUNDARY]
```
1. **Trigger via CLI `release` Command:**
   - User runs `launchflow release` (`apps/cli/src/commands/lifecycle-commands.ts#L732-L752`).
   - **EXACT CODE REFERENCE:**
     ```ts
     logger.warn("[Pending Phase 5+] Release lifecycle engine (semver, changelog, Android EAS build, SHA-256 checksum, GitHub Release upload, and metadata sync) is scheduled for upcoming phases.");
     return {
       success: true,
       command: "release",
       implemented: false,
       phase: "Phase 1 (CLI Scaffold)"
     };
     ```
   - **STOPPING BOUNDARY:** Command is an explicit stub returning `implemented: false`.
2. **Trigger via CLI `run android` Command:**
   - User runs `launchflow run android` (`apps/cli/src/commands/lifecycle-commands.ts#L247`).
   - DAG builder builds Android steps from `packages/lifecycle/src/android-pipeline-steps.ts`:
     - `android-prepare-release` (internal-check)
     - `android-validate-eas-config` (internal-check)
     - `android-verify-version-state` (internal-check)
     - `android-eas-build-apk` (provider-cli, permission: external-actions)
     - `android-verify-apk-checksum` (internal-check)
     - `android-publish-github-release` (github-release, permission: external-actions)
   - When reaching `android-eas-build-apk`:
     - In `packages/executor/src/executors/provider-step-executor.ts#L38-L40`:
       ```ts
       if (step.pipelineId !== "web") {
         return await this.fallbackGated.execute(step, context);
       }
       ```
     - Delegates to `ExternalActionGatedExecutor` (`packages/executor/src/executors/external-action-gated-executor.ts#L45-L50`):
       ```ts
       throw new LaunchFlowError(
         `Step "${step.stepId}" requires "external-actions" permission (${step.executorType}), which is strictly blocked in Phase 5.2. External deployments, EAS builds, and GitHub releases are scheduled for Phase 6.`,
         "EXTERNAL_ACTIONS_BLOCKED"
       );
       ```
3. **Missing Subsystems for Android:**
   - EAS Build API / CLI wrapper: **MISSING**.
   - Semantic Versioning Engine (`@launchflow/versioning`): **STUB ONLY** (`IMPLEMENTED = false`).
   - Release Engine (`@launchflow/release-engine`): **STUB ONLY** (`IMPLEMENTED = false`).
   - Metadata Manager (`@launchflow/metadata-manager`): **STUB ONLY** (`IMPLEMENTED = false`).
   - GitHub Releases APK binary upload: **MISSING**.
   - Landing page download synchronization: **MISSING**.
4. **Verdict:** **SPECIFICATION-ONLY / DECLARATIVE STEP SCAFFOLD. ZERO RUNTIME EXECUTION IMPLEMENTED**.

---

#### Scenario E: Failure Recovery Flow
```text
Interrupted Run ──► launchflow run --resume ──► Reconcile Run State ──► Evaluate Idempotency ──► Resume Execution OR Halt Safely
```
1. **Trigger:** User runs `launchflow run --resume [runId]` (`apps/cli/src/commands/lifecycle-commands.ts#L271-L448`).
2. **Pre-Trigger Deployment Reconciliation:**
   - Checks if an active pre-trigger deployment intent exists in `.launchflow/launchflow-<hash>/deployments/active-pretrigger-intent.json`.
   - If found, `reconcileVercelDeploymentIntent()` in `packages/providers/src/vercel/reconciliation.ts` queries Vercel API with the intent's `requestFingerprint`.
   - If Vercel confirms the deployment succeeded remotely, attaches the deployment, saves `deployments.jsonl`, clears the active intent, and safely releases the lock.
   - If inconclusive, throws `REMOTE_DEPLOYMENT_RECONCILIATION_REQUIRED` requiring operator intervention (`--reconcile-attach` or `--reconcile-abort`).
3. **Pipeline DAG Recovery Evaluation:**
   - `analyzePipelineRecovery()` in `packages/workflow-engine/src/recovery/recovery-engine.ts` loads the latest checkpoint generation (`generation-<N>.json`) and replays journal events (`run-*.jsonl`).
   - Verifies that `planHash` matches the current plan.
   - Step decisions:
     - Steps with verified `status === "success"`: marked `reuse_verified_success` (cached result is injected; step is NOT re-executed).
     - In-flight or failed steps classified as `idempotent`: marked `rerun_idempotent` (automatically re-executed).
     - In-flight or failed steps classified as `conditionally-idempotent`: requires `--allow-conditional` flag.
     - In-flight or failed steps classified as `non-idempotent`: marked `abort_non_idempotent`, sets `canResume = false`, and blocks execution to protect against duplicate external side effects.
4. **Resume Execution:**
   - `executePipelinePlan()` resumes topological traversal from the first incomplete step using the reconciled state.
5. **Verdict:** **100% COMPLETE & VERIFIED IN SOURCE CODE**.

