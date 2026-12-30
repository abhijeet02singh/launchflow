# LaunchFlow — Provider Architecture Integration Design

**Document Status:** Architecture Design (`STRICT_READ_ONLY_DESIGN_MODE`)  
**Workspace:** `c:\Users\ankit\Downloads\project\launchflow`  
**Date:** 2026-11-17  
**Governance:** M0 Approved | M1.1 Completed | M1.2 Design Only | M1.3+ NOT AUTHORIZED | Gate 3 STRICTLY LOCKED  

---

## 1. Design Principles & Constraints

1. **Preserve Existing Working Code:** Keep all 8 existing `SetupProviderAdapter` packages (`github-adapter`, `vercel-adapter`, `netlify-adapter`, `railway-adapter`, `render-adapter`, `neon-adapter`, `supabase-adapter`, `mongodb-atlas-adapter`) and `VercelDeploymentProvider` intact without forced rewrites.
2. **Direct Provider Integration + Common Internal Interface:** Standardize provider identity and capability discovery across domains without forcing setup, hosting, database, VCS, or mobile providers to implement unrelated methods.
3. **Strict Domain Separation:** Setup (`SetupProviderAdapter`), Runtime Web Deployment (`WebDeploymentProvider`), Database Data-Plane, VCS/Release, and Android/Expo Mobile Release remain independent capability domains.
4. **Type-Safe Capabilities (No Contradictions):** Eliminate contradictory boolean declarations (e.g., declaring `supportsRollback = true` without an implementation) by deriving or binding optional capability interfaces directly to the declared capability shape.
5. **Lifecycle & Gate 3 Enforcement:** All provider operations execute within `ANALYZE → PLAN → APPROVE → EXECUTE → VERIFY → RECOVER` and respect `ApprovalToken` / Gate 3 boundaries.

---

## 2. Common Provider Contract Compatibility Design (`DESIGN_PROPOSAL`)

Rather than inventing a monolithic `LaunchFlowProvider` that forces every adapter to stub unsupported methods, we introduce a minimal **Common Provider Identity** (`ProviderDescriptor`) and **Capability Domain Binding** in `@launchflow/core`:

```typescript
// DESIGN_PROPOSAL — Minimal Common Provider Identity (additive, zero breaking changes)
export type ProviderDomain =
  | "setup"
  | "web-deployment"
  | "database"
  | "vcs"
  | "mobile-release";

export interface ProviderDescriptor {
  readonly id: string; // e.g., "vercel", "netlify", "neon", "github", "eas"
  readonly displayName: string;
  readonly domains: readonly ProviderDomain[];
}
```

### Separating Capability Domains Without Rewriting Adapters

1. **Setup Capability (`SetupProviderAdapter` — Existing `SOURCE_VERIFIED`):**
   - Remains the authoritative contract for Phase 2 provisioning (`checkPrerequisites`, `listExistingProjects`, `planLocalFiles`, `planRemoteMutations`, `getSecretRequirements`, `executeApprovedMutation`, `verifyLinkage`, `reconcileUncertainState`, `unlinkRemote`).
   - Database providers (`NeonSetupAdapter`, `SupabaseSetupAdapter`, `MongoDbAtlasSetupAdapter`) continue extending `SetupProviderCapabilities` via `DatabaseProviderCapabilities`.
2. **Deployment Capability (`WebDeploymentProvider` — Existing `SOURCE_VERIFIED`):**
   - Remains the authoritative contract for runtime web deployments (`prepare`, `validate`, `deploy`, `verify`, `cancel`, `rollback`, `status`).
   - **Type-Safe Capability Refinement (`DESIGN_PROPOSAL`):** Split optional operations (`rollback`, `cancel`) or validate at registration time so a provider cannot declare `capabilities.supportsRollback = true` unless `rollback` is implemented, and unsupported calls fail closed with `ProviderError("PROVIDER_CAPABILITY_UNSUPPORTED")`.
3. **Database Data-Plane Capability (`DESIGN_PROPOSAL`):**
   - Keeps database setup (`SetupProviderAdapter` + `DatabaseProviderCapabilities`) separate from hosting runtime deployment (`WebDeploymentProvider`). Database providers do **not** implement `WebDeploymentProvider`.
4. **VCS Capability (`GitHubSetupAdapter` + Gate 3 Release Publishing):**
   - Repo linking and secret provisioning stay in `GitHubSetupAdapter`. GitHub Release artifact publishing remains gated behind Gate 3 and separate from web deployment.
5. **Mobile Release Capability (`AndroidReleaseProvider` — Future M2/M3 under Gate 3):**
   - Strictly isolated from `WebDeploymentProvider` and `WebProviderRegistry`. Triggered only by explicit `android` pipeline plans (`buildAndroidWorkflowSteps`).

---

## 3. Setup Adapter vs. Runtime Provider Coexistence

| Question | Architectural Decision (`DESIGN_PROPOSAL`) |
| :--- | :--- |
| **Should a setup adapter remain independent?** | **Yes.** Setup adapters execute during `init` / `preview` / `apply` (local config + remote project linking). Runtime providers execute during `run` / `rollback` / `--resume`. |
| **How should they share identity?** | By matching canonical `providerId` (e.g. `"vercel"`, `"netlify"`, `"railway"`, `"render"`). A single platform like Vercel has `VercelSetupAdapter` (`id = "vercel"`) and `VercelDeploymentProvider` (`provider = "vercel"`). |
| **How should future Netlify, Railway, Render runtime providers integrate?** | Implement `WebDeploymentProvider` in `packages/providers/src/<provider>/` (reusing shared `security/` approval tokens, SSRF verifier, pinned health check, and deployment store) and register them into `WebProviderRegistry`. Their existing `*-adapter` setup packages remain untouched. |
| **How can shared runtime infrastructure be extracted?** | Extract provider-independent utilities from `vercel-provider.ts` (e.g., `isDefinitiveRejection` pattern, intent/audit lifecycle wrapper, SSRF health check) into `packages/providers/src/runtime-helpers/` without altering Vercel's behavior. |

---

## 4. Provider Registry & Capability Resolver Evaluation

### What Already Exists (`SOURCE_VERIFIED`)
- `WebProviderRegistry` (`packages/providers/src/provider-registry.ts`) already handles runtime web provider registration, lookup (`get`), fail-closed resolution (`resolve`), `has`, and `listSupported`.
- `apps/cli/src/commands/apply.ts` uses an ad-hoc `Record<string, SetupProviderAdapter>` that only instantiates `MongoDbAtlasSetupAdapter` by default.

### Minimal Required Extensions (`DESIGN_PROPOSAL`)
- **Do NOT replace `WebProviderRegistry`.** Extend it minimally with:
  1. **Duplicate registration protection:** Throw `ProviderError` (or require explicit `{ replace: true }` for test overrides) instead of silent `Map.set()` overwrite.
  2. **Capability-aware resolution (`resolveWithCapability`):** Check `provider.capabilities` before returning or dispatching, throwing `ProviderError("PROVIDER_CAPABILITY_UNSUPPORTED")` fail-closed when a capability (e.g., `supportsRollback`) is false.
  3. **Setup Adapter Catalog Alignment:** Centralize default `SetupProviderAdapter` registration in `@launchflow/setup-engine` (or CLI factory) rather than hardcoding only `"mongodb-atlas"` in `apply.ts`.

---

## 5. LaunchFlow Lifecycle Integration (`ANALYZE → PLAN → APPROVE → EXECUTE → VERIFY → RECOVER`)

1. **ANALYZE (`@launchflow/detector` + `@launchflow/setup-engine`):** Inspects workspace frameworks, databases, and existing provider configs; evaluates compatibility via `provider-catalog.ts`.
2. **PLAN (`@launchflow/workflow-engine` + `@launchflow/lifecycle`):** `buildWebWorkflowSteps` / `buildAndroidWorkflowSteps` generate deterministic DAG steps; `plan-engine.ts` hashes the plan (`planHash`).
3. **APPROVE (`@launchflow/permissions` + `@launchflow/providers/security`):** Operator reviews diff/plan; issues single-use `ApprovalToken` (local writes) or HMAC-SHA256 `DeployApprovalToken` / `RollbackApprovalToken` (deployments). Gate 3 blocks unauthorized external actions.
4. **EXECUTE (`@launchflow/workflow-engine` + `@launchflow/executor`):** `executePipelinePlan()` acquires pipeline lock, writes journal, and invokes `ProviderStepExecutor` → `WebProviderRegistry.resolve(provider)` → verifies & consumes token → calls `provider.deploy()`.
5. **VERIFY (`@launchflow/providers`):** `provider.verify()` executes SSRF-pinned HTTPS health check (`executePinnedHealthCheck`) and records `DeploymentRecord`.
6. **RECOVER (`@launchflow/providers/vercel/reconciliation.ts` + CLI):** On uncertain failure/crash, `active-web-intent.json` persists. `--resume` runs bounded reconciliation polling with 5-point identity verification; `--reconcile-attach`, `--reconcile-abort`, or `--force-abandon-intent` resolve ambiguity without duplicate deploys.

---

## 6. Architecture Diagrams

### Diagram 1: Existing Provider Architecture (`SOURCE_VERIFIED`)
```mermaid
flowchart TB
    subgraph CLI["apps/cli"]
        LC["lifecycle-commands.ts (hardcodes 'vercel')"]
        RB["rollback.ts (hardcodes 'vercel')"]
        AP["apply.ts (ad-hoc Record<string, SetupProviderAdapter>)"]
    end
    subgraph Exec["packages/executor & workflow-engine"]
        PE["executePipelinePlan()"]
        PSE["ProviderStepExecutor (parses web-deploy-*)"]
        EAG["ExternalActionGatedExecutor (blocks unregistered & android)"]
    end
    subgraph Prov["packages/providers"]
        REG["WebProviderRegistry (defaultRegistry)"]
        VDP["VercelDeploymentProvider (auto-registered)"]
        SEC["deployment-approval.ts / deployment-store.ts / ssrf-verifier.ts"]
    end
    subgraph Adapters["packages/*-adapter (8 Setup Adapters)"]
        SA["SetupProviderAdapter (GitHub, Vercel, Netlify, Railway, Render, Neon, Supabase, MongoDB)"]
    end

    LC --> REG
    RB --> REG
    PE --> PSE
    PSE -->|registered| REG
    PSE -->|unregistered or android| EAG
    REG --> VDP
    VDP --> SEC
    AP --> SA
```

### Diagram 2: Proposed Integrated Provider Architecture (`DESIGN_PROPOSAL`)
```mermaid
flowchart TB
    subgraph Core["packages/core (Contracts)"]
        PD["ProviderDescriptor [PROPOSED]"]
        WDP["WebDeploymentProvider [EXISTING]"]
        SPA["SetupProviderAdapter [EXISTING]"]
        DPC["DatabaseProviderCapabilities [EXISTING]"]
        MRP["AndroidReleaseProvider [PROPOSED M2/M3]"]
    end
    subgraph Registry["Unified Lookup & Capability Resolver"]
        WPR["WebProviderRegistry + Capability Checks [EXTENDED]"]
        SAR["SetupAdapterRegistry [PROPOSED]"]
    end
    subgraph Runtime["packages/providers"]
        SH["Shared Runtime Helpers (Intent/Audit/SSRF) [PROPOSED]"]
        VDP2["VercelDeploymentProvider [EXISTING]"]
        NDP["Netlify/Railway/Render Runtime [FUTURE]"]
    end

    PD -.-> WDP
    PD -.-> SPA
    PD -.-> MRP
    SPA --> DPC
    WPR --> WDP
    WDP --> VDP2
    WDP --> NDP
    VDP2 --> SH
    NDP --> SH
```

### Diagram 3: Vercel Deployment Sequence (`SOURCE_VERIFIED`)
```mermaid
sequenceDiagram
    participant CLI as apps/cli
    participant PSE as ProviderStepExecutor
    participant Auth as deployment-approval.ts
    participant VDP as VercelDeploymentProvider
    participant Store as deployment-store.ts
    participant API as Vercel REST API

    CLI->>PSE: execute(step, context + DeployApprovalToken)
    PSE->>Auth: verifyDeploymentApprovalToken(token)
    PSE->>Auth: consumeDeploymentApprovalToken(token)
    PSE->>VDP: deploy(request, context)
    VDP->>API: GET /v9/projects/:id (verify GitHub link & repoId)
    VDP->>Store: saveActivePreTriggerIntent(active-web-intent.json)
    VDP->>API: POST /v13/deployments (single attempt + meta fingerprint)
    alt Definitive Rejection (400/401/403/404/422)
        VDP->>Store: recordDeploymentAuditEvent(DEPLOYMENT_REJECTED)
        VDP->>Store: clearActivePreTriggerIntent()
    else Uncertain Error / Timeout (408/409/429/5xx)
        Note over VDP,Store: Preserve active-web-intent.json for reconciliation
    else Created
        loop Poll until READY / ERROR / CANCELED
            VDP->>API: GET /v13/deployments/:id
        end
        VDP->>VDP: verify(finalUrl) [SSRF-pinned HTTPS check]
        VDP->>Store: saveDeploymentRecord() + clearActivePreTriggerIntent()
    end
```

### Diagram 4: Setup Adapter vs. Runtime Provider (`SOURCE_VERIFIED` + `DESIGN_PROPOSAL`)
```mermaid
flowchart LR
    subgraph SetupPhase["Phase 2 Setup (init / preview / apply)"]
        S1["VercelSetupAdapter (id='vercel')"]
        S2["NetlifySetupAdapter (id='netlify')"]
        S3["NeonSetupAdapter (id='neon', category='database')"]
    end
    subgraph RuntimePhase["Runtime Execution (run / rollback / --resume)"]
        R1["VercelDeploymentProvider (provider='vercel')"]
        R2["NetlifyDeploymentProvider [PROPOSED]"]
        R3["No Runtime Deployment (Database)"]
    end
    S1 -. "shared providerId: 'vercel'" .-> R1
    S2 -. "shared providerId: 'netlify'" .-> R2
    S3 -. "no runtime deploy domain" .-> R3
```

### Diagram 5: Capability Resolution Flow (`DESIGN_PROPOSAL`)
```mermaid
flowchart TD
    Req["Caller requests operation (e.g. rollback) for providerId"] --> Has{"Provider registered in WebProviderRegistry?"}
    Has -->|No| Err1["Throw ProviderError('PROVIDER_NOT_REGISTERED')"]
    Has -->|Yes| Cap{"capabilities.supportsRollback === true?"}
    Cap -->|No| Err2["Throw ProviderError('PROVIDER_CAPABILITY_UNSUPPORTED')"]
    Cap -->|Yes| Gate{"Valid ApprovalToken present & Gate 3 permits?"}
    Gate -->|No| Err3["Throw ProviderError('DEPLOYMENT_APPROVAL_REQUIRED' / 'EXTERNAL_ACTIONS_BLOCKED')"]
    Gate -->|Yes| Exec["Execute provider.rollback(request, context)"]
```

### Diagram 6: LaunchFlow Lifecycle Integration (`SOURCE_VERIFIED`)
```mermaid
flowchart LR
    A["ANALYZE (detector)"] --> P["PLAN (workflow-engine + lifecycle)"]
    P --> AP["APPROVE (permissions + deployment-approval)"]
    AP --> E["EXECUTE (pipeline-runner + ProviderStepExecutor)"]
    E --> V["VERIFY (pinned-dispatcher SSRF health check)"]
    V --> R["RECOVER (reconciliation.ts + --resume)"]
```

### Diagram 7: Failure & Recovery Flow (`SOURCE_VERIFIED`)
```mermaid
flowchart TD
    Dispatch["POST /v13/deployments"] -->|400/401/403/404/422| Def["Definitive Rejection: Audit + Clear Intent"]
    Dispatch -->|408/409/429/5xx / Crash| Unc["Uncertain State: Intent Preserved on Disk"]
    Unc --> Resume["launchflow run web --resume"]
    Resume --> Poll["reconcileVercelDeploymentIntent() (5-point check)"]
    Poll -->|Exact 1 Match| Attach["Save DeploymentRecord + Clear Intent"]
    Poll -->|0 or >1 Matches| Manual["Throw REMOTE_DEPLOYMENT_RECONCILIATION_REQUIRED"]
    Manual --> Op["Operator: --reconcile-attach / --reconcile-abort / --force-abandon-intent"]
```

