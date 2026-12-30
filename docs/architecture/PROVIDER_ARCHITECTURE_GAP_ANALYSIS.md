# LaunchFlow — Provider Architecture Gap Analysis

**Document Status:** Gap Analysis & Roadmap (`STRICT_READ_ONLY_DESIGN_MODE`)  
**Workspace:** `c:\Users\ankit\Downloads\project\launchflow`  
**Date:** 2026-11-17  
**Governance:** M0 Approved | M1.1 Completed | M1.2 Design Only | M1.3+ NOT AUTHORIZED | Gate 3 STRICTLY LOCKED  

---

## 1. Existing vs. Missing Functionality Matrix

| Capability / Component | Current Status | Source Evidence | Gap Description |
| :--- | :--- | :--- | :--- |
| **Runtime Web Provider Contract (`WebDeploymentProvider`)** | `COMPLETE` | [`packages/providers/src/types.ts#L85-L97`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/types.ts#L85-L97) | Exists and works for Vercel. Needs capability-binding guard so `supportsRollback` cannot contradict implementation. |
| **Setup Provider Contract (`SetupProviderAdapter`)** | `COMPLETE` | [`packages/core/src/index.ts#L1792-L1818`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/core/src/index.ts#L1792-L1818) | Implemented across all 8 `*-adapter` packages. |
| **Common Provider Identity (`ProviderDescriptor`)** | `NOT IMPLEMENTED` | — | No shared identity metadata linking `SetupProviderAdapter` and `WebDeploymentProvider` for the same platform (e.g. Vercel). |
| **Vercel Runtime Deployment** | `COMPLETE` | [`packages/providers/src/vercel/vercel-provider.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/vercel/vercel-provider.ts) | Full deploy, poll, SSRF health check, rollback, cancel, and 5-point reconciliation implemented. |
| **Netlify / Railway / Render Runtime Deployment** | `NOT IMPLEMENTED` | [`packages/providers/src/index.ts#L25`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/index.ts#L25) | Only setup adapters exist; runtime `WebDeploymentProvider` adapters are missing, so `ProviderStepExecutor` falls back to `ExternalActionGatedExecutor`. |
| **Android / Expo Release Engine** | `NOT IMPLEMENTED` | [`packages/release-engine/src/index.ts#L6`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/release-engine/src/index.ts#L6) | `IMPLEMENTED = false`. Gated behind Gate 3. |
| **Generic CLI Reconciliation & Rollback** | `PARTIALLY COMPLETE` | [`apps/cli/src/commands/lifecycle-commands.ts#L273`](file:///c:/Users/ankit/Downloads/project/launchflow/apps/cli/src/commands/lifecycle-commands.ts#L273), [`apps/cli/src/commands/rollback.ts#L127`](file:///c:/Users/ankit/Downloads/project/launchflow/apps/cli/src/commands/rollback.ts#L127) | Hardcoded to `"vercel"` and `VercelDeploymentProvider` type-casts. |
| **Atomic State Persistence in Providers** | `PARTIALLY COMPLETE` | [`packages/providers/src/security/deployment-store.ts#L73-L97`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/security/deployment-store.ts#L73-L97) | `atomicWriteJson` uses unsafe `unlinkSync` + `renameSync` fallback on Windows instead of `ReplaceFileW` (covered by M1.3). |
| **Master Key DACL Protection on Windows** | `PARTIALLY COMPLETE` | [`packages/providers/src/security/deployment-approval.ts#L62-L65`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/security/deployment-approval.ts#L62-L65) | Uses POSIX `mode: 0o600`, ignored on Windows NTFS (covered by M1.3). |

---

## 2. Duplicate Responsibilities & Coupling Risks

1. **Duplicate Atomic File Write Logic:**
   - `packages/providers/src/security/deployment-store.ts#L73-L97` implements its own `atomicWriteJson()` with an unsafe `win32` `EPERM` `unlinkSync` + `renameSync` fallback, duplicating file-replacement concerns tracked in `packages/workflow-engine` and `packages/snapshot-manager`.
   - **Recommendation:** Route `deployment-store.ts` and `deployment-approval.ts` through the unified M1.3 `atomicReplaceTarget` utility once M1.3 is authorized.
2. **Tight Coupling to Vercel in CLI Commands:**
   - `apps/cli/src/commands/lifecycle-commands.ts#L273,302,392` casts `resolveWebProvider("vercel") as VercelDeploymentProvider` and calls `provider.createClient()`.
   - `apps/cli/src/commands/rollback.ts#L127-L137` rejects any `config.web.provider !== "vercel"`.
   - **Recommendation:** Define an optional `ReconcilableDeploymentProvider` capability interface on `WebDeploymentProvider` so CLI reconciliation dispatches via `config.web.provider` without casting to `VercelDeploymentProvider`.
3. **Fragile Step-to-Provider Mapping in `ProviderStepExecutor`:**
   - `packages/executor/src/executors/provider-step-executor.ts#L43-L46` infers `providerName` by stripping `"web-deploy-"` from `step.stepId`.
   - **Recommendation:** Add an explicit `providerId?: string` field to `WorkflowStepDefinition` (preserving `"web-deploy-"` prefix parsing as a backward-compatible fallback).
4. **Incomplete Default Adapter Map in CLI `apply.ts`:**
   - `apps/cli/src/commands/apply.ts#L55-L64` (`createDefaultCliAdapters`) registers only `"mongodb-atlas"` by default, requiring callers to inject other adapters via `overrides`.

---

## 3. Compatibility Risks

- **Boolean Capability Drift:** `WebProviderCapabilities` (`supportsRollback: boolean`) is not statically tied to method implementation; a future provider could declare `supportsRollback: true` while throwing `NOT_IMPLEMENTED`.
- **Silent Registry Overwrites:** `WebProviderRegistry.register()` (`provider-registry.ts#L16-L18`) uses `this.providers.set(...)` without checking for duplicate keys.
- **Unsecured Windows `master.key`:** Until M1.3 DACL protection is implemented, `DeployApprovalToken` HMAC signing keys on Windows inherit default `%LOCALAPPDATA%` permissions.

---

## 4. Prioritized Recommendations & Implementation Sequence

| Priority | Phase | Scope | Preserves Existing Code? |
| :--- | :--- | :--- | :--- |
| **P0** | **M1.3 (Pending Auth)** | Land Windows reliability (`atomicReplaceTarget`, `ReplaceFileW`, NTFS DACL for `master.key`) and route `deployment-store.ts` + `deployment-approval.ts` through it. | Yes |
| **P1** | **M2 (Post-M1.3)** | Add `ProviderDescriptor`, `ReconcilableDeploymentProvider`, capability-checked `WebProviderRegistry.resolveWithCapability()`, and explicit `providerId` on `WorkflowStepDefinition`. Remove Vercel-only casts in `lifecycle-commands.ts` and `rollback.ts`. | Yes |
| **P2** | **M2/M3 (Post-M1.3)** | Extract shared runtime helpers from `vercel-provider.ts` and implement `WebDeploymentProvider` adapters for Netlify, Railway, and Render while leaving their `*-adapter` setup packages untouched. | Yes |
| **P3** | **M3+ (Gate 3 Locked)** | Implement `AndroidReleaseProvider` in `@launchflow/release-engine` strictly isolated from web deployment, remaining blocked until Gate 3 is explicitly unlocked by the owner. | Yes |

