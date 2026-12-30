# LaunchFlow — Milestone M0: Deliverable 03
## Core Architecture Audit

**Audit Target:** Local workspace `C:\Users\ankit\Downloads\project\launchflow`  
**Audit Date:** 2026-11-11  
**Audit Boundary:** Strictly Read-Only  
**Gate 3 Status:** STRICTLY LOCKED  

---

### 1. Architectural Overview & Operating Philosophy

The LaunchFlow platform is built on a strict operational lifecycle:

```text
ANALYZE ───► PLAN ───► APPROVE ───► EXECUTE ───► VERIFY ───► RECOVER
```

The system enforces several foundational invariants:
1. **Safety Boundaries & Separation of Concerns:**
   - Web/backend workflows (`web`) and Android application releases (`android`) are strictly separated into independent pipelines.
   - External deployment actions are gated by explicit cryptographic approvals and fail closed.
2. **Durability & Crash Recovery:**
   - Multi-process mutual exclusion via atomic pipeline locks.
   - Append-only execution journaling (`run-*.jsonl`) with fsync and streaming secret redaction.
   - Immutable checkpoint store generations (`generation-<N>.json`).
   - Idempotency-aware recovery: verified steps are reused, idempotent steps are rerun, non-idempotent steps require manual confirmation or abort.
3. **Dual Lifecycle Architecture:**
   - **Phase 2 Setup & Provisioning:** Day-0 to Day-1 cloud provisioning, repository setup, database creation, and GitHub Actions workflow generation.
   - **Phase 5 & 6 Workflow & Runtime:** Day-2 CI/CD execution, DAG topological evaluation, process execution, runtime deployment to hosting platforms (Vercel), and rollback.

---

### 2. Detailed Component-by-Component Audit

```mermaid
graph TD
    subgraph Discovery_and_Plan["Discovery & Planning"]
        CLI[apps/cli] --> Detector[packages/detector]
        CLI --> SetupEngine[packages/setup-engine]
        Detector --> Core[packages/core]
        SetupEngine --> Config[packages/config]
    end

    subgraph Permission_and_Diff["Verification & Approval"]
        Config --> DiffEngine[packages/diff-engine]
        DiffEngine --> Permissions[packages/permissions]
        Permissions --> SnapshotMgr[packages/snapshot-manager]
    end

    subgraph DAG_and_Runtime["Execution Runtime"]
        CLI --> WorkflowEngine[packages/workflow-engine]
        WorkflowEngine --> Lifecycle[packages/lifecycle]
        WorkflowEngine --> Executor[packages/executor]
        Executor --> Providers[packages/providers]
        WorkflowEngine --> LockManager[workflow-engine/locks]
        WorkflowEngine --> Journal[workflow-engine/journal]
        WorkflowEngine --> Recovery[workflow-engine/recovery]
    end
```

---

#### Component 1: Project Analyzer
- **Package:** `@launchflow/detector` (`packages/detector`)
- **Primary Source Files:** `src/index.ts`, `src/framework-language-detector.ts`, `src/database-detector.ts`, `src/infra-detector.ts`, `src/component-scanner.ts`, `src/intelligence-synthesizer.ts`.
- **What it does:** Performs 100% read-only inspection of a project repository to extract frameworks, languages, package managers, databases, ORMs, existing hosting configurations, and CI/CD workflows.
- **How it works:**
  - `file-scanner.ts` scans the directory tree with depth limits and ignore rules (`node_modules`, `.git`, `dist`).
  - `framework-language-detector.ts` inspects `package.json` dependencies and source files for framework markers (Next.js, Vite, React, Vue, Svelte, Astro, Angular, NestJS, Express, Fastify, Expo, React Native).
  - `database-detector.ts` checks for PostgreSQL, MongoDB, MySQL, Redis, Supabase, Neon, Prisma, Drizzle, Mongoose, TypeORM.
  - `git-detector.ts` reads `.git/config` and `.git/HEAD` to determine repository URL, branch, and GitHub owner/repo.
  - `intelligence-synthesizer.ts` aggregates findings into `ProjectAnalysis` and evaluates build/test/lint readiness.
- **Dependencies:** `@launchflow/core`, `@launchflow/logger`.
- **Functional Status:** **FULLY FUNCTIONAL**.
- **What is missing:** Rust and native C/C++ project deep inspection is limited to manifest detection (`polyglot-manifest-detector.ts`), without deep toolchain inspection.

---

#### Component 2: Setup / Configuration Generator
- **Package:** `@launchflow/config` (`packages/config`)
- **Primary Source Files:** `src/config-generator.ts`, `src/launchflow-yaml-schema.ts`, `src/secret-guards.ts`.
- **What it does:** Generates `launchflow.yml`, GitHub Actions workflow YAML files (`launchflow-web.yml`, `launchflow-android.yml`), and hosting configuration files (`vercel.json`, `netlify.toml`, `railway.json`, `render.yaml`, `eas.json`, `app.json`, `release-metadata.json`).
- **How it works:**
  - Consumes a validated `SetupPlan` from `setup-engine`.
  - Serializes `launchflow.yml` using `yaml`.
  - Formats GitHub Actions workflows using commit-SHA pinned actions (`PINNED_GITHUB_ACTIONS`) to prevent tag-hijacking.
  - Runs `secret-guards.ts` to ensure no raw secrets or tokens are ever embedded in the generated configs.
- **Dependencies:** `@launchflow/core`, `@launchflow/logger`, `yaml`.
- **Functional Status:** **FULLY FUNCTIONAL**.
- **What is missing:** Template files in `templates/*` are completely empty. Config generation is hardcoded via TypeScript string concatenation rather than template interpolation.

---

#### Component 3: Planner
- **Packages:** `@launchflow/setup-engine` (`packages/setup-engine/src/plan-builder.ts`) and `@launchflow/workflow-engine` (`packages/workflow-engine/src/plan-engine.ts`).
- **What it does:**
  - Day-1 Setup Planner: Creates `SetupPlan` (`WebSetupPipelinePlan` and `AndroidSetupPipelinePlan`) during `launchflow init`.
  - Day-2 Workflow Planner: Compiles `launchflow.yml` into a deterministic, validated `WorkflowExecutionPlan` with DAG topological ordering during `launchflow plan` and `launchflow run`.
- **How it works:**
  - `plan-engine.ts` loads steps from `packages/lifecycle`, calculates DAG dependencies, verifies that inputs match available stage outputs, and computes a SHA-256 `planHash`.
- **Dependencies:** `@launchflow/core`, `@launchflow/config`, `@launchflow/lifecycle`.
- **Functional Status:** **FULLY FUNCTIONAL**.
- **What is missing:** No dynamic DAG re-planning based on runtime environment variables or external API responses.

---

#### Component 4: Diff Engine
- **Package:** `@launchflow/diff-engine` (`packages/diff-engine`)
- **Primary Source Files:** `src/preview-builder.ts`, `src/unified-diff.ts`.
- **What it does:** Generates unified diffs between proposed generated configuration files and existing files on disk. Detects conflicts and existing user customizations.
- **How it works:**
  - Compares existing file content and SHA-256 hash with proposed content.
  - Classifies actions as `create`, `modify`, `keep-existing`, or `conflict`.
  - Formats standard unified diffs with line-by-line additions and deletions.
- **Dependencies:** `@launchflow/core`, `@launchflow/logger`, `@launchflow/permissions`.
- **Functional Status:** **FULLY FUNCTIONAL**.
- **What is missing:** Semantic AST-aware diffing for YAML/JSON; relies on line-based textual diffing.

---

#### Component 5: Approval System
- **Packages:** `@launchflow/permissions` (`packages/permissions/src/approval-engine.ts`) and `@launchflow/providers` (`packages/providers/src/security/deployment-approval.ts`).
- **What it does:** Enforces strict permission controls before any modifying action occurs.
- **How it works:**
  - **Local Write Approval:** `approval-engine.ts` calculates a cryptographic SHA-256 fingerprint (`planHash`) bound to schema version, operation kind (`apply`/`revert`), permission level (`local-write`), project root, and file hashes. Issues single-use `ApprovalToken`.
  - **Local Process Approval:** `packages/executor/src/process-approval.ts` issues `ProcessApprovalToken` bound to exact executable, args, and working directory before spawning child processes.
  - **External Deployment Approval:** `packages/providers/src/security/deployment-approval.ts` issues HMAC-SHA256 signed `DeployApprovalToken` and `RollbackApprovalToken` using a 256-bit local master key (`secrets/master.key`). Consumed tokens are recorded to prevent replay attacks.
- **Dependencies:** `@launchflow/core`, `@launchflow/snapshot-manager`.
- **Functional Status:** **FULLY FUNCTIONAL & HIGHLY RIGOROUS**.
- **What is missing:** Hardware security key / WebAuthn / KMS integration; keys are stored locally on disk (`0o600`).

---

#### Component 6: Apply / Revert Engine
- **Package:** `@launchflow/snapshot-manager` (`packages/snapshot-manager`)
- **Primary Source Files:** `src/apply-engine.ts`, `src/revert-engine.ts`, `src/state-store.ts`.
- **What it does:** Atomically applies approved configuration files to disk with automatic journal rollback on failure, and restores prior states from immutable snapshot records.
- **How it works:**
  - `applyApprovedChanges()` validates the single-use `ApprovalToken`, verifies file hashes, writes files atomically, saves a snapshot record (`.launchflow/snapshots/<id>.json`), and updates `.launchflow/history.jsonl`.
  - On write error, it restores all previously modified files from its in-memory journal.
  - `revertSnapshot()` loads a verified snapshot, verifies that no external modifications occurred, requires single-use revert approval, and restores prior file contents.
- **Dependencies:** `@launchflow/core`, `@launchflow/diff-engine`, `@launchflow/permissions`.
- **Functional Status:** **FULLY FUNCTIONAL**.
- **What is missing:** Git commit generation upon apply/revert (only modifies working tree files directly).

---

#### Component 7: DAG Workflow Runtime
- **Package:** `@launchflow/workflow-engine` (`packages/workflow-engine`)
- **Primary Source Files:** `src/dag-builder.ts`, `src/topological-sort.ts`, `src/runtime/pipeline-runner.ts`, `src/runtime/workspace-runner.ts`.
- **What it does:** Orchestrates and executes the step dependency graph in topological order.
- **How it works:**
  - `dag-builder.ts` builds graph nodes and edges.
  - `topological-sort.ts` groups independent steps into concurrent execution layers using Kahn's algorithm.
  - `pipeline-runner.ts` sequentially executes layers, checking locks before each step, persisting journal events, updating checkpoint generations, and skipping downstream steps if upstream dependencies fail.
- **Dependencies:** `@launchflow/core`, `@launchflow/executor`, `@launchflow/logger`.
- **Functional Status:** **FULLY FUNCTIONAL**.
- **What is missing:** True multi-worker parallel execution of independent steps within a layer (currently executed in sequential order across steps).

---

#### Component 8: Lock Manager
- **Package:** `@launchflow/workflow-engine` (`packages/workflow-engine/src/locks/`)
- **Primary Source Files:** `lock-manager.ts`, `liveness.ts`, `windows-adapter.ts`.
- **What it does:** Provides mutual exclusion for pipeline executions (`pipeline-web.lock`, `pipeline-android.lock`).
- **How it works:**
  - Creates atomic lock directory using `fs.mkdirSync()` with `lease.json` (PID, hostname, runId, leaseId, timestamps).
  - Starts background heartbeat interval to refresh `expiresAt` in `lease.json`.
  - Checks process liveness via `process.kill(pid, 0)`: ESRCH = dead, EPERM = alive, cross-host = unknown (fail-closed).
  - Allows automatic stale lock takeover only when PID is confirmed dead AND lease expiration time has passed.
- **Dependencies:** `@launchflow/core`.
- **Functional Status:** **FUNCTIONAL IN PURE TYPESCRIPT / NODE.JS**.
- **What is missing:** **CRITICAL GAP**: Native Win32 API locking (`LockFileEx`, `UnlockFileEx`, `CancelIoEx`, IOCP, OVERLAPPED) and Rust implementation are **COMPLETELY MISSING**. On Windows, `windows-adapter.ts` throws `PipelineLockError("ATOMIC_REPLACE_UNAVAILABLE")` when attempting atomic file replacement if no custom adapter is injected.

---

#### Component 9: Execution Journal
- **Package:** `@launchflow/workflow-engine` (`packages/workflow-engine/src/journal/`)
- **Primary Source Files:** `execution-journal.ts`, `index.ts`.
- **What it does:** Append-only durable record of pipeline execution events.
- **How it works:**
  - Writes to `.launchflow/journals/<pipeline>/<runId>.jsonl`.
  - Issues `fs.fsyncSync` after every event to guarantee durability before next step execution.
  - Integrates streaming secret redactor to prevent sensitive tokens from entering the journal.
- **Dependencies:** `@launchflow/core`, `@launchflow/logger`.
- **Functional Status:** **FULLY FUNCTIONAL**.
- **What is missing:** Journal log compression/rotation for very large runs.

---

#### Component 10: Recovery Engine
- **Package:** `@launchflow/workflow-engine` (`packages/workflow-engine/src/recovery/`)
- **Primary Source Files:** `recovery-engine.ts`, `index.ts`.
- **What it does:** Inspects journals and checkpoint stores after a crash or failure to determine whether and how a run can be resumed.
- **How it works:**
  - Loads latest `CheckpointGeneration` and replays remaining journal events.
  - Validates that recorded `planHash` matches the current plan hash.
  - Categorizes steps:
    - Succeeded steps: `reuse_verified_success`.
    - Interrupted idempotent steps: `rerun_idempotent`.
    - Interrupted conditionally-idempotent steps: requires explicit operator approval (`--allow-conditional`).
    - Interrupted non-idempotent steps: strictly aborts (`abort_non_idempotent`) to prevent duplicate external actions.
- **Dependencies:** `@launchflow/core`, `../checkpoints/checkpoint-store.js`, `../journal/execution-journal.js`.
- **Functional Status:** **FULLY FUNCTIONAL**.
- **What is missing:** Dynamic compensation/undo actions for interrupted non-idempotent steps.

---

#### Component 11: Secure Executor
- **Package:** `@launchflow/executor` (`packages/executor`)
- **Primary Source Files:** `process-runner.ts`, `process-approval.ts`, `streaming-redactor.ts`, `executable-resolver.ts`, `executors/*`.
- **What it does:** Spawns child processes, validates executable paths, enforces approvals, and redacts sensitive output.
- **How it works:**
  - Requires `ProcessApprovalToken` before spawning.
  - Resolves Windows `.cmd`/`.bat` files safely for pnpm by invoking `process.execPath` (node.exe) with `bin/pnpm.cjs`, bypassing `cmd.exe` to neutralize Windows command injection CVE-2024-27980.
  - Redacts tokens from stdout/stderr chunks in real-time.
  - Enforces strict safety boundary: `ExternalActionGatedExecutor` blocks real execution of external actions in Phase 5.2.
- **Dependencies:** `@launchflow/core`, `@launchflow/logger`.
- **Functional Status:** **FULLY FUNCTIONAL**.
- **What is missing:** On Windows, direct execution of `.cmd` files for package managers other than `pnpm` (such as `npm.cmd`, `yarn.cmd`, or `eas.cmd`) is blocked and throws `PROCESS_SPAWN_FAILED`.

---

#### Component 12: Provider Adapters
- **Packages:**
  - Setup Adapters (Phase 2): `packages/vercel-adapter`, `packages/netlify-adapter`, `packages/railway-adapter`, `packages/render-adapter`, `packages/neon-adapter`, `packages/supabase-adapter`, `packages/mongodb-atlas-adapter`, `packages/github-adapter`.
  - Runtime Deployment Providers (Phase 6.2): `packages/providers/src/vercel/`.
- **What it does:**
  - Setup adapters provision projects, configure environment variables, link Git repos, and verify database connectivity.
  - Runtime deployment providers trigger deployments, poll build status, execute pinned SSRF-safe health verification, and perform deployment rollbacks.
- **Dependencies:** `@launchflow/core`, `@launchflow/logger`.
- **Functional Status:**
  - Setup Adapters: **ALL 8 ARE FULLY FUNCTIONAL**.
  - Runtime Deployment: **ONLY VERCEL IS FUNCTIONAL**. Netlify, Railway, Render, and EAS have **NO RUNTIME DEPLOYMENT IMPLEMENTATION**.
- **What is missing:**
  - Runtime deployment adapters for Netlify, Railway, Render.
  - Android release/EAS build provider adapter.
  - GitHub Releases APK upload provider adapter.

---

#### Component 13: CLI Entry Points
- **Package:** `@launchflow/cli` (`apps/cli`)
- **Primary Source Files:** `src/index.ts`, `src/commands/*.ts`.
- **What it does:** Commander-based CLI providing user interaction, JSON output flags, verbose logging, and non-interactive CI flags.
- **Functional Status:** **FULLY FUNCTIONAL** for all commands except `launchflow release`.

---

#### Component 14: Backend / API & Frontend Status
- **Audit Finding:**
  - **No Web Frontend Application Exists:** There is no web dashboard, React UI, Next.js dashboard, or Electron desktop frontend in the repository.
  - **No Standalone HTTP/REST Backend Service Exists:** LaunchFlow currently operates purely as a local CLI tool and library monorepo.
  - The repository contains domain models and analyzers for inspecting user backend projects (`backend-foundation.ts`, `backend-intelligence.ts`), but LaunchFlow itself does not run a persistent server daemon or API gateway.

