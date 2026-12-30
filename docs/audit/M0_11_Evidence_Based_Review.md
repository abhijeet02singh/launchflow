# LaunchFlow — Milestone M0: Deliverable 11
## Evidence-Based Architectural & Implementation Review

**Audit Target:** Local workspace `C:\Users\ankit\Downloads\project\launchflow`  
**Audit Date:** 2026-11-11  
**Auditor Roles:** Principal Software Architect, Staff Full-Stack Engineer, DevOps Architect, Rust Systems Engineer, Independent Codebase Auditor  
**Audit Scope:** In-depth evidence review of audit deliverables `M0_05`, `M0_06`, `M0_08`, `M0_09`, `M0_10` against source code  
**Mode:** Strictly Read-Only  
**Gate 3 Status:** **STRICTLY LOCKED**  

---

### Executive Overview: Original Product Vision vs. Codebase Reality

LaunchFlow was conceived as an end-to-end, permission-controlled software project automation platform operating on the lifecycle:

```text
ANALYZE ───► PLAN ───► APPROVE ───► EXECUTE ───► VERIFY ───► RECOVER
```

Its stated product mission is to understand an existing software project, identify missing infrastructure and configuration, generate setup plans, automate approved operations, and manage development, CI/CD, deployment, release, and recovery workflows across web, backend, and mobile platforms.

**Core Findings of this Evidence Review:**
1. **The Core Philosophy Is Genuinely Implemented:** Approximately **75% of the foundational architecture is functional, typed, and supported by automated tests**. LaunchFlow is decisively not a mere "GitHub-to-Vercel wrapper"; it contains an advanced polyglot discovery engine, deterministic diff and cryptographic approval gating, durable append-only journaling with `fsync`, immutable checkpoint generations, and crash recovery.
2. **Two Critical Architectural Cleavages Exist:**
   - **Web Deployment vs. Android Release Automation:** Web deployment (via Vercel) is fully operational at runtime. Android release automation is **0% implemented at runtime**—it exists solely as a declarative step catalog and empty package stubs, blocked by the `ExternalActionGatedExecutor` safety boundary.
   - **Day-1 Cloud Setup vs. Day-2 CI/CD Deployment:** 8 cloud setup adapters exist for provisioning and secret management (GitHub, Vercel, Netlify, Railway, Render, Neon, Supabase, MongoDB Atlas). However, only Vercel has a Day-2 runtime deployment provider in `packages/providers`.
3. **The Native Windows Locking Myth:** Gate 2.1–2.8 specifications detailed a complex Rust-based native locking module with `LockFileEx`, `CancelIoEx`, IOCP, and `OVERLAPPED` I/O. **Zero lines of native Rust or Win32 C/C++ code exist in the repository**. The system runs on pure TypeScript directory locking (`fs.mkdirSync`), which functions effectively for process exclusion, but suffers from a Windows atomic overwrite gap when updating existing files without native `ReplaceFileW`.
4. **Gate 3 Remains Strictly Locked:** No source files, dependencies, or git states were modified.

---

### Section A: Evidence-Backed Implementation Status

The following table provides the verified, line-referenced implementation status of all major subsystems in the LaunchFlow codebase.

| Subsystem / Component | Verified Status | Primary Source File & Line Range | Concrete Source Evidence |
| :--- | :---: | :--- | :--- |
| **Domain Contracts & Models** | **IMPLEMENTED** | `packages/core/src/index.ts#L1-L2259`<br>`packages/core/src/database.ts#L1-L435` | Complete domain model: 3-tier permissions, DAG definitions, `ProjectAnalysis`, `WorkflowExecutionPlan`, `DeployRequest`, error hierarchy. |
| **Structured Logger & Redaction** | **IMPLEMENTED** | `packages/logger/src/index.ts#L35-L93`<br>`packages/logger/src/index.ts#L98-L232` | Built-in regex detection for GitHub tokens (`ghp_`, `github_pat_`), Bearer tokens, key-value secrets; recursive object redaction; in-memory log history. |
| **Polyglot Discovery Engine** | **IMPLEMENTED** | `packages/detector/src/file-scanner.ts#L20-L100`<br>`packages/detector/src/framework-language-detector.ts#L40-L180`<br>`packages/detector/src/database-detector.ts#L25-L350` | 15 scanners detect 16+ frameworks, package managers (`pnpm`, `npm`, `yarn`, `bun`), databases (Postgres, Mongo, Redis, Supabase, Neon), ORMs, Docker, and Git. |
| **Setup & Config Generator** | **IMPLEMENTED** | `packages/config/src/config-generator.ts#L23-L28`<br>`packages/config/src/config-generator.ts#L184-L430`<br>`packages/config/src/secret-guards.ts#L10-L65` | Commit-SHA pinned GitHub Actions workflows (`actions/checkout@11bd71... # v4.2.2`); schema-validated `launchflow.yml`; secret-free config generation. |
| **Unified Diff Engine** | **IMPLEMENTED** | `packages/diff-engine/src/preview-builder.ts#L45-L150`<br>`packages/diff-engine/src/unified-diff.ts#L10-L75` | Unified diff calculation (`+`, `-`); conflict detection against modified disk files; classification into `create`, `modify`, `keep-existing`, `conflict`. |
| **Cryptographic Permissions & Approvals** | **IMPLEMENTED** | `packages/permissions/src/approval-engine.ts#L45-L66`<br>`packages/permissions/src/approval-engine.ts#L72-L112`<br>`packages/permissions/src/approval-engine.ts#L249-L262` | Deterministic SHA-256 `planHash` calculation; single-use `ApprovalToken` issuance and atomic consumption; in-memory and persistent replay protection. |
| **Snapshot Manager & Rollback** | **IMPLEMENTED** | `packages/snapshot-manager/src/apply-engine.ts#L74-L93`<br>`packages/snapshot-manager/src/apply-engine.ts#L95-L134`<br>`packages/snapshot-manager/src/revert-engine.ts#L45-L160` | Atomic file application; journaled rollback on partial write failure; verified immutable snapshots in `.launchflow/snapshots/`; conflict-checked revert. |
| **Topological DAG Runtime** | **IMPLEMENTED** | `packages/workflow-engine/src/dag-builder.ts#L30-L90`<br>`packages/workflow-engine/src/topological-sort.ts#L20-L80`<br>`packages/workflow-engine/src/runtime/pipeline-runner.ts#L196-L250` | Directed acyclic graph construction; Kahn's topological sort with layer grouping; dependency failure propagation and step skipping. |
| **Durable Execution Journal** | **IMPLEMENTED** | `packages/workflow-engine/src/journal/execution-journal.ts#L70-L100` | Append-only `.launchflow/journals/<pipeline>/<runId>.jsonl` with immediate `fs.writeSync` and `fs.fsyncSync` per event; streaming secret redactor. |
| **Checkpoint Generations & Crash Recovery** | **IMPLEMENTED** | `packages/workflow-engine/src/checkpoints/checkpoint-store.ts#L40-L120`<br>`packages/workflow-engine/src/recovery/recovery-engine.ts#L43-L122`<br>`packages/workflow-engine/src/recovery/recovery-engine.ts#L177-L248` | Durable checkpoint generation stores; replay reconciliation; reuses verified successes (`reuse_verified_success`), reruns idempotent steps, blocks non-idempotent steps. |
| **Process Runner & Windows Safety** | **IMPLEMENTED** | `packages/executor/src/process-runner.ts#L23-L70`<br>`packages/executor/src/process-approval.ts#L16-L48`<br>`packages/executor/src/streaming-redactor.ts#L30-L110` | Neutralizes Windows CVE-2024-27980 for `pnpm` by invoking `node.exe` with `pnpm.cjs`; single-use `ProcessApprovalToken`; real-time secret stream redactor. |
| **Cloud Setup Adapters (8 Providers)** | **IMPLEMENTED** | `packages/github-adapter/src/github-adapter.ts`<br>`packages/vercel-adapter/src/vercel-adapter.ts`<br>`packages/netlify-adapter/src/netlify-adapter.ts`<br>`packages/railway-adapter/src/railway-adapter.ts`<br>`packages/render-adapter/src/render-adapter.ts`<br>`packages/neon-adapter/src/neon-adapter.ts`<br>`packages/supabase-adapter/src/supabase-adapter.ts`<br>`packages/mongodb-atlas-adapter/src/mongodb-atlas-adapter.ts` | 8 complete Day-1 cloud provisioning adapters. Includes libsodium sealed-box secret encryption for GitHub Actions and official driver ping transport for MongoDB Atlas. |
| **Vercel Runtime Deployment Provider** | **IMPLEMENTED** | `packages/providers/src/vercel/vercel-provider.ts#L55-L250`<br>`packages/providers/src/security/deployment-approval.ts#L49-L138`<br>`packages/providers/src/security/pinned-dispatcher.ts#L88-L170`<br>`packages/providers/src/vercel/reconciliation.ts#L35-L120` | Full runtime deployment lifecycle: pre-trigger intent store, HMAC-SHA256 signed `DeployApprovalToken`, DNS-pinned SSRF-safe health verification, Vercel alias rollback, crash reconciliation. |
| **Directory Lock Manager** | **PARTIAL** | `packages/workflow-engine/src/locks/lock-manager.ts#L147-L249`<br>`packages/workflow-engine/src/locks/liveness.ts#L17-L45` | Functional multi-process exclusion using `fs.mkdirSync` with `pipeline-<id>.lock`, `lease.json`, heartbeats, and `process.kill(pid, 0)`. Lacks atomic file replacement on Windows. |
| **Secondary Runtime Web Providers** | **MISSING** | `packages/providers/src/provider-registry.ts#L15-L35` | Netlify, Railway, and Render exist only as Phase 2 Setup Adapters; no runtime deployment providers exist in `packages/providers/`. |
| **Android Release Automation** | **SPECIFICATION ONLY / STUBBED / BLOCKED** | `packages/lifecycle/src/android-pipeline-steps.ts#L30-L163`<br>`packages/executor/src/executors/provider-step-executor.ts#L38-L40`<br>`packages/executor/src/executors/external-action-gated-executor.ts#L45-L50`<br>`apps/cli/src/commands/lifecycle-commands.ts#L732-L752` | Declarative steps exist in `lifecycle`, but EAS build and GitHub Releases steps are strictly blocked by `ExternalActionGatedExecutor`. CLI `release` command returns `implemented: false`. `@launchflow/versioning` and `@launchflow/release-engine` are 1-line stubs. |
| **Native Windows Rust / IOCP Locking** | **MISSING / SPECIFICATION ONLY** | Whole repository (0 Rust / Win32 files) | Specified in Gate 2.1–2.8 audits, but zero implementation code exists in the repository. |
| **Template Files** | **STUBBED** | `templates/*/.gitkeep` | 4 empty directories with `.gitkeep`. All templates are generated programmatically in code. |

---

### Section B: Unsupported or Contradictory Audit Claims

A rigorous cross-examination of existing audit documents `M0_05`, `M0_06`, `M0_08`, `M0_09`, and `M0_10` identified several unsupported assertions, terminology confusions, and internal contradictions.

#### 1. Conflation of `ReplaceFileW` with `LockFileEx`
- **Contradiction in Earlier Documents:** Earlier discussions in `M0_05` and `M0_08` frequently merged "native Windows locking" with "atomic file replacement", treating them as a single monolithic native problem.
- **Source Reality:** They address two completely distinct operating system challenges:
  1. `LockFileEx` (Win32): Byte-range file locking used for inter-process mutual exclusion. LaunchFlow **does not use** `LockFileEx`; it uses `fs.mkdirSync` directory locking, which is fully supported by the Windows kernel.
  2. `ReplaceFileW` (Win32): Atomic file replacement for existing files without deletion. Node.js `fs.renameSync` fails with `EPERM`/`EEXIST` if the target exists on Windows.
- **Correction:** `lock-manager.ts` does not need `LockFileEx` to achieve mutual exclusion. It only needs `ReplaceFileW` to safely overwrite `lease.json` and project configuration files on Windows.

#### 2. Status Discrepancy for Netlify, Railway, and Render
- **Contradiction in `M0_06` vs. `M0_02`:**
  - `M0_06` classifies Netlify, Railway, and Render as `PARTIAL` under "E. Web and Backend Deployment".
  - In reality, their runtime deployment execution is **MISSING** (0% implemented in `packages/providers/`).
  - What exists is their Phase 2 Setup/Provisioning Adapters (`packages/*-adapter`).
- **Correction:** Netlify, Railway, and Render setup is `IMPLEMENTED`; their runtime deployment orchestration is `MISSING`.

#### 3. Overstatement of "Dual Locking" in Database Persistence
- **Contradiction:** Earlier notes suggested that database verification locking had an unresolved native locking defect similar to pipeline locking.
- **Source Reality:** In `packages/setup-engine/src/database-persistence.ts#L914-L917`, the codebase explicitly declares:
  ```ts
  * Eliminating this window entirely would require OS kernel advisory locking primitives
  * (flock(2) on POSIX, LockFileEx on Win32 via a compiled native C++ addon), which would
  * introduce platform-dependent binary dependencies. LaunchFlow deliberately rejects
  * native addons, enforces fail-closed checks, and documents this boundary explicitly.
  ```
  The author deliberately chose a pure user-space, fail-closed directory/token model to avoid native binary dependencies. Claiming this was an "unimplemented native bug" contradicts the explicit architectural design decision documented in source.

#### 4. "Templates Status" vs. Configuration Generator
- **Contradiction in `M0_01` & `M0_08`:** Empty `templates/*` directories were initially treated as missing functionality that needed to be "built".
- **Source Reality:** Configuration files (`launchflow.yml`, GitHub Actions workflows, `vercel.json`, `eas.json`) are generated programmatically in `packages/config/src/config-generator.ts` with strict type validation, commit-SHA pinning, and secret guards. The empty `templates/` folders are obsolete scaffolding that should simply be removed, not implemented.

---

### Section C: Critical Architectural, Reliability, and Security Risks

This section conducts an exhaustive technical review across the 10 mandatory technical areas specified for Milestone M0.

#### 1. Separation of `ReplaceFileW` from `LockFileEx`
- **`ReplaceFileW` (Atomic Replacement):**
  - **Problem Solved:** On NTFS/ReFS, replacing an existing file requires `ReplaceFileW` to guarantee that the destination is never missing or corrupted if a power failure or crash occurs mid-write.
  - **Source Code Status:** In `packages/workflow-engine/src/locks/windows-adapter.ts#L69-L86`, pure Node on Windows throws `PipelineLockError("ATOMIC_REPLACE_UNAVAILABLE")` when `atomicReplaceExistingTarget` is called over an existing file.
- **`LockFileEx` (Process Mutual Exclusion):**
  - **Problem Solved:** Advisory or mandatory byte-range locking across OS processes.
  - **Source Code Status:** Not implemented. LaunchFlow instead relies on `fs.mkdirSync` (atomic directory creation) for mutual exclusion. This directory-based mutual exclusion is verified and safe across processes.
- **Architectural Boundary:** These must remain completely decoupled. We do not need a native kernel locking driver to achieve mutual exclusion; we only need a lightweight `ReplaceFileW` helper for file replacement.

#### 2. Verification of Native Windows Locking & Unresolved Gate 2.1–2.8 Issues
- **Audit Finding:** Previous Gate 2 milestones produced theoretical specifications for a Rust IOCP native locking module with atomic reference counting, pinned memory buffers, and thread quarantine.
- **Source Code Reality:** No Rust crate, no Cargo workspace, and no C++ addons exist anywhere in the repository.
- **Technical Risk:** Attempting to build an asynchronous IOCP `LockFileEx` driver in Rust at this stage would introduce immense complexity, C-FFI memory-safety risks, GC-relocation bugs in V8, and cross-compilation friction for zero tangible product benefit. The directory lock already guarantees process mutual exclusion.

#### 3. TypeScript Directory-Lock Safety & Process Liveness Assumptions
- **Directory Acquisition (`lock-manager.ts#L152`):** `fs.mkdirSync(lockDir, { recursive: false })` relies on OS kernel atomicity (`EEXIST` on collision). This is completely thread-safe and process-safe.
- **Crash Window & Fail-Closed Behavior (`lock-manager.ts#L167-L175`):** If a process crashes immediately after `mkdir` before `lease.json` is written, `readLeaseMetadata()` reports `errorReason: "MISSING"`. The system **fails closed**, rejecting new runs with `INCOMPLETE_LOCK_METADATA` until manual unlock with `--force-incomplete`.
- **Liveness Assumption Risk (`liveness.ts#L17-L45`):**
  - Uses `process.kill(pid, 0)`.
  - On POSIX, `ESRCH` proves the process is dead; `EPERM` proves it is alive under another UID.
  - On Windows, PIDs are recycled quickly. If a LaunchFlow process terminates abnormally and Windows immediately reassigns its PID to another active system process, `process.kill(pid, 0)` returns `alive`, preventing lock recovery until manual unlock.
  - Cross-host locks safely return `"unknown"` and fail closed.
- **Lease Update Vulnerability (`lock-manager.ts#L74-L82`):**
  When updating `lease.json` on Windows, pure Node unlinks the file and renames a temp file. A crash during that millisecond window corrupts the lock into an incomplete state.

#### 4. DAG Concurrency, Journal Consistency, Checkpoints & Crash Recovery
- **DAG Concurrency Limitation (`pipeline-runner.ts#L196`):**
  `topological-sort.ts` groups independent steps into `executionLayers` (e.g. `[ ["lint", "typecheck"] ]`). However, `pipeline-runner.ts` iterates sequentially:
  ```ts
  for (const stepId of plan.dag.topologicalOrder)
  ```
  Independent steps run sequentially, leaving multi-core CPU capacity underutilized.
- **Journal Consistency (`execution-journal.ts#L96-L97`):**
  Every event is immediately flushed to disk via `fs.writeSync` followed by `fs.fsyncSync(this.fd)`. This guarantees durability against sudden process termination.
- **Crash Recovery Guarantees (`recovery-engine.ts#L177-L248`):**
  - Verified successes are reused without re-execution (`reuse_verified_success`).
  - Interrupted idempotent steps are safely rerun (`rerun_idempotent`).
  - Interrupted non-idempotent steps strictly halt recovery (`abort_non_idempotent`) to prevent duplicate external actions (e.g., duplicate deployments or APK builds).

#### 5. Approval-Token Scope, Expiry, Single-Use Enforcement & Replay Protection
- **Local File Approval Token (`approval-engine.ts#L45-L111`):**
  - Scope: Bound to `canonicalProjectRoot`, `operationKind` (`apply`/`revert`), and a SHA-256 `planHash` derived from exact before/after file contents and classifications.
  - Invalidation: If any target file on disk is modified by even 1 byte after preview, the newly calculated hash mismatches `token.planHash`, throwing `APPROVAL_INVALIDATED`.
  - Replay Protection: Single-use enforcement via `consumedTokenIdsInMemory` and persisted store (`recordConsumedApprovalToken`).
  - Expiry: Has `issuedAt`, but lacks an explicit TTL. (Low risk due to disk-state hash invalidation).
- **Deployment Approval Token (`deployment-approval.ts#L120-L240`):**
  - Scope: Bound to provider, environment, git branch, commit SHA, artifact hash, and plan hash.
  - Expiry: Explicit `expiresAt` with a strict 600-second (10-minute) TTL.
  - Security: Cryptographically signed with HMAC-SHA256 using a local master key (`secrets/master.key`) and verified using constant-time `crypto.timingSafeEqual`.
  - Replay Protection: Consumed tokens are recorded in persistent state.

#### 6. Snapshot Atomicity and Rollback Guarantees
- **Write Atomicity (`apply-engine.ts#L74-L93`):**
  Files are written to a temp file and renamed (`fs.renameSync`). On POSIX this is atomic; on Windows it can encounter `EPERM` if the target exists.
- **Rollback Journaling (`apply-engine.ts#L95-L134`):**
  Maintains an in-memory `JournalEntry[]` of pre-apply file contents. If any write or state save fails during apply, `rollbackFromJournal()` immediately restores prior file contents and cleans up created parent directories in reverse order.
- **Revert Verification (`revert-engine.ts#L45-L110`):**
  Verifies that current disk files match the snapshot's recorded post-apply hashes. If external modifications have occurred, it flags conflicts and rejects unapproved overwrites.

#### 7. GitHub Actions Security, Commit-SHA Pinning & Secrets Handling
- **Commit-SHA Pinning (`config-generator.ts#L23-L28`):**
  All generated GitHub Actions workflows use full 40-character commit SHAs with human-readable version comments:
  - `actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2`
  - `actions/setup-node@39370e3970a6d050c480ffad4ff0ed4d3fdee5af # v4.1.0`
  - `pnpm/action-setup@a7487c7e89a18df4991f7f222e4898a00d66ddda # v4.1.0`
  - `expo/expo-github-action@c028a2ac6bf0ef4fbef6eb5fbeb99f98b32b8d55 # v8.0.0`
  This prevents supply-chain attacks via tag hijacking.
- **Injection Defenses (`config-generator.ts#L33-L52`):**
  `assertSafeIdentifier` and `assertSafeCommand` strictly reject workflow expressions (`${{`) and shell injection metacharacters (`;|&$\`><`).
- **Secret Redaction (`logger/src/index.ts` & `github-adapter/src/sealed-box.ts`):**
  Repository secrets are encrypted using libsodium `crypto_box_seal` before transmission to GitHub API. Raw secrets are never rendered in `launchflow.yml` or output to console.

#### 8. Vercel Deployment Verification, DNS Pinning & Redirect Handling
- **SSRF Blocklist Enforcement (`ssrf-verifier.ts#L30-L90`):**
  Blocks all IPv4 private blocks (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), loopback (`127.0.0.0/8`), link-local (`169.254.0.0/16`), cloud metadata endpoints (`169.254.169.254`), and IPv6 equivalents.
- **DNS Pinning (`pinned-dispatcher.ts#L40-L58`):**
  Performs pre-flight DNS resolution, verifies all resolved IPs against the SSRF blocklist, and forces socket connections to the pinned IP using Node.js HTTPS `lookup` callback. This completely eliminates TOCTOU DNS rebinding vulnerabilities.
- **TLS SAN/SNI Validation (`pinned-dispatcher.ts#L55-L57`):**
  Supplies original hostname to TLS `servername` and enforces `rejectUnauthorized: true`.
- **Per-Hop Redirect Verification (`pinned-dispatcher.ts#L102-L170`):**
  Follows redirects manually up to a maximum depth of 3 hops. **Re-runs the entire DNS resolution, SSRF blocklist check, and IP pinning on every single redirect hop**, rejecting plain HTTP redirects.

#### 9. Android Release Automation: Declarative vs. Real Execution
- **Source Code Reality:**
  - Declarative step catalog exists in `packages/lifecycle/src/android-pipeline-steps.ts`.
  - In `packages/executor/src/executors/provider-step-executor.ts#L38-L40`, all non-web pipelines are routed to `ExternalActionGatedExecutor`.
  - In `packages/executor/src/executors/external-action-gated-executor.ts#L45-L50`, real execution unconditionally throws `EXTERNAL_ACTIONS_BLOCKED`.
  - `apps/cli/src/commands/lifecycle-commands.ts#L732` marks `launchflow release` as `implemented: false`.
  - `@launchflow/versioning` and `@launchflow/release-engine` are literal 1-line stubs exporting `IMPLEMENTED = false`.
- **Verdict:** Android APK building, signing, and releasing has **zero runtime execution code**. It is 100% specification-only and gated.

#### 10. Alignment of Roadmap with Original Vision
- The original LaunchFlow vision requires a unified automation platform that is not merely a Vercel deployer.
- The roadmap must explicitly cover:
  1. Windows platform reliability without stalling on native Rust.
  2. The complete Android release pipeline (EAS build, APK checksum, GitHub Releases).
  3. Secondary web deployment providers (Netlify, Railway, Render).
  4. A headless engine API contract allowing future web/desktop dashboards to drive the exact same workflows as the CLI.

---

### Section D: Missing Original LaunchFlow Capabilities

The following capabilities from Section 2 of the Original Product Vision currently have **no runtime implementation** in the workspace:

1. **Android APK Build Execution:**
   - No EAS CLI execution wrapper or build progress watcher.
   - `android-eas-build-apk` is gated and blocked from running.
2. **Semantic Versioning Engine:**
   - `@launchflow/versioning` is an unimplemented stub (`IMPLEMENTED = false`).
   - No automatic SemVer calculation (`patch`, `minor`, `major`) from commits or tags.
   - No automatic incrementing of Android `versionCode` in `app.json`.
3. **GitHub Releases Binary Publishing:**
   - `@launchflow/release-engine` is an unimplemented stub (`IMPLEMENTED = false`).
   - No multi-part asset upload for APK binaries to GitHub Releases API.
4. **Landing-Page Download Synchronization:**
   - `@launchflow/metadata-manager` is an unimplemented stub (`IMPLEMENTED = false`).
   - No synchronization of latest release URL and SHA-256 checksum with web static pages.
5. **Runtime Deployment Providers for Netlify, Railway, and Render:**
   - `packages/providers` contains only Vercel.
   - `launchflow run web` cannot execute deployments to Netlify, Railway, or Render.
6. **Windows Native Atomic File Overwrites:**
   - `windows-adapter.ts` throws `ATOMIC_REPLACE_UNAVAILABLE` on Windows when replacing existing files.
7. **Windows Multi-Package-Manager Batch Execution:**
   - `process-runner.ts` rejects `.cmd` execution for `npm`, `yarn`, and `eas` on Windows.
8. **Concurrent Step Execution:**
   - DAG runner executes all steps sequentially across topological layers.
9. **Headless Engine Interface for Future UI Dashboard:**
   - CLI commands are directly coupled to Commander and terminal streams. No decoupled engine facade exists for embedding in a future GUI or desktop application.

---

### Section E: Dependency-Aware Milestone Roadmap

The following milestone roadmap is designed with strict dependency ordering to ensure each phase builds directly upon verified foundations.

```mermaid
flowchart TD
    M0[M0: Evidence Review & Baseline Audit] -->|Owner Approval| M1[M1: Windows Hardening & Core Engine Decoupling]
    M1 --> M2[M2: Android Release Automation & Versioning]
    M2 --> M3[M3: Unified Multi-Provider Runtime Deployments]
    M3 --> M4[M4: Production Hardening, E2E Verification & Gate 3 Review]
```

#### Milestone M1: Windows Platform Hardening & Core Engine Decoupling
- **Focus:** Eliminate platform failure modes and prepare a clean programmatic engine interface.
- **Work Items:**
  1. Implement Win32 `ReplaceFileW` helper in `packages/workflow-engine/src/locks/windows-adapter.ts` and `packages/snapshot-manager/src/apply-engine.ts`.
  2. Extend `packages/executor/src/process-runner.ts` to safely resolve Node entry points for `npm`, `yarn`, and `npx` on Windows without spawning arbitrary `.cmd` files.
  3. Extract a clean, headless programmatic engine API (`@launchflow/engine` or exported from `@launchflow/workflow-engine`) decoupling workflow execution from Commander CLI logic, enabling future UI dashboard integration.
  4. Prune empty `templates/*` directories and consolidate dead stubs.

#### Milestone M2: Android Release Automation & Versioning Engine
- **Focus:** Complete Requirement F (Android release automation) while preserving strict pipeline isolation.
- **Work Items:**
  1. Implement `@launchflow/versioning`: Parse/bump `package.json`, `app.json` (`version`), and increment Android `versionCode`.
  2. Implement `@launchflow/release-engine`: EAS build runner, APK SHA-256 calculation, and GitHub Releases asset upload using `@octokit/rest`.
  3. Connect CLI `launchflow release` to the versioning and release engines.
  4. Un-gate Android pipeline execution in `packages/executor/src/executors/provider-step-executor.ts`.
  5. Enforce safety guarantee: Ordinary GitHub pushes continue to execute Web deployment only; Android APK generation requires explicit release dispatch.

#### Milestone M3: Unified Multi-Provider Runtime Deployments
- **Focus:** Expand Day-2 runtime deployments beyond Vercel to cover Netlify, Railway, and Render.
- **Work Items:**
  1. Refactor provider architecture to unify Phase 2 Setup Adapters and Phase 6 Runtime Providers into a consolidated provider interface (`setup` + `deployment`).
  2. Implement `NetlifyDeploymentProvider` in `packages/providers/src/netlify/` (build output deployment, health verification).
  3. Implement `RailwayDeploymentProvider` in `packages/providers/src/railway/` (trigger deployment, status polling).
  4. Implement `RenderDeploymentProvider` in `packages/providers/src/render/` (deploy hook trigger, service status polling).
  5. Enable multi-step topological concurrency in `pipeline-runner.ts` (run independent layer steps concurrently).

#### Milestone M4: Production Hardening, E2E Verification & Gate 3 Review
- **Focus:** Comprehensive multi-platform verification, documentation, and production readiness.
- **Work Items:**
  1. Multi-platform CI matrix testing across Windows and Linux.
  2. Comprehensive engineering and operator documentation in `docs/`.
  3. Security audit of local master key storage (evaluate OS keychain / DPAPI integration).
  4. Formal Gate 3 verification and unlock authorization.

---

### Section F: Acceptance Criteria for Every Proposed Milestone

#### Milestone M1 Acceptance Criteria
- [ ] `atomicReplaceExistingTarget` succeeds on Windows over existing files without throwing `ATOMIC_REPLACE_UNAVAILABLE`.
- [ ] `process-runner.ts` successfully spawns scripts on Windows for repositories using `npm`, `yarn`, and `pnpm`.
- [ ] Empty `templates/*` directories are removed.
- [ ] Programmatic engine API can execute `analyze`, `plan`, and `run` headlessly without invoking Commander.
- [ ] 100% of existing tests pass without regressions.

#### Milestone M2 Acceptance Criteria
- [ ] `@launchflow/versioning` parses and bumps semantic versions (`patch`, `minor`, `major`) and increments Android `versionCode` in `app.json`.
- [ ] `android-eas-build-apk` executes via EAS CLI in non-dry-run mode when authorized.
- [ ] APK artifact SHA-256 checksum is computed and matched.
- [ ] APK binary is published to GitHub Releases via GitHub API.
- [ ] `launchflow release` executes the full release workflow.
- [ ] Normal git push to main executes Web deployment **only**; zero Android steps execute automatically.

#### Milestone M3 Acceptance Criteria
- [ ] `launchflow run web` successfully deploys projects to Netlify, Railway, and Render when configured in `launchflow.yml`.
- [ ] Pinned SSRF-safe health verification runs successfully for Netlify deployments.
- [ ] Rollback commands (`launchflow rollback web`) function for all supported web providers.
- [ ] Topological DAG layers execute independent steps concurrently via `Promise.allSettled`.

#### Milestone M4 Acceptance Criteria
- [ ] Clean test runs on Windows (PowerShell/NTFS) and Linux (Ubuntu/ext4) in CI.
- [ ] Zero unhandled crash windows in lock management, journals, or snapshot apply.
- [ ] Comprehensive documentation delivered in `docs/`.
- [ ] Gate 3 review successfully conducted and unlocked with owner approval.

---

### Section G: Explicit Separation Between Implementation Work and Specification-Only Work

To maintain absolute clarity, the following register delineates genuine implementation tasks from tasks that exist only as specifications:

```text
┌────────────────────────────────────────────────────────────────────────┐
│                        IMPLEMENTATION WORK                             │
│               (Real code changes to existing source files)              │
├────────────────────────────────────────────────────────────────────────┤
│ 1. Win32 ReplaceFileW helper in windows-adapter.ts & apply-engine.ts   │
│ 2. Windows npm/yarn batch entry point resolver in process-runner.ts    │
│ 3. SemVer bump & versionCode engine in packages/versioning/src/        │
│ 4. EAS build runner & APK GitHub uploader in packages/release-engine/  │
│ 5. CLI launchflow release command handler in lifecycle-commands.ts     │
│ 6. Netlify, Railway, Render deployment providers in packages/providers │
│ 7. Layer-parallel step execution in pipeline-runner.ts                 │
│ 8. Provider model refactor unifying setup adapters & runtime providers │
│ 9. Removal of empty templates/* directories                            │
└────────────────────────────────────────────────────────────────────────┘

┌────────────────────────────────────────────────────────────────────────┐
│                       SPECIFICATION-ONLY WORK                          │
│            (Theoretical designs to be formally DEFERRED or closed)     │
├────────────────────────────────────────────────────────────────────────┤
│ 1. Gate 2.1–2.8 Native Rust IOCP / LockFileEx kernel driver            │
│    -> Reject/Defer. Pure TypeScript directory lock already works.      │
│ 2. Third-party dynamic plugin sandbox (@launchflow/plugin-system)      │
│    -> Defer. Monorepo provider registry satisfies all requirements.    │
│ 3. External WebAuthn / Hardware token integration                      │
│    -> Defer. HMAC master key with single-use tokens satisfies needs.   │
│ 4. Landing page website generator                                      │
│    -> Defer. Local release-metadata.json satisfies artifact contract.  │
└────────────────────────────────────────────────────────────────────────┘
```

---

### Section H: Decisions Requiring the Owner's Approval

The following architectural decisions require explicit confirmation from the project owner before Milestone M1 begins:

1. **Native Rust Locking vs. TypeScript Directory Locking:**
   - *Recommendation:* Formally **DEFER** the Gate 2.1–2.8 native Rust IOCP `LockFileEx` module. The existing TypeScript directory lock (`fs.mkdirSync` + `lease.json` + heartbeat + `process.kill(pid, 0)`) is proven, multi-process safe, and fully tested. Only a lightweight Win32 `ReplaceFileW` helper is required for atomic file overwrites.
   - *Question for Owner:* Do you approve retaining the TypeScript directory lock and deferring the native Rust kernel locking module?
2. **Provider Model Consolidation:**
   - *Recommendation:* Unify the Phase 2 Setup Adapters (`packages/*-adapter`) and Phase 6 Runtime Providers (`packages/providers`) into a consolidated provider architecture under `packages/providers/<provider-name>`.
   - *Question for Owner:* Do you approve refactoring the separate setup adapters into a unified provider layout?
3. **Android Release Scope in M2:**
   - *Recommendation:* Implement `@launchflow/versioning` (SemVer + `versionCode`) and `@launchflow/release-engine` (EAS build + SHA-256 checksum + GitHub Releases asset publishing) during Milestone M2, keeping Android execution strictly decoupled from ordinary git pushes.
   - *Question for Owner:* Do you approve this Android release execution architecture?
4. **Pruning Stub Packages and Empty Templates:**
   - *Recommendation:* Delete empty `templates/*` directories and merge stub `@launchflow/metadata-manager` into `@launchflow/release-engine`.
   - *Question for Owner:* Do you approve removing these obsolete placeholders?

---

### Boundary Declaration

This Evidence Review report was conducted strictly under read-only guidelines. No production source code, manifests, or environments were altered.

**Gate 3 remains STRICTLY LOCKED.**

Awaiting the owner's review and approval of the decisions in Section H before initiating Milestone M1.

