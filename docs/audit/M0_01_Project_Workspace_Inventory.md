# LaunchFlow — Milestone M0: Deliverable 01
## Project Workspace Inventory

**Audit Target:** Local workspace `C:\Users\ankit\Downloads\project\launchflow`  
**Audit Date:** 2026-11-11  
**Auditor Roles:** Principal Software Architect, Staff Full-Stack Engineer, DevOps Architect, Rust Systems Engineer, Independent Codebase Auditor  
**Audit Boundary:** Strictly Read-Only  
**Gate 3 Status:** STRICTLY LOCKED  

---

### 1. Executive Workspace Summary

The inspected workspace is a TypeScript monorepo configured with `pnpm` workspaces (`pnpm-workspace.yaml`). It consists of:
- **1 Application:** `apps/cli` (the Commander-based CLI tool).
- **24 Packages:** Located in `packages/`.
- **4 Template Directories:** `templates/android`, `templates/fullstack`, `templates/github-actions`, `templates/web` (all currently containing empty `.gitkeep` placeholders).
- **1 Comprehensive Test Suite:** 41 test files in `tests/`, plus package-level tests in `packages/mongodb-atlas-adapter/tests` and `packages/supabase-adapter/tests`.
- **Runtime Local State Directory:** `.launchflow/` containing journals, checkpoints, deployment records, and locks generated during previous test or local execution runs.
- **Git Status:** Uninitialized repository (`.git` does not exist; code has not been pushed to GitHub).
- **Native / Rust Modules:** Completely absent. No `Cargo.toml`, `.rs`, `.c`, `.cpp`, `.h`, or precompiled `.node` binary files exist in the repository.

---

### 2. Workspace Tree Inventory

```text
C:\Users\ankit\Downloads\project\launchflow\
├── .gitignore
├── package.json
├── pnpm-lock.yaml
├── pnpm-workspace.yaml
├── README.md
├── tsconfig.base.json
├── tsconfig.json
├── vitest.config.ts
├── .launchflow/                             [Local runtime state & test runs]
│   ├── checkpoints/
│   │   └── web/
│   ├── journals/
│   │   └── web/
│   ├── launchflow-f074c172abfb4080/
│   │   └── deployments/
│   └── locks/
├── apps/
│   └── cli/                                 [@launchflow/cli]
│       ├── package.json
│       ├── tsconfig.json
│       ├── dist/
│       └── src/
│           ├── index.ts
│           └── commands/
│               ├── analyze.ts
│               ├── apply.ts
│               ├── doctor.ts
│               ├── history.ts
│               ├── init.ts
│               ├── lifecycle-commands.ts
│               ├── preview.ts
│               ├── revert.ts
│               ├── rollback.ts
│               └── verify.ts
├── packages/
│   ├── config/                              [@launchflow/config]
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── config-generator.ts
│   │       ├── index.ts
│   │       ├── launchflow-yaml-schema.ts
│   │       └── secret-guards.ts
│   ├── core/                                [@launchflow/core]
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── database.ts
│   │       └── index.ts
│   ├── detector/                            [@launchflow/detector]
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── component-scanner.ts
│   │       ├── database-detector.ts
│   │       ├── deployment-config-detector.ts
│   │       ├── file-scanner.ts
│   │       ├── framework-language-detector.ts
│   │       ├── git-detector.ts
│   │       ├── index.ts
│   │       ├── infra-detector.ts
│   │       ├── intelligence-synthesizer.ts
│   │       ├── monorepo-detector.ts
│   │       ├── package-manager-detector.ts
│   │       ├── polyglot-manifest-detector.ts
│   │       ├── provider-detector.ts
│   │       ├── readiness-evaluator.ts
│   │       └── safe-cli-verifier.ts
│   ├── diff-engine/                         [@launchflow/diff-engine]
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── index.ts
│   │       ├── preview-builder.ts
│   │       └── unified-diff.ts
│   ├── executor/                            [@launchflow/executor]
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── environment-manager.ts
│   │       ├── executable-resolver.ts
│   │       ├── executor-registry.ts
│   │       ├── index.ts
│   │       ├── process-approval.ts
│   │       ├── process-runner.ts
│   │       ├── retry-controller.ts
│   │       ├── step-contracts.ts
│   │       ├── step-runner.ts
│   │       ├── streaming-redactor.ts
│   │       └── executors/
│   │           ├── external-action-gated-executor.ts
│   │           ├── internal-check-executor.ts
│   │           ├── local-file-mutation-executor.ts
│   │           ├── package-script-executor.ts
│   │           └── provider-step-executor.ts
│   ├── github-adapter/                      [@launchflow/github-adapter]
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── github-adapter.ts
│   │       ├── github-client.ts
│   │       ├── index.ts
│   │       └── sealed-box.ts
│   ├── lifecycle/                           [@launchflow/lifecycle]
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── android-pipeline-steps.ts
│   │       ├── index.ts
│   │       ├── stage-catalog.ts
│   │       └── web-pipeline-steps.ts
│   ├── logger/                              [@launchflow/logger]
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       └── index.ts
│   ├── metadata-manager/                    [@launchflow/metadata-manager - STUB]
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       └── index.ts
│   ├── mongodb-atlas-adapter/               [@launchflow/mongodb-atlas-adapter]
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   ├── src/
│   │   │   ├── atlas-client.ts
│   │   │   ├── connection-resolver.ts
│   │   │   ├── errors.ts
│   │   │   ├── index.ts
│   │   │   ├── mongodb-atlas-adapter.ts
│   │   │   ├── official-mongo-transport.ts
│   │   │   └── types.ts
│   │   └── tests/
│   │       └── mongodb-atlas-adapter.test.ts
│   ├── neon-adapter/                        [@launchflow/neon-adapter]
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── connection-resolver.ts
│   │       ├── errors.ts
│   │       ├── index.ts
│   │       ├── neon-adapter.ts
│   │       ├── neon-client.ts
│   │       └── types.ts
│   ├── netlify-adapter/                     [@launchflow/netlify-adapter]
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── index.ts
│   │       ├── netlify-adapter.ts
│   │       ├── netlify-rest-client.ts
│   │       └── types.ts
│   ├── permissions/                         [@launchflow/permissions]
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── approval-engine.ts
│   │       ├── index.ts
│   │       └── path-safety.ts
│   ├── plugin-system/                       [@launchflow/plugin-system - STUB]
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       └── index.ts
│   ├── providers/                           [@launchflow/providers]
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── index.ts
│   │       ├── provider-registry.ts
│   │       ├── types.ts
│   │       ├── security/
│   │       │   ├── deployment-approval.ts
│   │       │   ├── deployment-store.ts
│   │       │   ├── pinned-dispatcher.ts
│   │       │   └── ssrf-verifier.ts
│   │       └── vercel/
│   │           ├── http-transport.ts
│   │           ├── reconciliation.ts
│   │           ├── vercel-client.ts
│   │           ├── vercel-provider.ts
│   │           └── vercel-schema.ts
│   ├── railway-adapter/                     [@launchflow/railway-adapter]
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── index.ts
│   │       ├── railway-adapter.ts
│   │       ├── railway-graphql-client.ts
│   │       └── types.ts
│   ├── release-engine/                      [@launchflow/release-engine - STUB]
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       └── index.ts
│   ├── render-adapter/                      [@launchflow/render-adapter]
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── index.ts
│   │       ├── render-adapter.ts
│   │       ├── render-rest-client.ts
│   │       └── types.ts
│   ├── setup-engine/                        [@launchflow/setup-engine]
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── adapter-contract.ts
│   │       ├── approval-token.ts
│   │       ├── backend-foundation.ts
│   │       ├── backend-intelligence.ts
│   │       ├── credential-broker.ts
│   │       ├── database-foundation.ts
│   │       ├── database-persistence.ts
│   │       ├── execution-session.ts
│   │       ├── hosting-foundation.ts
│   │       ├── index.ts
│   │       ├── mongo-verifier.ts
│   │       ├── plan-builder.ts
│   │       ├── prompt-adapter.ts
│   │       ├── provider-catalog.ts
│   │       ├── recommendation-engine.ts
│   │       ├── service-orchestration.ts
│   │       ├── setup-wizard.ts
│   │       └── state-machine.ts
│   ├── snapshot-manager/                    [@launchflow/snapshot-manager]
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── apply-engine.ts
│   │       ├── index.ts
│   │       ├── revert-engine.ts
│   │       └── state-store.ts
│   ├── supabase-adapter/                    [@launchflow/supabase-adapter]
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   ├── vitest.config.ts
│   │   ├── src/
│   │   │   ├── connection-resolver.ts
│   │   │   ├── errors.ts
│   │   │   ├── index.ts
│   │   │   ├── supabase-adapter.ts
│   │   │   ├── supabase-client.ts
│   │   │   └── types.ts
│   │   └── tests/
│   │       └── supabase-adapter.test.ts
│   ├── vercel-adapter/                      [@launchflow/vercel-adapter]
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── index.ts
│   │       ├── types.ts
│   │       ├── vercel-adapter.ts
│   │       └── vercel-rest-client.ts
│   ├── versioning/                          [@launchflow/versioning - STUB]
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       └── index.ts
│   └── workflow-engine/                     [@launchflow/workflow-engine]
│       ├── package.json
│       ├── tsconfig.json
│       └── src/
│           ├── dag-builder.ts
│           ├── errors.ts
│           ├── index.ts
│           ├── plan-engine.ts
│           ├── plan-hasher.ts
│           ├── step-validator.ts
│           ├── topological-sort.ts
│           ├── checkpoints/
│           │   ├── checkpoint-store.ts
│           │   └── index.ts
│           ├── journal/
│           │   ├── execution-journal.ts
│           │   └── index.ts
│           ├── locks/
│           │   ├── index.ts
│           │   ├── liveness.ts
│           │   ├── lock-manager.ts
│           │   └── windows-adapter.ts
│           ├── recovery/
│           │   ├── index.ts
│           │   └── recovery-engine.ts
│           └── runtime/
│               ├── pipeline-runner.ts
│               └── workspace-runner.ts
├── templates/
│   ├── android/.gitkeep                     [Empty stub]
│   ├── fullstack/.gitkeep                   [Empty stub]
│   ├── github-actions/.gitkeep              [Empty stub]
│   └── web/.gitkeep                         [Empty stub]
├── tests/                                   [41 Test suites]
│   ├── cli.test.ts
│   ├── core-and-logger.test.ts
│   ├── detector.test.ts
│   ├── phase0-stabilization.test.ts
│   ├── phase1-cli-analyzer.test.ts
│   ├── phase1-component-discovery.test.ts
│   ├── phase1-database-discovery.test.ts
│   ├── phase1-infrastructure-discovery.test.ts
│   ├── phase1-intelligence-synthesis.test.ts
│   ├── phase1-provider-readiness.test.ts
│   ├── phase2-backend-foundation.test.ts
│   ├── phase2-backend-intelligence.test.ts
│   ├── phase2-cross-provider-orchestration.test.ts
│   ├── phase2-database-foundation.test.ts
│   ├── phase2-github-adapter.test.ts
│   ├── phase2-hosting-foundation.test.ts
│   ├── phase2-mongo-cli-integration.test.ts
│   ├── phase2-mongo-data-plane-verification.test.ts
│   ├── phase2-mongo-orchestration-integration.test.ts
│   ├── phase2-mongo-persistence.test.ts
│   ├── phase2-mongo-time-integrity.test.ts
│   ├── phase2-mongodb-atlas-adapter.test.ts
│   ├── phase2-neon-adapter.test.ts
│   ├── phase2-netlify-adapter.test.ts
│   ├── phase2-official-mongo-transport.test.ts
│   ├── phase2-railway-adapter.test.ts
│   ├── phase2-render-adapter.test.ts
│   ├── phase2-setup-core.test.ts
│   ├── phase2-supabase-adapter.test.ts
│   ├── phase2-vercel-adapter.test.ts
│   ├── phase4-engine.test.ts
│   ├── phase5-1-dag-plan-engine.test.ts
│   ├── phase5-2-execution-runtime.test.ts
│   ├── phase5-3-final-verification.test.ts
│   ├── phase5-3-recovery-locks.test.ts
│   ├── phase6-2-provider-contracts.test.ts
│   ├── phase6-2-vercel-adapter.test.ts
│   ├── phase6-2-vercel-cli.test.ts
│   ├── phase6-2-vercel-client.test.ts
│   ├── phase6-2-vercel-hardening.test.ts
│   └── setup-engine.test.ts
└── docs/
    ├── .gitkeep
    └── audit/                               [Dedicated audit reports location]
```

---

### 3. Dependencies and Configuration Analysis

#### Root Package Manifest (`package.json`)
- `name`: `launchflow-monorepo`
- `version`: `0.1.0`
- `packageManager`: `pnpm@10.0.0`
- `engines`: `node >= 20.0.0`
- `scripts`:
  - `build`: `pnpm -r build` (runs tsup in each package)
  - `typecheck`: `pnpm -r typecheck` (runs tsc across all packages)
  - `test`: `vitest run`
  - `test:watch`: `vitest`
  - `cli`: `node apps/cli/dist/index.js`
- `devDependencies`:
  - `@types/node`: `^22.10.2`
  - `tsup`: `^8.3.5`
  - `typescript`: `^5.7.2`
  - `vitest`: `^2.1.8`

#### Workspace Manifest (`pnpm-workspace.yaml`)
```yaml
packages:
  - "apps/*"
  - "packages/*"
```

#### TypeScript Configuration
- `tsconfig.base.json`: Base compiler options enforcing strict null checks, ES2022 target, NodeNext module resolution, and composite project references.
- `tsconfig.json`: Root solution configuration referencing all 25 child projects.

---

### 4. Package Classification Summary

| Package Directory | Package Name | Status | Src Files | Role / Purpose |
| :--- | :--- | :---: | :---: | :--- |
| `apps/cli` | `@launchflow/cli` | **Functional** | 11 | CLI entry point (`launchflow`) with Commander-based commands |
| `packages/config` | `@launchflow/config` | **Functional** | 4 | Config generator, schema validation (`launchflow.yml`, workflows) |
| `packages/core` | `@launchflow/core` | **Functional** | 2 | Domain contracts, shared models, error types, permission levels |
| `packages/detector` | `@launchflow/detector` | **Functional** | 15 | Repository scanner, framework, language, database & provider detection |
| `packages/diff-engine` | `@launchflow/diff-engine` | **Functional** | 3 | Unified diff builder, preview generator, conflict detection |
| `packages/executor` | `@launchflow/executor` | **Functional** | 15 | Process runner, executor registry, approval verification, redactor |
| `packages/github-adapter` | `@launchflow/github-adapter` | **Functional** | 4 | GitHub repository setup, API client, libsodium sealed-box encryption |
| `packages/lifecycle` | `@launchflow/lifecycle` | **Functional** | 4 | Lifecycle stage catalog, declarative step definitions (Web & Android) |
| `packages/logger` | `@launchflow/logger` | **Functional** | 1 | Structured logger, secret redaction, audit history trail |
| `packages/metadata-manager` | `@launchflow/metadata-manager` | **STUB** | 1 | 1-line placeholder: `export const IMPLEMENTED = false;` |
| `packages/mongodb-atlas-adapter` | `@launchflow/mongodb-atlas-adapter`| **Functional** | 7 | MongoDB Atlas setup adapter, official MongoDB driver transport |
| `packages/neon-adapter` | `@launchflow/neon-adapter` | **Functional** | 6 | Neon Serverless Postgres setup adapter, branches, connection resolver|
| `packages/netlify-adapter` | `@launchflow/netlify-adapter` | **Functional** | 4 | Netlify setup adapter, site creation, env vars, git linking |
| `packages/permissions` | `@launchflow/permissions` | **Functional** | 3 | 3-tier permission model, path safety, approval token issuance |
| `packages/plugin-system` | `@launchflow/plugin-system` | **STUB** | 1 | 1-line placeholder: `export const IMPLEMENTED = false;` |
| `packages/providers` | `@launchflow/providers` | **Functional** | 12 | Runtime deployment providers (Vercel), security approval & storage |
| `packages/railway-adapter` | `@launchflow/railway-adapter` | **Functional** | 4 | Railway setup adapter, GraphQL client, project/service provisioning |
| `packages/release-engine` | `@launchflow/release-engine` | **STUB** | 1 | 1-line placeholder: `export const IMPLEMENTED = false;` |
| `packages/render-adapter` | `@launchflow/render-adapter` | **Functional** | 4 | Render setup adapter, REST client, services, env vars |
| `packages/setup-engine` | `@launchflow/setup-engine` | **Functional** | 18 | Interactive setup wizard, plan builder, multi-service orchestration |
| `packages/snapshot-manager` | `@launchflow/snapshot-manager` | **Functional** | 4 | State store, atomic config application, snapshot rollback/revert |
| `packages/supabase-adapter` | `@launchflow/supabase-adapter` | **Functional** | 6 | Supabase setup adapter, REST client, pooler & connection resolver |
| `packages/vercel-adapter` | `@launchflow/vercel-adapter` | **Functional** | 4 | Vercel setup adapter (provisioning, project creation, env vars) |
| `packages/versioning` | `@launchflow/versioning` | **STUB** | 1 | 1-line placeholder: `export const IMPLEMENTED = false;` |
| `packages/workflow-engine` | `@launchflow/workflow-engine` | **Functional** | 19 | DAG builder, topo sort, execution journal, checkpoint store, locks |

---

### 5. Native and Windows Binary Artifacts Status

1. **Rust Implementation:** 
   - `Cargo.toml`: **MISSING** (No Cargo workspace or crate manifest found).
   - Rust source files (`*.rs`): **MISSING** (0 files found).
2. **Native Win32 Modules:**
   - C / C++ source or header files (`*.c`, `*.cpp`, `*.h`): **MISSING**.
   - Node-API / prebuilt native addons (`*.node`): **MISSING**.
   - Win32 API calls (`LockFileEx`, `UnlockFileEx`, `CancelIoEx`, `CreateIoCompletionPort`, `GetOverlappedResult`): **COMPLETELY ABSENT FROM SOURCE CODE**.
3. **Current Windows Replacement Hook:**
   - Implemented in TypeScript: `packages/workflow-engine/src/locks/windows-adapter.ts`.
   - Contains a pure TypeScript interface `NativeWindowsReplaceAdapter` and a test registration function `setNativeWindowsReplaceAdapter`.
   - On Windows, if no custom adapter is injected, `atomicReplaceExistingTarget()` fails closed with `PipelineLockError("ATOMIC_REPLACE_UNAVAILABLE")`.

---

### 6. Templates Status

- `templates/android/.gitkeep`: Size 0 bytes. **NO TEMPLATES IMPLEMENTED**.
- `templates/fullstack/.gitkeep`: Size 0 bytes. **NO TEMPLATES IMPLEMENTED**.
- `templates/github-actions/.gitkeep`: Size 0 bytes. **NO TEMPLATES IMPLEMENTED**.
- `templates/web/.gitkeep`: Size 0 bytes. **NO TEMPLATES IMPLEMENTED**.
*(Note: Configuration and GitHub Action workflows are dynamically generated via string concatenation and JSON serialization inside `packages/config/src/config-generator.ts`, not loaded from these template directories).*

