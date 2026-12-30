# LaunchFlow — Milestone M0: Deliverable 09
## Target Architecture Specification

**Audit Target:** Local workspace `C:\Users\ankit\Downloads\project\launchflow`  
**Audit Date:** 2026-11-11  
**Auditor Roles:** Principal Software Architect, Staff Full-Stack Engineer, DevOps Architect  
**Audit Boundary:** Strictly Read-Only  
**Gate 3 Status:** STRICTLY LOCKED  

---

### 1. Architectural Philosophy: Pragmatic Evolution

A major pitfall of software audits is recommending a complete rewrite of working subsystems. The LaunchFlow codebase already possesses **over 25,000 lines of robust, well-tested, high-fidelity TypeScript code**, including state-of-the-art DAG topological planning, durable append-only journaling with fsync, streaming secret redaction, cryptographic single-use approvals, and multi-service cloud setup orchestration.

The Target Architecture therefore follows an evolutionary strategy:
- **Reuse 100% of working components** (Core, Detector, Diff, Permissions, Snapshot, DAG Workflow Runtime, Journal, Checkpoints, Recovery, Logger).
- **Unify fragmented subsystems** (combine Phase 2 Setup Adapters and Phase 6 Runtime Providers into a unified Provider architecture).
- **Close the Android release automation gap** by implementing real versioning, EAS build invocation, and GitHub Releases asset publishing.
- **Harden Windows execution** via a lightweight Win32 `ReplaceFileW` helper and multi-package-manager `.cmd` resolution, avoiding an unnecessary delay on a full Rust IOCP rewrite.

---

### 2. High-Level Target Architecture Diagram

```mermaid
graph TD
    subgraph User_Interface["User Interface Layer"]
        CLI[apps/cli: Commander CLI]
    end

    subgraph Intelligence_and_Planning["Intelligence & Planning Engine"]
        Detector[packages/detector: Polyglot Scanners]
        SetupEngine[packages/setup-engine: Wizard & Multi-Service Planner]
        ConfigGen[packages/config: Immutable SHA Pinned Generator]
    end

    subgraph Verification_and_Safety["Verification & Safety Boundary"]
        DiffEngine[packages/diff-engine: Unified Diff & Conflict Detection]
        Permissions[packages/permissions: Cryptographic Plan Fingerprints & Single-Use Tokens]
        SnapshotMgr[packages/snapshot-manager: State Store & Atomic Rollback Journal]
    end

    subgraph Execution_and_Reliability["Execution & Reliability Runtime"]
        WorkflowEngine[packages/workflow-engine: DAG Topo Sort, Journal, Checkpoints, Recovery]
        LockMgr[packages/workflow-engine/locks: Atomic LockDir & Win32 Replace Adapter]
        Executor[packages/executor: Process Runner, Secret Redactor, Gated Action Boundary]
    end

    subgraph Unified_Provider_Ecosystem["Unified Provider Architecture"]
        ProviderCore[Unified Provider Interface: Setup + Runtime]
        VercelProv[Vercel Provider: Setup + Deploy + Verify + Rollback]
        NetlifyProv[Netlify Provider: Setup + Deploy]
        RenderProv[Render Provider: Setup + Deploy]
        RailwayProv[Railway Provider: Setup + Deploy]
        DBProv[Database Providers: Neon, Supabase, Atlas Ping Transport]
        AndroidProv[Android Release Provider: EAS Build + APK Checksum + GitHub Releases]
    end

    CLI --> Detector
    CLI --> SetupEngine
    SetupEngine --> ConfigGen
    ConfigGen --> DiffEngine
    DiffEngine --> Permissions
    Permissions --> SnapshotMgr
    CLI --> WorkflowEngine
    WorkflowEngine --> LockMgr
    WorkflowEngine --> Executor
    Executor --> ProviderCore
    ProviderCore --> VercelProv
    ProviderCore --> NetlifyProv
    ProviderCore --> RenderProv
    ProviderCore --> RailwayProv
    ProviderCore --> DBProv
    ProviderCore --> AndroidProv
```

---

### 3. Key Target Architectural Improvements

#### 3.1 Unified Provider Architecture
Currently, Vercel exists in two separate locations (`packages/vercel-adapter` and `packages/providers/src/vercel`), while Netlify, Railway, and Render exist only as Phase 2 Setup Adapters.

**Target Provider Interface:**
```ts
export interface LaunchFlowProvider {
  readonly id: string;
  readonly displayName: string;
  readonly capabilities: ProviderCapabilities;

  // Day-1 Setup & Provisioning
  setup?: {
    inspect(context: ProviderInspectionContext): Promise<ProviderResourceStatus>;
    provision(input: ProviderProvisionInput, context: ProviderContext): Promise<ProviderProvisionResult>;
    configureEnvVars(input: ProviderEnvVarInput, context: ProviderContext): Promise<ProviderEnvVarResult>;
  };

  // Day-2 Runtime Deployment & Execution
  deployment?: {
    prepare(request: DeployRequest, context: ProviderContext): Promise<PrepareResult>;
    deploy(request: DeployRequest, context: ProviderContext): Promise<DeployResult>;
    verify(url: string, context: ProviderContext): Promise<VerificationResult>;
    rollback(request: RollbackRequest, context: ProviderContext): Promise<RollbackResult>;
    reconcile(intent: PreTriggerIntent, context: ProviderContext): Promise<ReconciliationResult>;
  };
}
```
This enables:
1. Standardized CLI commands across all providers (`launchflow run web --provider netlify`).
2. Code reuse between setup credential handling and runtime deployment API calls.
3. Clean provider packaging under `packages/providers/<provider-name>`.

---

#### 3.2 Concrete Android Release Automation Design
To complete Requirement F without compromising the safety invariant:
1. **Pipeline Isolation:** Android APK releases remain in Pipeline B (`android`), triggered **only** via `launchflow release` or explicit GitHub Actions `workflow_dispatch`. Normal git pushes will **never** trigger Android APK builds.
2. **Implement `@launchflow/versioning`:**
   - Read/write `package.json`, `app.json` (`expo.version`), and Android `versionCode`.
   - Calculate semantic version bumps: `patch`, `minor`, `major`.
   - Validate version monotonicity against Git tags.
3. **Implement `@launchflow/release-engine`:**
   - Connects to EAS CLI (`npx eas-cli build --platform android --profile <profile> --non-interactive --wait`).
   - Retrieves the generated remote APK download URL.
   - Computes SHA-256 checksum of the APK artifact.
   - Uploads APK asset and release notes to GitHub Releases using `@octokit/rest` / GitHub Releases API.
   - Updates local `release-metadata.json` with the published release version and SHA-256 checksum.

---

#### 3.3 Windows Hardening Architecture (Without Blocking on Native Rust IOCP)
To resolve CRITICAL findings SEC-01, SEC-03, and SEC-05 without stalling development:
1. **Lightweight Win32 `ReplaceFileW` Helper:**
   - Provide a small Node-API addon (or precompiled C utility / PowerShell fallback) that invokes the Win32 `ReplaceFileW` API directly from `kernel32.dll`.
   - This provides true atomic file overwrites on NTFS without the unlinking crash window.
2. **Multi-Package-Manager Batch Resolution:**
   - Extend `packages/executor/src/process-runner.ts` to locate and execute Node entry points for all standard tools:
     - `pnpm` → `pnpm/bin/pnpm.cjs`
     - `npm` → `npm/bin/npm-cli.js`
     - `npx` → `npm/bin/npx-cli.js`
     - `yarn` → `yarn/bin/yarn.js`
     - `eas` → `eas-cli/bin/run`
   - Spawns them using `process.execPath` (node.exe) with `shell: false`, completely eliminating Windows batch command injection risks while supporting all major package managers.
3. **Directory Locking Retention:**
   - Retain the proven TypeScript directory locking mechanism (`.launchflow/locks/pipeline-<id>.lock` + `lease.json` + `process.kill(pid, 0)` liveness).
   - Multi-process mutual exclusion is already verified across dozens of concurrent tests.
   - Defer the full Rust IOCP native driver to an advanced scalability milestone after core platform completion.

---

#### 3.4 Concurrency-Enhanced DAG Execution
In `packages/workflow-engine/src/runtime/pipeline-runner.ts`, enhance layer execution:
```ts
// For each topological execution layer:
for (const layer of plan.dag.executionLayers) {
  // Execute all independent steps within the layer concurrently
  const stepPromises = layer.map((stepId) => executeStep(stepId));
  await Promise.all(stepPromises);
}
```
- Steps within the same layer (e.g. `lint`, `typecheck`, `test`) run in parallel.
- Dependent steps in subsequent layers (e.g. `build`, `deploy`) wait until all upstream dependencies succeed.
- Isolated output streams are buffered per step and merged into the main log upon completion.

