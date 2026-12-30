# LaunchFlow — Provider Architecture Design Correction & Finalization

**Document Status:** Design Correction & Finalization (`STRICT_READ_ONLY_DESIGN_MODE`)  
**Workspace:** `c:\Users\ankit\Downloads\project\launchflow`  
**Date:** 2026-11-17  
**Current Phase:** M1.2 — Design Only  
**Governance:** M0 Approved | Six-Milestone Roadmap Approved | M1.1 Completed | M1.2 Design Only | M1.3+ NOT AUTHORIZED | Gate 3 STRICTLY LOCKED  

---

## 1. Executive Summary

This document corrects and finalizes LaunchFlow's provider integration architecture after auditing the prior three M1.2 provider reports ([PROVIDER_ARCHITECTURE_SOURCE_AUDIT.md](file:///c:/Users/ankit/Downloads/project/launchflow/docs/architecture/PROVIDER_ARCHITECTURE_SOURCE_AUDIT.md), [PROVIDER_ARCHITECTURE_INTEGRATION_DESIGN.md](file:///c:/Users/ankit/Downloads/project/launchflow/docs/architecture/PROVIDER_ARCHITECTURE_INTEGRATION_DESIGN.md), and [PROVIDER_ARCHITECTURE_GAP_ANALYSIS.md](file:///c:/Users/ankit/Downloads/project/launchflow/docs/architecture/PROVIDER_ARCHITECTURE_GAP_ANALYSIS.md)) against the actual workspace source code.

Key corrections established in this document:
1. **Roadmap Alignment:** The prior Gap Analysis scheduled Netlify/Railway/Render integration under M2. That conflicts with the **M0-approved six-milestone roadmap** where **M2 is Android release automation** and **M3 is Netlify/Railway/Render runtime deployment**. This document restores strict M0 roadmap compliance.
2. **Authoritative Identity & Capability Binding:** Defines `ProviderDescriptor` in `@launchflow/core` and combines **Approach C** (optional capability interfaces + registration-time validation) so `WebDeploymentProvider` instances cannot declare `supportsRollback = true` without a valid implementation, without breaking existing method signatures.
3. **CLI & Workflow Decoupling:** Replaces Vercel-only type casts in `apps/cli/src/commands/lifecycle-commands.ts` and `rollback.ts` with an optional `ReconcilableDeploymentProvider` capability, and adds `providerId?: string` to `WorkflowStepDefinition` with full backward compatibility for `computeWorkflowPlanHash()` and legacy `web-deploy-*` steps.
4. **Dependency-Safe Utility Ownership:** Respects the actual pnpm workspace DAG (`core` → `snapshot-manager` → `providers` → `executor` → `workflow-engine`), separating M1.3 Windows reliability (`atomicReplaceTarget`, NTFS DACL) from M3 provider runtime extraction.

---

## 2. Source Verification Status

Every claim in this report uses one of five strict classifications:
- `SOURCE_VERIFIED`: Directly verified in workspace source files with exact file path, symbol, and line numbers.
- `DOCUMENTED_BUT_NOT_SOURCE_VERIFIED`: Stated in prior documentation, not independently verified in runtime code.
- `DESIGN_PROPOSAL`: Proposed M1.2 architecture design (not implemented).
- `MISSING`: Confirmed absent from the codebase.
- `UNKNOWN`: Cannot be determined via static read-only inspection.

---

## 3. Confirmed Existing Architecture (`SOURCE_VERIFIED`)

| Component | Package & Location | Symbol(s) | Verified Behavior |
| :--- | :--- | :--- | :--- |
| **Setup Contract** | [`packages/core/src/index.ts#L1792-L1818`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/core/src/index.ts#L1792-L1818) | `SetupProviderAdapter`, `SetupProviderCapabilities` | 9-method Phase 2 setup/provisioning contract implemented by all 8 `*-adapter` packages (`GitHubSetupAdapter`, `VercelSetupAdapter`, `NetlifySetupAdapter`, `RailwaySetupAdapter`, `RenderSetupAdapter`, `NeonSetupAdapter`, `SupabaseSetupAdapter`, `MongoDbAtlasSetupAdapter`). |
| **Database Capabilities** | [`packages/core/src/database.ts#L65-L74`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/core/src/database.ts#L65-L74) | `DatabaseProviderCapabilities` | Extends `SetupProviderCapabilities` with `supportedEngines`, `supportsConnectionPooling`, `supportsBranching`, `supportsPointInTimeRecovery`, `supportsIpAllowlisting`, `supportedRegions`, `requiresExplicitPlanSelection`. |
| **Runtime Web Contract** | [`packages/providers/src/types.ts#L85-L97`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/types.ts#L85-L97) | `WebDeploymentProvider`, `WebProviderCapabilities` | 7-method runtime deployment contract (`prepare`, `validate`, `deploy`, `verify`, `cancel`, `rollback`, `status`). |
| **Runtime Registry** | [`packages/providers/src/provider-registry.ts#L10-L84`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/provider-registry.ts#L10-L84) | `WebProviderRegistry`, `defaultRegistry` | Map keyed by `WebProvider`. `register()` overwrites silently via `Map.set()`. Auto-registers `new VercelDeploymentProvider()` at import time in [`packages/providers/src/index.ts#L25`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/index.ts#L25). |
| **Vercel Runtime** | [`packages/providers/src/vercel/vercel-provider.ts#L109-L831`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/vercel/vercel-provider.ts#L109-L831) | `VercelDeploymentProvider`, `isDefinitiveRejection` | Full deploy, GitHub link validation, `PreTriggerIntent` persistence, polling, SSRF-pinned `verify()`, `cancel()`, and alias-based `rollback()`. |
| **Workflow Plan & Hash** | [`packages/workflow-engine/src/plan-engine.ts#L123-L166`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/workflow-engine/src/plan-engine.ts#L123-L166), [`plan-hasher.ts#L14-L60`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/workflow-engine/src/plan-hasher.ts#L14-L60) | `createPipelineExecutionPlan`, `canonicalizeForHash`, `computeWorkflowPlanHash` | `WorkflowExecutionPlan` stores `provider: string` (`#L151`). `canonicalizeForHash` sorts keys and drops `undefined` fields (`#L31-L33`). |
| **Step Dispatch** | [`packages/executor/src/executors/provider-step-executor.ts#L23-L54`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/executor/src/executors/provider-step-executor.ts#L23-L54) | `ProviderStepExecutor` | Blocks non-`"web"` pipelines via `ExternalActionGatedExecutor`; parses `step.stepId.replace("web-deploy-", "")` to look up `WebProviderRegistry`; verifies & consumes `DeployApprovalToken`. |
| **CLI Hardcoding** | [`apps/cli/src/commands/lifecycle-commands.ts#L273,302,392`](file:///c:/Users/ankit/Downloads/project/launchflow/apps/cli/src/commands/lifecycle-commands.ts#L273), [`rollback.ts#L127-L137`](file:///c:/Users/ankit/Downloads/project/launchflow/apps/cli/src/commands/rollback.ts#L127-L137) | `runCommand`, `rollbackCommand` | Casts `resolveWebProvider("vercel") as VercelDeploymentProvider` and rejects `config.web.provider !== "vercel"`. |
| **Setup Adapter Map** | [`apps/cli/src/commands/apply.ts#L55-L64`](file:///c:/Users/ankit/Downloads/project/launchflow/apps/cli/src/commands/apply.ts#L55-L64) | `createDefaultCliAdapters` | Returns `Record<string, SetupProviderAdapter>` with only `"mongodb-atlas"` instantiated by default. |
| **Mobile Release** | [`packages/release-engine/src/index.ts#L6`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/release-engine/src/index.ts#L6) | `IMPLEMENTED = false` | Placeholder; Android steps (`buildAndroidWorkflowSteps`) remain strictly isolated and gated. |

---

## 4. Unresolved Architectural Issues Identified

1. **Contradictory Capability Risk (`SOURCE_VERIFIED`):** `WebProviderCapabilities` uses 4 raw booleans (`supportsPreview`, `supportsRollback`, `supportsHealthCheck`, `supportsCancellation`) while `WebDeploymentProvider` requires all 7 methods, allowing a provider to declare `supportsRollback: false` or `true` inconsistently with its method behavior.
2. **Vercel-Locked CLI Commands (`SOURCE_VERIFIED`):** `lifecycle-commands.ts` (`--reconcile-attach`, `--reconcile-abort`, `--resume`) and `rollback.ts` cannot dispatch to any provider other than `"vercel"`.
3. **String-Coupled Step Routing (`SOURCE_VERIFIED`):** `ProviderStepExecutor` relies on `step.stepId.startsWith("web-deploy-")` instead of an explicit `providerId` property.
4. **Silent Registry Overwrite (`SOURCE_VERIFIED`):** `WebProviderRegistry.register()` overwrites existing providers without warning or explicit replacement opt-in.
5. **Roadmap Conflict in Prior Gap Analysis (`DOCUMENTED_BUT_NOT_SOURCE_VERIFIED`):** Prior Gap Analysis placed Netlify/Railway/Render work in M2 instead of M3.

---

## 5. Task A — Provider Identity Decision (`DESIGN_PROPOSAL`)

### Answers to Task A Questions
1. **Canonical Owner:** `@launchflow/core` MUST own the canonical `ProviderDescriptor` contract because every package (`providers`, `setup-engine`, `*-adapter`, `executor`, `workflow-engine`, `apps/cli`) already depends on `@launchflow/core`.
2. **Sharing Mechanism:** Share identity via a minimal, additive `ProviderDescriptor` interface rather than a monolithic base class.
3. **Associating Setup & Runtime:** Both `VercelSetupAdapter` (`id: "vercel"`) and `VercelDeploymentProvider` (`provider: "vercel"`) declare `descriptor.id = "vercel"`. Setup adapters expose `domains: ["setup"]` (or `["setup", "database"]` / `["setup", "vcs"]`); runtime providers expose `domains: ["web-deployment"]`.
4. **Duplicate ID Detection:** Within a single domain registry (`WebProviderRegistry`), duplicate `id` registration MUST throw `ProviderError("PROVIDER_ALREADY_REGISTERED")` unless `{ replace: true }` is explicitly passed. Across domains (`"setup"` vs `"web-deployment"`), same `id` is expected and valid for the same platform (e.g. `"vercel"`).
5. **Mismatched IDs / Domains:** If a `WebDeploymentProvider` exposes `descriptor.id !== provider.provider` or omits `"web-deployment"` in `descriptor.domains`, `WebProviderRegistry.register()` MUST reject registration fail-closed.
6. **Multiple Independent Domains:** Yes. A platform like GitHub or Vercel can expose `"setup"`, `"vcs"`, and `"web-deployment"` via separate domain-specific adapters sharing the same `descriptor.id`, without forcing any single class to implement unrelated methods.
7. **Missing/Invalid Descriptor:** For backward compatibility, `descriptor?: ProviderDescriptor` may be optional during transition on existing adapters; when absent on `WebDeploymentProvider`, `WebProviderRegistry` synthesizes `{ id: provider.provider, displayName: provider.displayName, domains: ["web-deployment"] }`. If present and invalid (empty `id`, mismatched `id`), registration fails closed.

### Illustrative TypeScript Contract (`DESIGN_PROPOSAL`)
```typescript
// packages/core/src/index.ts — DESIGN_PROPOSAL
export type ProviderCapabilityDomain =
  | "setup"
  | "web-deployment"
  | "database"
  | "vcs"
  | "mobile-release";

export interface ProviderDescriptor {
  readonly id: string; // e.g., "vercel", "netlify", "railway", "render", "github", "neon", "supabase", "mongodb-atlas", "eas"
  readonly displayName: string;
  readonly domains: readonly ProviderCapabilityDomain[];
}
```

---

## 6. Task B — Capability Design Decision (`DESIGN_PROPOSAL`)

### Evaluation of Approaches
- **Approach A (Optional Capability-Specific Interfaces):** Prevents stubbing unsupported methods, but if applied alone by removing `rollback`/`cancel` from `WebDeploymentProvider`, it would break existing `WebDeploymentProvider` callers (`rollback.ts`).
- **Approach B (Registration-Time Capability Validation):** Preserves existing method signatures, but without compile-time capability interfaces, a provider could still accidentally implement a throwing stub while declaring `supportsRollback: true`.
- **Approach C (Recommended — Combined Optional Capability Interfaces + Registration-Time Validation):**
  1. Preserve `WebDeploymentProvider` and `SetupProviderAdapter` method signatures unchanged for 100% backward compatibility with `VercelDeploymentProvider` and all 8 setup adapters.
  2. Introduce typed capability-guard interfaces (`RollbackCapableProvider`, `CancellableDeploymentProvider`, `ReconcilableDeploymentProvider`) and runtime type guards (`hasRollbackCapability(p)`).
  3. At `WebProviderRegistry.register()` time, validate capability consistency (e.g., if `capabilities.supportsRollback` is `true`, `typeof provider.rollback === "function"` must hold; if `false`, `WebProviderRegistry.resolveWithCapability(id, "rollback")` throws `ProviderError("PROVIDER_CAPABILITY_UNSUPPORTED")` before the method is ever called).

```typescript
// DESIGN_PROPOSAL — Preserves existing WebDeploymentProvider signatures
export type WebCapabilityKey = keyof WebProviderCapabilities;

export interface ReconcilableDeploymentProvider {
  reconcileIntent(
    intent: PreTriggerIntent,
    context: ProviderContext
  ): Promise<ProviderReconciliationOutcome>;
  attachDeployment?(
    canonicalProjectRoot: string,
    remoteDeploymentId: string,
    context: ProviderContext
  ): Promise<ReconcileAttachOutcome>;
  abortIntent?(
    canonicalProjectRoot: string,
    context: ProviderContext
  ): Promise<ReconcileAbortOutcome>;
}

export function isReconcilableDeploymentProvider(
  provider: WebDeploymentProvider
): provider is WebDeploymentProvider & ReconcilableDeploymentProvider {
  return typeof (provider as Partial<ReconcilableDeploymentProvider>).reconcileIntent === "function";
}
```

---

## 7. Task C — Registry Design Decision (`DESIGN_PROPOSAL`)

- **Extend `WebProviderRegistry`, Do NOT Replace It:** `packages/providers/src/provider-registry.ts` already provides `register`, `get`, `resolve`, `has`, `listSupported`, `clear`, and `defaultRegistry`.
- **Minimal Extensions:**
  1. `register(provider, options?: { replace?: boolean })`: Reject duplicate `provider.provider` keys with `ProviderError` unless `options?.replace === true` (for test isolation).
  2. `resolveWithCapability(provider, requiredCapability: WebCapabilityKey)`: Resolves provider and throws `ProviderError("PROVIDER_CAPABILITY_UNSUPPORTED")` fail-closed if `provider.capabilities[requiredCapability]` is `false`.
  3. **Static vs Explicit Initialization:** Keep `registerDefaultWebProvider(new VercelDeploymentProvider())` in `packages/providers/src/index.ts#L25` for zero-config compatibility with `defaultRegistry`, while allowing explicit `new WebProviderRegistry()` instances in tests/headless callers.
- **Setup Adapter Catalog Ownership:** Do **not** build a second global singleton registry in `@launchflow/setup-engine`. `@launchflow/setup-engine` does not depend on the 8 `*-adapter` packages (and adding them would invert dependencies or create cycles). Keep default adapter instantiation in `apps/cli/src/commands/apply.ts` (`createDefaultCliAdapters`), expanding it only when CLI commands need additional default adapters wired.

---

## 8. Task D — CLI Decoupling Design (`DESIGN_PROPOSAL`)

### Identified Vercel-Specific Coupling (`SOURCE_VERIFIED`)
1. `apps/cli/src/commands/lifecycle-commands.ts#L273`: `resolveWebProvider("vercel") as VercelDeploymentProvider` → `provider.createClient()` → `executeReconcileAttach(...)`.
2. `apps/cli/src/commands/lifecycle-commands.ts#L302`: `resolveWebProvider("vercel") as VercelDeploymentProvider` → `provider.createClient()` → `executeReconcileAbort(...)`.
3. `apps/cli/src/commands/lifecycle-commands.ts#L392-L394`: `resolveWebProvider("vercel") as VercelDeploymentProvider` → `reconcileVercelDeploymentIntent(...)`.
4. `apps/cli/src/commands/lifecycle-commands.ts#L451-L518`: `issueDeployApprovalToken({ ..., provider: "vercel" })` and error metadata hardcoding `"vercel"`.
5. `apps/cli/src/commands/rollback.ts#L127-L137`: `if (!config.web?.enabled || config.web.provider !== "vercel")` and `resolveWebProvider("vercel")`.

### Generic Migration Design (`DESIGN_PROPOSAL`)
1. **Determine Provider from Config:** Read `const providerId = config.web?.provider` (never hardcode `"vercel"`).
2. **Rollback Dispatch (`rollback.ts`):** Resolve via `resolveWebProviderWithCapability(providerId, "supportsRollback")`. If unsupported, fail closed with `ProviderError("PROVIDER_CAPABILITY_UNSUPPORTED")`.
3. **Provider-Specific Reconciliation (`lifecycle-commands.ts`):** Implement `ReconcilableDeploymentProvider` on `VercelDeploymentProvider` by delegating internally to the existing `reconcileVercelDeploymentIntent`, `executeReconcileAttach`, and `executeReconcileAbort` functions (preserving 100% of Vercel's 5-point identity verification).
4. **CLI Invocation:** In `lifecycle-commands.ts`, check `isReconcilableDeploymentProvider(provider)`. If false, fail closed with `ProviderError("PROVIDER_CAPABILITY_UNSUPPORTED")` and direct operator to `--force-abandon-intent`. Never invent a generic reconciliation algorithm across providers with different APIs.

---

## 9. Task E — Workflow Provider Identification Design (`DESIGN_PROPOSAL`)

### Deterministic Plan Hashing Analysis (`SOURCE_VERIFIED`)
- `WorkflowExecutionPlan` already has `provider: string` at the plan root ([`plan-engine.ts#L151`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/workflow-engine/src/plan-engine.ts#L151)).
- `canonicalizeForHash()` ([`plan-hasher.ts#L29-L33`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/workflow-engine/src/plan-hasher.ts#L29-L33)) drops any property whose value is `undefined`.

### Answers to Task E Questions
1. **Declaration Site:** Add `readonly providerId?: string | undefined` to `WorkflowStepDefinitionInput` and `WorkflowStepDefinition` in `@launchflow/core`, populated by `buildWebWorkflowSteps()` / `buildAndroidWorkflowSteps()` on `provider-cli` steps.
2. **Mandatory for New Steps:** Optional on the TypeScript interface for backward compatibility, but always populated by `buildWebWorkflowSteps()` for new plans.
3. **Legacy `web-deploy-*` Fallback:** In `ProviderStepExecutor`, resolve `const providerName = step.providerId ?? (step.stepId.startsWith("web-deploy-") ? step.stepId.replace("web-deploy-", "") : undefined)`.
4. **Conflict Handling:** If both `step.providerId` and `web-deploy-<suffix>` are present and `step.providerId !== suffix`, `step-validator.ts` / `ProviderStepExecutor` MUST fail closed with `WorkflowPlanError("INVALID_EXECUTION_PLAN")` / `ProviderError("PROVIDER_CONFIG_INVALID")`.
5. **Effect on Plan Hashes:** Because `canonicalizeForHash` drops `undefined`, legacy plans without `providerId` produce the **exact same `planHash`**. New plans that set `providerId` include it in `planHash`, cryptographically binding provider identity to the plan.
6. **Effect on Approval Tokens & Stored Plans:** Existing stored plans and approval tokens remain valid because `providerId` is `undefined` on legacy plans.

---

## 10. Task F — Shared Runtime Helper Ownership (`SOURCE_VERIFIED` + `DESIGN_PROPOSAL`)

### Verified Workspace Dependency DAG (`SOURCE_VERIFIED`)
```
@launchflow/core (leaf)
  └── @launchflow/snapshot-manager (depends on: core, diff-engine, logger, permissions)
        └── @launchflow/providers (depends on: core, logger, snapshot-manager)
              └── @launchflow/executor (depends on: core, logger, providers)
                    └── @launchflow/workflow-engine (depends on: config, core, executor, lifecycle, logger)
```

### Ownership Decisions
| Utility | Correct Owner | Rationale & Circular Dependency Check | Milestone |
| :--- | :--- | :--- | :--- |
| **Atomic File Replacement (`atomicReplaceTarget`, `ReplaceFileW`, NTFS DACL)** | `@launchflow/snapshot-manager` (or `@launchflow/core` / dedicated leaf) | `providers`, `workflow-engine`, and `snapshot-manager` all need atomic file writes (`deployment-store.ts#L73-L97` currently duplicates `atomicWriteJson` with an unsafe `unlinkSync` fallback). Placing it in `snapshot-manager` (already depended on by `providers`) avoids circular dependencies. | **M1.3** |
| **SSRF Verification & Pinned Health Check (`ssrf-verifier.ts`, `pinned-dispatcher.ts`)** | `@launchflow/providers` (`packages/providers/src/security/`) | Already provider-independent and cleanly located in `packages/providers/src/security/` without circular deps. | Existing (`COMPLETE`) |
| **Deployment Intent & Audit Persistence (`deployment-store.ts`)** | `@launchflow/providers` (`packages/providers/src/security/`) | Already shared across runtime providers; only its internal `atomicWriteJson` needs M1.3 `atomicReplaceTarget` migration. | **M1.3** (atomic write) / **M3** (reuse) |
| **Vercel `isDefinitiveRejection` & Polling** | `packages/providers/src/vercel/` | Provider-specific HTTP semantics; **must NOT** be assumed universal across Netlify/Railway/Render. | Existing (`COMPLETE`) |

---

## 11. Task G — Future Provider Integration Design (Netlify, Railway, Render) (`DESIGN_PROPOSAL`)

Existing setup packages (`packages/netlify-adapter`, `packages/railway-adapter`, `packages/render-adapter`) remain **untouched**. Future runtime providers will be implemented in `packages/providers/src/<provider>/` as `WebDeploymentProvider` adapters:

| Dimension | Netlify (`WebDeploymentProvider`) | Railway (`WebDeploymentProvider`) | Render (`WebDeploymentProvider`) |
| :--- | :--- | :--- | :--- |
| **Auth & Project ID** | `NETLIFY_AUTH_TOKEN`, `NETLIFY_SITE_ID` | `RAILWAY_TOKEN`, `RAILWAY_PROJECT_ID` / `SERVICE_ID` | `RENDER_API_KEY` or `RENDER_DEPLOY_HOOK_URL`, `RENDER_SERVICE_ID` |
| **Dispatch & Polling** | Netlify REST API (create deploy / site build) + poll deploy state. | Railway GraphQL API (`deploymentTrigger` / `serviceInstanceRedeploy`) + poll status. | Render REST API (`POST /v1/services/{id}/deploys`) or deploy hook + poll deploy status. |
| **Rollback Support** | `supportsRollback: true` (restore previous published deploy via Netlify `restoreSiteDeploy` API). | `supportsRollback: true` or `false` depending on verified Railway GraphQL rollback support (fail closed if unimplemented). | `supportsRollback: false` by default unless Render rollback API is verified (`ProviderError("PROVIDER_CAPABILITY_UNSUPPORTED")`). |
| **Reconciliation** | Provider-specific `reconcileIntent` querying Netlify deploys by metadata/commit; cannot reuse Vercel's `meta.launchflowIntentId` query verbatim. | Provider-specific GraphQL deployment query matching timestamp/commit window. | Provider-specific Render deploys list query. |
| **Reusable Helpers** | `deployment-approval.ts`, `deployment-store.ts`, `pinned-dispatcher.ts`, `ssrf-verifier.ts`. | `deployment-approval.ts`, `deployment-store.ts`, `pinned-dispatcher.ts`, `ssrf-verifier.ts`. | `deployment-approval.ts`, `deployment-store.ts`, `pinned-dispatcher.ts`, `ssrf-verifier.ts`. |

---

## 12. Security & Compatibility Analysis (`SOURCE_VERIFIED` + `DESIGN_PROPOSAL`)

- **Gate 3 Preservation:** `ProviderStepExecutor` (`step.pipelineId !== "web"`) and `ExternalActionGatedExecutor` remain unchanged; Android/Expo releases and GitHub Releases remain strictly blocked.
- **Single-Use Token Invariant:** `verifyDeploymentApprovalToken` and `consumeDeploymentApprovalToken` continue executing before any `provider.deploy()` or `provider.rollback()` call.
- **No Silent Degradation:** Unsupported capabilities (`supportsRollback: false`, missing `ReconcilableDeploymentProvider`) fail closed with `ProviderError("PROVIDER_CAPABILITY_UNSUPPORTED")`.

---

## 13. Updated Mermaid Diagrams

### Diagram 1: Existing Provider Architecture (`SOURCE_VERIFIED`)
```mermaid
flowchart TB
    CLI["apps/cli (lifecycle-commands.ts, rollback.ts hardcode 'vercel')"]
    PSE["ProviderStepExecutor (parses web-deploy-*)"]
    EAG["ExternalActionGatedExecutor (blocks android & unregistered)"]
    REG["WebProviderRegistry (defaultRegistry)"]
    VDP["VercelDeploymentProvider (auto-registered)"]
    SA["8 SetupProviderAdapter packages (*-adapter)"]

    CLI --> REG
    PSE -->|vercel| REG
    PSE -->|other/android| EAG
    REG --> VDP
    CLI -->|apply.ts: mongodb-atlas default| SA
```

### Diagram 2: Proposed Provider Identity & Capability Domains (`DESIGN_PROPOSAL`)
```mermaid
flowchart TB
    PD["ProviderDescriptor [PROPOSED in @launchflow/core]"]
    SPA["SetupProviderAdapter [EXISTING]"]
    WDP["WebDeploymentProvider [EXISTING]"]
    RCI["ReconcilableDeploymentProvider [PROPOSED]"]
    DPC["DatabaseProviderCapabilities [EXISTING]"]
    ARP["AndroidReleaseProvider [M2 FUTURE]"]

    PD -.->|id + domains| SPA
    PD -.->|id + domains| WDP
    PD -.->|id + domains| ARP
    SPA --> DPC
    WDP -.->|optional| RCI
```

### Diagram 3: Setup Adapter vs. Runtime Deployment Separation (`SOURCE_VERIFIED` + `DESIGN_PROPOSAL`)
```mermaid
flowchart LR
    subgraph Setup["Phase 2 Setup (init / preview / apply)"]
        VS["VercelSetupAdapter (id='vercel')"]
        NS["NetlifySetupAdapter (id='netlify')"]
        NES["NeonSetupAdapter (id='neon', domain='database')"]
    end
    subgraph Runtime["Runtime Execution (run / rollback / --resume)"]
        VR["VercelDeploymentProvider (id='vercel')"]
        NR["NetlifyDeploymentProvider [M3 PROPOSED]"]
    end
    VS -. "shared id='vercel'" .-> VR
    NS -. "shared id='netlify'" .-> NR
```

### Diagram 4: Generic Provider Registry & Resolution (`DESIGN_PROPOSAL`)
```mermaid
flowchart TD
    Call["resolveWithCapability(providerId, 'supportsRollback')"] --> Exists{"Registered in WebProviderRegistry?"}
    Exists -->|No| E1["Throw PROVIDER_NOT_REGISTERED"]
    Exists -->|Yes| Cap{"capabilities.supportsRollback === true?"}
    Cap -->|No| E2["Throw PROVIDER_CAPABILITY_UNSUPPORTED"]
    Cap -->|Yes| Ret["Return typed provider"]
```

### Diagram 5: Generic CLI Dispatch & Provider-Specific Reconciliation (`DESIGN_PROPOSAL`)
```mermaid
flowchart TD
    Resume["launchflow run web --resume"] --> ReadCfg["Read providerId = config.web.provider"]
    ReadCfg --> Resolve["resolveWebProvider(providerId)"]
    Resolve --> Check{"isReconcilableDeploymentProvider?"}
    Check -->|No| Fail["Throw PROVIDER_CAPABILITY_UNSUPPORTED"]
    Check -->|Yes| Reconcile["provider.reconcileIntent(activeIntent, ctx)"]
```

### Diagram 6: Workflow Step Provider Identification (`DESIGN_PROPOSAL`)
```mermaid
flowchart TD
    Step["WorkflowStepDefinition"] --> Explicit{"step.providerId present?"}
    Explicit -->|Yes| Conflict{"Matches web-deploy-* suffix if present?"}
    Conflict -->|No| Err["Fail Closed: INVALID_EXECUTION_PLAN"]
    Conflict -->|Yes| UseExp["Use step.providerId"]
    Explicit -->|No| Legacy["Fallback: parse web-deploy-<provider>"]
```

### Diagram 7: LaunchFlow Lifecycle Integration (`SOURCE_VERIFIED`)
```mermaid
flowchart LR
    A["ANALYZE (detector)"] --> P["PLAN (plan-engine + lifecycle)"]
    P --> AP["APPROVE (deployment-approval)"]
    AP --> E["EXECUTE (ProviderStepExecutor)"]
    E --> V["VERIFY (pinned-dispatcher)"]
    V --> R["RECOVER (reconcileIntent)"]
```

### Diagram 8: Future Netlify / Railway / Render Integration (`DESIGN_PROPOSAL` — M3)
```mermaid
flowchart TB
    Shared["Shared Security & Store (deployment-approval, deployment-store, ssrf-verifier)"]
    VDP["VercelDeploymentProvider [EXISTING]"]
    NDP["NetlifyDeploymentProvider [M3]"]
    RWDP["RailwayDeploymentProvider [M3]"]
    RNDP["RenderDeploymentProvider [M3]"]

    VDP --> Shared
    NDP --> Shared
    RWDP --> Shared
    RNDP --> Shared
```

---

## 14. Approved Roadmap Compatibility (Task H)

### View A — Existing M0-Approved Six-Milestone Roadmap (Preserved Unchanged)
| Milestone | Approved Scope |
| :--- | :--- |
| **M1** | Windows reliability (M1.1 Audit, M1.2 Design, M1.3 Implementation) |
| **M2** | Android release automation (strictly isolated from web deployment; Gate 3 locked) |
| **M3** | Netlify / Railway / Render runtime deployment |
| **M4** | Parallel DAG execution |
| **M5** | Cross-platform reliability verification |
| **M6** | Headless API / future dashboard |

### View B — Provider Architecture Dependency Map
- **M1.2 (Current Phase — Design Completion):** Finalizes `ProviderDescriptor`, Approach C capability validation, CLI decoupling design, `providerId` step identification, and M3 integration contracts.
- **M1.3 (Pending Authorization):** Implements Windows `ReplaceFileW` (`atomicReplaceTarget`) and NTFS DACL (`master.key`), and migrates `deployment-store.ts` + `deployment-approval.ts` onto them.
- **M2 (Android Release Automation):** Keeps Android strictly isolated (`AndroidReleaseProvider` / `@launchflow/release-engine`); does **not** implement Netlify/Railway/Render web providers.
- **M3 (Netlify / Railway / Render Runtime Deployment):** Implements `ProviderDescriptor`, `ReconcilableDeploymentProvider`, CLI decoupling (`lifecycle-commands.ts`, `rollback.ts`), `step.providerId`, and the Netlify/Railway/Render `WebDeploymentProvider` adapters.

---

## 15. Dependency Sequence

1. **M1.2 Design Approval** (Current deliverable) →
2. **M1.3 Windows Reliability Implementation** (`atomicReplaceTarget`, `master.key` DACL, `deployment-store.ts` atomic writes) →
3. **M2 Android Release Automation** (Independent pipeline, Gate 3 controlled) →
4. **M3 Multi-Provider Web Runtime Integration** (Core descriptor + registry extensions → CLI decoupling → `step.providerId` → Netlify/Railway/Render `WebDeploymentProvider` adapters).

---

## 16. Risks & Unresolved Questions

- **Netlify/Railway/Render API Idempotency (`UNKNOWN`):** Whether Netlify, Railway, and Render APIs support custom metadata tags comparable to Vercel's `meta.launchflowIntentId` for exact intent reconciliation must be verified against live provider API docs prior to M3 implementation.
- **Koffi FFI vs Helper Binary (`UNKNOWN` until M1.3):** Native Win32 integration for `deployment-approval.ts` DACLs awaits M1.3 empirical verification.

---

## 17. Final Acceptance Criteria

- Existing `SetupProviderAdapter` and `WebDeploymentProvider` preserved intact: **YES**
- Vercel deployment & reconciliation behavior preserved: **YES**
- No unnecessary universal provider abstraction introduced: **YES**
- `ProviderDescriptor` ownership in `@launchflow/core` unambiguous: **YES**
- Approach C prevents contradictory capability declarations: **YES**
- `WebProviderRegistry` extended minimally rather than replaced: **YES**
- Complete CLI decoupling & `step.providerId` backward-compatibility design provided: **YES**
- Package dependency direction respected: **YES**
- M0-approved roadmap (`M1`–`M6`) preserved without silent alteration: **YES**
- Gate 3 locked & zero source/Git mutations: **YES**

---

## 18. Governance & Authorization Status

- **Execution Mode:** `STRICT_READ_ONLY_DESIGN_MODE`
- **Source Code / Dependencies / Git State:** Unmodified
- **Gate 3:** `STRICTLY LOCKED`
- **Milestone M1.3 Implementation:** `NOT AUTHORIZED` (awaiting explicit owner approval)

