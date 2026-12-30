# LaunchFlow — Provider Architecture Source Audit

**Document Status:** Read-Only Source Audit (`STRICT_READ_ONLY_DESIGN_MODE`)  
**Workspace:** `c:\Users\ankit\Downloads\project\launchflow`  
**Audit Date:** 2026-11-17  
**Governance:** M0 Approved | M1.1 Completed | M1.2 Design Only | M1.3+ NOT AUTHORIZED | Gate 3 STRICTLY LOCKED  

---

## 1. Evidence Classification Standard

Every finding in this audit is classified strictly as:
- **`SOURCE_VERIFIED`**: Directly observed in existing workspace source files with exact file path, symbol name, and line numbers.
- **`DOCUMENTED_BUT_NOT_SOURCE_VERIFIED`**: Referenced in existing architecture/audit docs, not independently verified in runtime code.
- **`DESIGN_PROPOSAL`**: Proposed integration architecture (not yet implemented).
- **`MISSING`**: Absent from the current codebase.
- **`UNKNOWN`**: Cannot be determined from static read-only inspection without execution.

---

## 2. Executive Answers to the 15 Core Architecture Questions

| # | Question | Source-Verified Answer | Primary Evidence | Classification |
| :--- | :--- | :--- | :--- | :--- |
| **1** | **What is the existing authoritative provider contract?** | There are **two** distinct authoritative contracts by lifecycle domain: `WebDeploymentProvider` (runtime web deployment) and `SetupProviderAdapter` (Phase 2 setup & provisioning). | [`packages/providers/src/types.ts#L85-L97`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/types.ts#L85-L97), [`packages/core/src/index.ts#L1792-L1818`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/core/src/index.ts#L1792-L1818) | `SOURCE_VERIFIED` |
| **2** | **Does `LaunchFlowProvider` already exist?** | **No.** No interface or class named `LaunchFlowProvider` exists in the codebase. | `packages/core/src/index.ts`, `packages/providers/src/types.ts` | `MISSING` |
| **3** | **Does `WebDeploymentProvider` already exist?** | **Yes.** Defined in `@launchflow/providers` with 7 lifecycle methods (`prepare`, `validate`, `deploy`, `verify`, `cancel`, `rollback`, `status`). | [`packages/providers/src/types.ts#L85-L97`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/types.ts#L85-L97) | `SOURCE_VERIFIED` |
| **4** | **Does `SetupProviderAdapter` already exist?** | **Yes.** Defined in `@launchflow/core` and re-exported/validated via `isSetupProviderAdapter()` in `@launchflow/setup-engine`. | [`packages/core/src/index.ts#L1792-L1818`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/core/src/index.ts#L1792-L1818), [`packages/setup-engine/src/adapter-contract.ts#L60-L78`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/setup-engine/src/adapter-contract.ts#L60-L78) | `SOURCE_VERIFIED` |
| **5** | **What is the relationship between these interfaces?** | **Completely disconnected.** `SetupProviderAdapter` handles project discovery, config generation, and remote resource/secret provisioning (`apply`/`preview`). `WebDeploymentProvider` handles runtime deployment (`run`/`rollback`). They share no common base interface. | [`packages/core/src/index.ts#L1792-L1818`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/core/src/index.ts#L1792-L1818), [`packages/providers/src/types.ts#L85-L97`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/types.ts#L85-L97) | `SOURCE_VERIFIED` |
| **6** | **Are there existing provider registries?** | **Yes, for runtime web providers:** `WebProviderRegistry` (with singleton `defaultRegistry`). **No centralized registry for setup adapters:** `apps/cli/src/commands/apply.ts` uses an ad-hoc `Record<string, SetupProviderAdapter>` containing only `"mongodb-atlas"` by default. | [`packages/providers/src/provider-registry.ts#L10-L84`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/provider-registry.ts#L10-L84), [`apps/cli/src/commands/apply.ts#L55-L64`](file:///c:/Users/ankit/Downloads/project/launchflow/apps/cli/src/commands/apply.ts#L55-L64) | `SOURCE_VERIFIED` |
| **7** | **Are provider instances registered statically or dynamically?** | **Statically at module import time.** Importing `@launchflow/providers` immediately calls `registerDefaultWebProvider(new VercelDeploymentProvider())`. | [`packages/providers/src/index.ts#L24-L25`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/index.ts#L24-L25) | `SOURCE_VERIFIED` |
| **8** | **How are capabilities represented?** | Boolean capability structs: `WebProviderCapabilities` (4 booleans), `SetupProviderCapabilities` (6 booleans), and `DatabaseProviderCapabilities extends SetupProviderCapabilities` (adds engines, pooling, branching, etc.). | [`packages/core/src/index.ts#L1504-L1509`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/core/src/index.ts#L1504-L1509), [`packages/core/src/index.ts#L1671-L1678`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/core/src/index.ts#L1671-L1678), [`packages/core/src/database.ts#L65-L74`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/core/src/database.ts#L65-L74) | `SOURCE_VERIFIED` |
| **9** | **How are unsupported capabilities handled?** | Unregistered runtime providers throw `ProviderError("PROVIDER_NOT_REGISTERED")` in `WebProviderRegistry.resolve()`, or fall back to `ExternalActionGatedExecutor` (`EXTERNAL_ACTIONS_BLOCKED`) in `ProviderStepExecutor`. Unsupported rollback in CLI throws `ProviderError("PROVIDER_CAPABILITY_UNSUPPORTED")`. | [`packages/providers/src/provider-registry.ts#L30-L41`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/provider-registry.ts#L30-L41), [`packages/executor/src/executors/provider-step-executor.ts#L50-L52`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/executor/src/executors/provider-step-executor.ts#L50-L52), [`apps/cli/src/commands/rollback.ts#L128-L134`](file:///c:/Users/ankit/Downloads/project/launchflow/apps/cli/src/commands/rollback.ts#L128-L134) | `SOURCE_VERIFIED` |
| **10** | **How are provider errors normalized?** | Runtime deployment errors normalize to `ProviderError` (extending `LaunchFlowError`) with 16 typed `ProviderErrorCode` values. Setup adapters throw `LaunchFlowError` or adapter-specific subclasses (`GitHubApiError`, `NeonApiError`, `SupabaseApiError`, `AtlasApiError`). | [`packages/core/src/index.ts#L1599-L1635`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/core/src/index.ts#L1599-L1635) | `SOURCE_VERIFIED` |
| **11** | **How does Vercel runtime deployment work?** | `VercelDeploymentProvider` executes: `prepare()` → `validate()` → `deploy()` (validates `project.link` & local GitHub origin, persists `PreTriggerIntent`, single-attempt `createDeployment` POST, polls `getDeployment`, runs SSRF-pinned `verify()`, saves `DeploymentRecord` & audit event, clears intent). | [`packages/providers/src/vercel/vercel-provider.ts#L109-L831`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/vercel/vercel-provider.ts#L109-L831) | `SOURCE_VERIFIED` |
| **12** | **How does deployment approval work?** | HMAC-SHA256 signed `DeployApprovalToken` / `RollbackApprovalToken` stored/verified via `master.key`. `ProviderStepExecutor` calls `verifyDeploymentApprovalToken()` and atomically consumes it via `consumeDeploymentApprovalToken()` before calling `provider.deploy()`. | [`packages/providers/src/security/deployment-approval.ts#L108-L260`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/security/deployment-approval.ts#L108-L260), [`packages/executor/src/executors/provider-step-executor.ts#L95-L139`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/executor/src/executors/provider-step-executor.ts#L95-L139) | `SOURCE_VERIFIED` |
| **13** | **How does deployment intent recovery work?** | Before POST, `saveActivePreTriggerIntent()` writes `active-web-intent.json`. On definitive HTTP rejection (`400,401,403,404,422`), intent is cleared after audit persistence. On uncertain error/timeout/crash, intent remains; `--resume` runs `reconcileVercelDeploymentIntent()` (5-point identity check); `--reconcile-attach` / `--reconcile-abort` / `--force-abandon-intent` resolve ambiguity. | [`packages/providers/src/vercel/vercel-provider.ts#L87-L104`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/vercel/vercel-provider.ts#L87-L104), [`packages/providers/src/vercel/reconciliation.ts#L24-L149`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/vercel/reconciliation.ts#L24-L149), [`apps/cli/src/commands/lifecycle-commands.ts#L272-L447`](file:///c:/Users/ankit/Downloads/project/launchflow/apps/cli/src/commands/lifecycle-commands.ts#L272-L447) | `SOURCE_VERIFIED` |
| **14** | **How does the Workflow Engine invoke provider operations?** | `executePipelinePlan()` traverses the DAG via `executeWorkflowStep()` → `StepExecutorRegistry` → `ProviderStepExecutor` (for `executorType === "provider-cli"`). `ProviderStepExecutor` parses `providerName` from `step.stepId` (`web-deploy-<provider>`) and dispatches to `WebProviderRegistry`. | [`packages/workflow-engine/src/runtime/pipeline-runner.ts#L15-L68`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/workflow-engine/src/runtime/pipeline-runner.ts#L15-L68), [`packages/executor/src/executors/provider-step-executor.ts#L23-L54`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/executor/src/executors/provider-step-executor.ts#L23-L54) | `SOURCE_VERIFIED` |
| **15** | **Which components are duplicated, disconnected, or unnecessarily coupled?** | (a) `lifecycle-commands.ts` hardcodes `resolveWebProvider("vercel") as VercelDeploymentProvider`; (b) `rollback.ts` hardcodes `config.web.provider !== "vercel"`; (c) `ProviderStepExecutor` infers provider name by string-splitting `step.stepId` (`web-deploy-`); (d) `deployment-store.ts` duplicates unsafe `atomicWriteJson` instead of using a unified atomic file replacement module; (e) `createDefaultCliAdapters()` in `apply.ts` only registers `mongodb-atlas` by default. | [`apps/cli/src/commands/lifecycle-commands.ts#L273`](file:///c:/Users/ankit/Downloads/project/launchflow/apps/cli/src/commands/lifecycle-commands.ts#L273), [`apps/cli/src/commands/rollback.ts#L127`](file:///c:/Users/ankit/Downloads/project/launchflow/apps/cli/src/commands/rollback.ts#L127), [`packages/providers/src/security/deployment-store.ts#L73-L97`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/security/deployment-store.ts#L73-L97) | `SOURCE_VERIFIED` |

---

## 3. Complete Existing Provider & Adapter Inventory

### A. Provider Core (`packages/providers/`) — `SOURCE_VERIFIED`

| File | Key Exports / Symbols | Responsibility |
| :--- | :--- | :--- |
| [`packages/providers/src/index.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/index.ts) | Re-exports + `registerDefaultWebProvider(new VercelDeploymentProvider())` | Entry point; auto-registers Vercel at import time (Line 25). |
| [`packages/providers/src/types.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/types.ts) | `WebDeploymentProvider`, `ProviderContext`, `PrepareResult`, `ValidationResult`, `VerificationResult`, `CancellationResult`, `StatusResult` | Universal 7-method runtime web deployment contract. |
| [`packages/providers/src/provider-registry.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/provider-registry.ts) | `WebProviderRegistry`, `getDefaultProviderRegistry`, `registerDefaultWebProvider`, `resolveWebProvider`, `hasWebProvider` | Singleton registry keyed by `WebProvider`. |
| [`packages/providers/src/security/deployment-approval.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/security/deployment-approval.ts) | `issueDeployApprovalToken`, `issueRollbackApprovalToken`, `verifyDeploymentApprovalToken`, `consumeDeploymentApprovalToken`, `loadOrCreateMasterKey` | HMAC-SHA256 approval token issuance, verification, and single-use consumption. |
| [`packages/providers/src/security/deployment-store.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/security/deployment-store.ts) | `saveActivePreTriggerIntent`, `getActivePreTriggerIntent`, `clearActivePreTriggerIntent`, `saveDeploymentRecord`, `recordDeploymentAuditEvent` | Persistence of pre-trigger intents, deployment history, and audit trail. |
| [`packages/providers/src/security/ssrf-verifier.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/security/ssrf-verifier.ts) | `validateHostname` | SSRF hostname validation prior to health checks/aliasing. |
| [`packages/providers/src/security/pinned-dispatcher.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/security/pinned-dispatcher.ts) | `executePinnedHealthCheck` | DNS-pinned HTTPS health check verification. |
| [`packages/providers/src/vercel/vercel-provider.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/vercel/vercel-provider.ts) | `VercelDeploymentProvider`, `isDefinitiveRejection`, `parseGitHubOwnerRepo`, `detectLocalGitHubRepo` | Reference `WebDeploymentProvider` implementation for Vercel. |
| [`packages/providers/src/vercel/vercel-client.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/vercel/vercel-client.ts) | `VercelRestClient` | Low-level Vercel REST client with secret redaction. |
| [`packages/providers/src/vercel/reconciliation.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/vercel/reconciliation.ts) | `reconcileVercelDeploymentIntent`, `verifyDeploymentIdentity` | Bounded polling & 5-point identity verification for interrupted deploys. |

### B. Existing Phase 2 Setup Adapters (`packages/*-adapter/`) — `SOURCE_VERIFIED`

All 8 existing adapters implement `SetupProviderAdapter` from `@launchflow/core`:

| Package | Class & Line | `id` | `category` | Capabilities Declared | Runtime Deployment Implemented? |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `packages/github-adapter` | `GitHubSetupAdapter` (`src/github-adapter.ts#L72`) | `"github"` | `"git-scm"` | `SetupProviderCapabilities` | No (Setup/SCM only) |
| `packages/vercel-adapter` | `VercelSetupAdapter` (`src/vercel-adapter.ts#L95`) | `"vercel"` | `"frontend-hosting"` | `SetupProviderCapabilities` (all 6 true) | Separate (`VercelDeploymentProvider` in `packages/providers`) |
| `packages/netlify-adapter` | `NetlifySetupAdapter` (`src/netlify-adapter.ts#L116`) | `"netlify"` | `"frontend-hosting"` | `SetupProviderCapabilities` (all 6 true) | **No** (`WebDeploymentProvider` missing) |
| `packages/railway-adapter` | `RailwaySetupAdapter` (`src/railway-adapter.ts#L101`) | `"railway"` | `"backend-hosting"` / `"fullstack-hosting"` | `SetupProviderCapabilities` | **No** (`WebDeploymentProvider` missing) |
| `packages/render-adapter` | `RenderSetupAdapter` (`src/render-adapter.ts#L102`) | `"render"` | `"backend-hosting"` / `"fullstack-hosting"` | `SetupProviderCapabilities` | **No** (`WebDeploymentProvider` missing) |
| `packages/neon-adapter` | `NeonSetupAdapter` (`src/neon-adapter.ts#L74`) | `"neon"` | `"database"` | `DatabaseProviderCapabilities` (`supportsRemoteUnlink: false`) | N/A (Database) |
| `packages/supabase-adapter` | `SupabaseSetupAdapter` (`src/supabase-adapter.ts#L127`) | `"supabase"` | `"database"` | `DatabaseProviderCapabilities` | N/A (Database) |
| `packages/mongodb-atlas-adapter` | `MongoDbAtlasSetupAdapter` (`src/mongodb-atlas-adapter.ts#L133`) | `"mongodb-atlas"` | `"database"` | `DatabaseProviderCapabilities` | N/A (Database) |

### C. Mobile / Android Release Automation (`packages/release-engine/` & `packages/lifecycle/`) — `SOURCE_VERIFIED`

- `packages/release-engine/src/index.ts#L5-L6`: Placeholder (`IMPLEMENTED = false as const`).
- `packages/lifecycle/src/android-pipeline-steps.ts#L30-L179`: Declarative step builder `buildAndroidWorkflowSteps()` strictly separated from Web pipeline steps (`buildWebWorkflowSteps()`).
- `packages/executor/src/executors/provider-step-executor.ts#L38-L40`: Explicitly routes `step.pipelineId !== "web"` to `ExternalActionGatedExecutor`, keeping Android EAS builds and GitHub Releases strictly blocked under Gate 3.

---

## 4. Vercel Runtime Deployment Trace (`SOURCE_VERIFIED`)

1. **Initialization & Registry:** `packages/providers/src/index.ts#L25` instantiates `new VercelDeploymentProvider()` and calls `registerDefaultWebProvider(...)`.
2. **CLI/Executor Entry:** `ProviderStepExecutor.execute()` (`packages/executor/src/executors/provider-step-executor.ts#L54`) resolves `"vercel"` from `WebProviderRegistry`.
3. **Approval Gate:** `verifyDeploymentApprovalToken()` validates HMAC-SHA256 signature, expiry, workspace root, provider, operation (`"deploy"`), environment, branch, commit SHA, and artifact hash; `consumeDeploymentApprovalToken()` marks the token single-use (`provider-step-executor.ts#L123-L139`).
4. **Workspace & Credential Validation:** `VercelDeploymentProvider.deploy()` (`vercel-provider.ts#L219-L308`) creates `VercelRestClient` (rejecting `VERCEL_OIDC_TOKEN` in favor of `VERCEL_TOKEN`), fetches `client.getProject(projectId)`, validates `project.link.type === "github"` and `repoId`, and verifies local git remote origin matches `project.link.org/repo` to prevent cross-repo deploy spoofing.
5. **Pre-Trigger Intent Persistence:** `saveActivePreTriggerIntent()` writes `active-web-intent.json` with SHA-256 `canonicalRequestFingerprint` (`vercel-provider.ts#L311-L331`).
6. **Single-Attempt Dispatch:** `client.createDeployment(...)` submits the POST request with `meta.launchflowIntentId`, `meta.launchflowRequestFingerprint`, `meta.githubCommitSha`, and `meta.githubRepoId` (`vercel-provider.ts#L336-L355`).
7. **Rejection vs Uncertain Handling:** If HTTP status is in `DEFINITIVE_REJECTION_STATUS_CODES` (`400, 401, 403, 404, 422`), an audit event is persisted and `clearActivePreTriggerIntent()` is called (`vercel-provider.ts#L357-L395`). For `408, 409, 429, 5xx` or network drops, the intent remains active on disk for reconciliation.
8. **Polling & Health Verification:** Polls `client.getDeployment()` until `READY` / `ERROR` / `CANCELED` (`vercel-provider.ts#L406-L424`), then runs `executePinnedHealthCheck()` (`vercel-provider.ts#L482, 588-591`) for SSRF-safe HTTP 2xx verification.
9. **Record Persistence & Cleanup:** Calls `saveDeploymentRecord()`, `recordDeploymentAuditEvent()`, and `clearActivePreTriggerIntent()` (`vercel-provider.ts#L519-L555`).

