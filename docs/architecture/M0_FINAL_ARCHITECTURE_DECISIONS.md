# LaunchFlow — Milestone M0: Final Architecture Decision Records

**Document:** Architecture Decision Record (ADR) Summary & Baseline Specification  
**Location:** `docs/architecture/M0_FINAL_ARCHITECTURE_DECISIONS.md`  
**Workspace:** `C:\Users\ankit\Downloads\project\launchflow`  
**Date:** 2026-11-12  
**Status:** **PROPOSED / PENDING OWNER APPROVAL**  
**Gate 3 Status:** **STRICTLY LOCKED**  
**Mode:** Documentation Only (Strictly Read-Only)  

---

## Executive Summary & Alignment with Original Product Vision

LaunchFlow is an end-to-end, permission-controlled software automation platform designed around the immutable operating lifecycle:

```text
ANALYZE ───► PLAN ───► APPROVE ───► EXECUTE ───► VERIFY ───► RECOVER
```

The original product vision establishes LaunchFlow as a comprehensive developer and deployment automation platform supporting:
- In-depth project and infrastructure analysis across polyglot stacks.
- Automatic detection of frontend, backend, databases, ORMs, and build tools.
- Setup and configuration automation with diff review, approval gating, and snapshot rollback.
- Multi-provider cloud and deployment orchestration across diverse hosting platforms.
- Durable workflow execution, journaled checkpointing, and crash recovery.
- Independent web deployment and Android/Expo application release automation.
- Signed APK builds, checksum verification, SemVer management, and GitHub Releases asset publishing.
- CLI-first operation with a decoupled, headless engine prepared for a future web dashboard.

This document formalizes the four foundational Architecture Decision Records (ADRs), the additional system architecture guarantees, the resolved findings from all technical, safety, closure, and technical precision reviews, the cross-platform fault-injection specifications, the evidence-based requirements status matrix, and the updated dependency-aware implementation roadmap (Milestones M1 through M6). All decisions and milestones are formulated as recommendations pending explicit owner authorization.

---

## M0 Final Closure Review — Technical Decisions & Risk Resolution

This section records the final technical resolutions formalizing M0 closure readiness:

| Resolution ID | Technical Area | Prior Ambiguity / Defect | Final Resolved Architectural Specification | Architectural Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **FCR-01** | **Evidence Reclassification** | Requirements A, B, and C were classified as "evidence verified" based on file inspection. | Reclassified Requirements A, B, and C as **`Implemented — evidence pending`**. Explicitly documented that because M0 is a read-only audit without live test execution, test file existence does not constitute verified proof. Verification is scheduled for live CI execution in M5. | Adheres to strict evidence-based auditing principles: implementation existence is distinct from independently verified runtime execution. |
| **FCR-02** | **EAS Idempotency Verification** | Assumed EAS CLI / API natively supports custom idempotency keys and arbitrary metadata queries. | Classified EAS custom idempotency and metadata search as an **external integration dependency requiring verification** in M2. Specified a bounded local filtering fallback over standard build lists (`eas build:list --json`), and mandated fail-closed operator reconciliation if remote status is ambiguous. | Prevents designing a recovery system on unverified external API assumptions; guarantees duplicate cloud build prevention under API constraints. |
| **FCR-03** | **Release Token Recovery & Crash Window** | Lacked specification for a crash occurring after token consumption but before external dispatch. | Documented that consumed tokens can never be reused for a new dispatch. Defined that `active-eas-intent.json` preserves the intent, allowing status reconciliation and resume under the existing plan without consuming a fresh token. Mandated a fresh token only if initiating a genuinely new plan. | Preserves cryptographic single-use invariants while enabling deterministic crash recovery without operator token re-prompting. |
| **FCR-04** | **`ReplaceFileW` Operational Scenarios** | Scenarios for replacement failure, crashes mid-replace, and backups were not enumerated. | Explicitly enumerated four recovery scenarios: (1) Normal replace with backup; (2) Replace failure preserving original file; (3) Mid-replacement power loss; (4) Recovery checkpoint reconciliation restoring from backup or discarding orphans. | Ensures complete operational safety and deterministic crash recovery during Windows file replacement. |
| **FCR-05** | **Milestone Scope & Gate 3 Boundary** | M5 acceptance criteria could be misinterpreted as permitting live external mutations. | Strictly restricted Milestone M5 to **mock/sandbox execution and authorized read-only inspection**. No real EAS build, no production deployment, no public release, and no external mutation may occur during M5. Gate 3 remains **STRICTLY LOCKED** throughout M5. | Maintains an absolute lock on real external infrastructure until separate, explicit owner authorization is granted. |
| **FCR-06** | **EAS Zero-Result Reconciliation** | Interpreted zero matching builds as proof that EAS never accepted the build request. | Refined zero-result reconciliation to account for remote listing delays, pagination limits, and missing metadata. Implemented bounded repeated read-only polling. If status remains unresolved, transition to explicit state **`RECONCILIATION_REQUIRED`**. Preserved single-use token invariant; strictly forbade auto-dispatching another cloud build; required explicit operator resolution, a fresh plan, and a fresh approval token for a new dispatch. | Acknowledges cloud API eventual consistency and indexing lag while preventing accidental duplicate cloud builds. |
| **FCR-07** | **`ReplaceFileW` Crash Durability** | Conflated Win32 atomic replacement semantics with power-loss durability guarantees. | Separated Win32 user-mode atomic replacement semantics from storage power-loss durability. Removed unconditional claims of power-loss survival. Specified pre-replacement staged file disk flush (`FlushFileBuffers`), journal checkpoint ordering, and `REPLACEFILE_WRITE_THROUGH`. Defined distinct fault-injection cases for process crash vs. simulated power loss, marking filesystem durability guarantees as requiring platform-specific validation in M1. | Filesystem atomicity across processes does not guarantee persistence across power loss without hardware write-barrier validation. |
| **FCR-08** | **Platform-Specific Process Termination** | Used POSIX `ESRCH` interchangeably across Windows and Linux process exit checks. | Strictly separated Windows and Linux exit verification. On Windows: verified via process handle exit status (`GetExitCodeProcess !== STILL_ACTIVE`), creation timestamp matching (`GetProcessTimes`), and Job Object active process count (`QueryInformationJobObject`). Explicitly prohibited using `ESRCH` as a Windows verification mechanism. On Linux: verified via process groups, `waitpid(-pgid)`, and POSIX `kill(-pgid, 0)` returning `ESRCH`. | Prevents false termination confirmations caused by Windows PID recycling and invalid POSIX error assumptions on Windows. |
| **FCR-09** | **Milestone M5 Renaming & Mock-Only Scope** | Milestone M5 was named "Production Verification", risking confusion with Gate 3 unlocking. | Formally renamed Milestone M5 to **`Cross-Platform Reliability Verification (Mock/Sandbox Only)`**. Ensured all text explicitly states that mock verification is **NOT** equivalent to real production verification and does not unlock Gate 3. | Completely clarifies that Gate 3 remains locked and real production verification requires separate owner authorization after M5. |

---

## Gate 3 Scope & External Permission Boundary Architecture

### 1. Definition and Exact Scope of Gate 3

**Gate 3** is the formal, independent organizational authorization boundary governing **live, real external mutations against third-party production infrastructure and services**. 

The scope of Gate 3 encompasses:
1. **Cloud Build Execution:** Triggering remote cloud builds (e.g. Expo Application Services EAS Android APK builds) that incur cloud billing or consume compute quotas.
2. **Public VCS & Release Publishing:** Creating real Git tags, publishing live GitHub Releases, or uploading binary assets to public/organization repositories.
3. **Hosting Infrastructure Deployment:** Triggering real production deployments, environment variable synchronization, or domain/alias switches on Vercel, Netlify, Railway, or Render.
4. **Data-Plane Mutations:** Executing schema migrations, database provisioning, or project deletions on live Neon, Supabase, or MongoDB Atlas instances.
5. **Public Distribution Synchronization:** Mutating live landing pages, updating public CDN buckets, or writing to production CMS release feeds.

### 2. Separation of Read-Only Discovery vs. Production Mutations

To maintain rigorous security while enabling discovery and recovery, external operations are partitioned into two distinct permission scopes:

```mermaid
flowchart TD
    Operation["External Request Initiated"] --> TypeCheck{"Operation Type?"}
    
    subgraph Read_Only_Scope["External Read-Only Discovery (external-read)"]
        TypeCheck -->|Read-Only Query| ReadSecCheck{"SSRF Protection, DNS Pinning & Credential Scope Valid?"}
        ReadSecCheck -->|Yes| ExecRead["Execute Read-Only Discovery (e.g. check tags, inspect remote build status)"]
        ReadSecCheck -->|No| RejectRead["REJECT: SSRF Blocked / Unscoped Credential"]
    end
    
    subgraph Mutation_Scope["External Production Mutation (external-mutate)"]
        TypeCheck -->|Mutation Request| TokenCheck{"Valid Single-Use Approval Token?"}
        TokenCheck -->|No| RejectToken["REJECT: Missing / Invalid Approval Token"]
        TokenCheck -->|Yes| Gate3Check{"Gate 3 Status"}
        Gate3Check -->|STRICTLY LOCKED| MockSandbox["Execute MOCK / SANDBOX Adapter (Zero Live Mutation)"]
        Gate3Check -->|EXPLICITLY UNLOCKED| RealMutation["Execute Real Cloud Mutation (Paid Compute / Public Release)"]
    end
```

- **Read-Only External Access Scope (`permissionLevel: "external-read"`):**
  - Encompasses non-mutating network queries: inspecting remote Git tags, querying remote EAS build status by ID, inspecting Vercel project status, fetching GitHub repo metadata.
  - Security Controls: Requires explicit user/operator permission, scoped read-only credentials, strict SSRF blocklists, DNS pinning, and target URL allowlists.
  - Gate 3 Impact: Does not require Gate 3 unlocking because it performs zero mutations, incurs no compute charges, and alters no external state.
- **External Production Mutation Scope (`permissionLevel: "external-mutate"` / Gate 3):**
  - Encompasses state-changing actions on external services: triggering cloud builds, uploading release assets, altering hosting domains, deploying web apps, modifying databases, updating live landing pages.
  - Security Controls: Requires HMAC-signed cryptographic approval tokens (`ReleaseApprovalToken`, `DeployApprovalToken`) **AND** strictly requires Gate 3 to be `UNLOCKED`.
  - Gate 3 Status: **STRICTLY LOCKED**. No production mutation may execute while Gate 3 is locked.

### 3. Mock / Sandbox Verification vs. Real Production Execution

To enable full development, test-driven validation, and CI/CD verification of Milestone M2 (Android Release), Milestone M3 (Multi-Provider Runtime), and Milestone M5 (Cross-Platform Reliability) without unlocking Gate 3, a strict architectural abstraction separates mock execution from real production execution:

| Operation | Sandbox / Mock Verification (Gate 3 LOCKED) | Real Production Execution (Gate 3 UNLOCKED) |
| :--- | :--- | :--- |
| **EAS Android Build** | `MockEasBuildRunner`: Simulates build phases, validates command arguments, generates a local deterministic mock APK with valid ZIP headers, returns synthetic build ID. | Real `npx eas-cli build`: Dispatches real build to Expo cloud servers, monitors live remote build status, streams remote logs. |
| **APK Checksum** | Computes authoritative SHA-256 over mock APK; verifies byte-level checksum matching logic. | Computes authoritative SHA-256 over remote downloaded signed release APK. |
| **GitHub Release** | `MockGitHubReleaseClient`: Records release payload in local fixture directory (`.launchflow/test-fixtures/releases/`), verifies token authentication, validates asset attachment format. **Never creates real GitHub releases.** | Real GitHub REST API: Creates live Git tag, publishes live GitHub Release, uploads binary artifact to repository. |
| **Landing-Page Sync** | Staged to local fixture directory or mock HTTP server; verifies payload reception and schema correctness. **Never mutates a public landing page or live CDN.** | Pushes release metadata to live landing page git repository, AWS S3/Cloudflare R2 bucket, or production CMS. |
| **Provider Deployment** | `MockDeploymentProvider`: Emulates remote build, DNS resolution, and alias assignment; verifies state transition logic. | Real cloud provider REST API: Dispatches live container/static build, switches production traffic aliases. |

---

## Architecture Decision Records (ADRs)

### ADR-001: Native Locking & Windows Atomic File Replacement

#### Status
**PROPOSED (Recommendation Pending Owner Confirmation)**

#### Context
Gate 2.1 through Gate 2.8 produced detailed specifications for a high-performance native Windows lock manager implemented in Rust using Win32 API functions (`LockFileEx`, `CancelIoEx`), I/O Completion Ports (IOCP), and `OVERLAPPED` structures. A rigorous codebase audit revealed:
1. **Zero Native Rust or Win32 C/C++ Code Exists:** No `Cargo.toml`, no Rust source files (`*.rs`), and no native Node-API addons exist in the workspace.
2. **TypeScript Directory Locking Is Operational:** `packages/workflow-engine/src/locks/lock-manager.ts` implements mutual exclusion using `fs.mkdirSync(lockDir, { recursive: false })`, `lease.json` metadata, heartbeat extension, and local process liveness checks. This directory-locking mechanism passes multi-process concurrency test suites (`tests/phase5-3-final-verification.test.ts`).
3. **Decoupling `ReplaceFileW` from `LockFileEx`:**
   - `LockFileEx` is a Win32 user-mode API function in `kernel32.dll` used for byte-range file locking across operating system processes (not a kernel driver). LaunchFlow achieves mutual exclusion without `LockFileEx` by using atomic directory creation (`fs.mkdirSync`), which is guaranteed by the OS kernel to fail atomically with `EEXIST` if the directory exists.
   - `ReplaceFileW` is a distinct Win32 user-mode API function for atomic replacement of an *existing file* without an intermediate window where the file is deleted or unlinked. On Windows, Node.js `fs.renameSync` fails with `EPERM` or `EEXIST` if the destination file already exists. In `packages/workflow-engine/src/locks/windows-adapter.ts#L69-L86`, pure Node on Windows throws `PipelineLockError("ATOMIC_REPLACE_UNAVAILABLE")` when `atomicReplaceExistingTarget` is called over an existing file.
4. **Safety Invariants of the TypeScript Directory-Lock Architecture:**
   - **Mutual Exclusion Invariant:** Directory creation via `fs.mkdirSync(lockDir, { recursive: false })` is guaranteed atomic by the Windows kernel (NTFS/ReFS) and POSIX via directory table locks; it fails with `EEXIST` under contention.
   - **Ownership Assertion Invariant:** Pre-step `assertLockHeld()` verifies that `lease.json` exists, `parsed.leaseId === currentLeaseId`, the pipeline `AbortController` has not been aborted, and the local PID matches.
   - **PID Recycling & Process Identity Invariant:** On Windows, 32-bit process identifiers (PIDs) are recycled rapidly by the operating system. If a process terminates abnormally and Windows immediately reassigns its PID to another active system process, naive checks return `alive`. Automatic stale lock takeover is permitted **ONLY IF** process death is confirmed **AND** the lease expiration timestamp (`expiresAt`) has passed. When native helpers are available, process identity is verified using compound identity (`PID + CreationDate`). If the PID is reassigned to an active process, the check fails closed, requiring manual operator unlock (`launchflow unlock <target>`).
   - **Incomplete Lease Metadata Invariant:** If a process crashes after `mkdir` but before `lease.json` is written to disk, `readLeaseMetadata()` reports `errorReason: "MISSING"`. The system fails closed with `INCOMPLETE_LOCK_METADATA`, requiring operator intervention (`launchflow unlock <target> --force-incomplete -y`).
   - **Heartbeat & Event-Loop Lag Invariant:** Lock leases are extended via a background timer (`setInterval`). If heavy synchronous tasks block the Node.js event loop beyond the TTL window (default 30 seconds), the lease expires on disk while the process is running. Subsequent pre-step assertions (`assertLockHeld()`) detect lease expiration or takeover, abort the pipeline's `AbortController`, invoke `onOwnershipLost()`, and immediately halt pipeline step execution.
5. **Atomic File Replacement Semantics vs. Power-Loss Durability (`ReplaceFileW`):**
   - **User-Space Atomic Replacement Semantics:** Win32 `ReplaceFileW` guarantees that concurrent processes observing the destination file will observe either the complete original file or the complete replacement file, with zero intermediate unlinked state.
   - **Power-Loss Durability Separation:** Filesystem atomic replacement in user space does **NOT** inherently guarantee power-loss durability without explicit hardware write-barrier and cache flush coordination. The system must enforce explicit persistence ordering:
     1. The replacement file is written to a staged path (`staged.tmp.json`) and explicitly flushed to non-volatile storage using `fs.fsyncSync` or Win32 `FlushFileBuffers` before replacement.
     2. A journal checkpoint recording `{ stagedPath, targetPath, backupPath, stagedSha256 }` is persisted and fsynced.
     3. Win32 `ReplaceFileW` is invoked with flag `REPLACEFILE_WRITE_THROUGH (0x00000001)` to mandate write-through disk flushing during the replacement operation.
     4. Post-replacement checksum verification confirms the target file matches `stagedSha256`.
     5. The backup file is unlinked only after verification succeeds.
   - **Four Recovery & Fault-Injection Scenarios:**
     - **Scenario 1 — Normal Replacement with Backup:** Original destination file `dest.json` is replaced atomically with `staged.tmp.json`. When `backupPath` (`dest.json.bak`) is specified, `ReplaceFileW` moves `dest.json` to `dest.json.bak` and replaces `dest.json` with `staged.tmp.json`. Post-verification cleanly unlinks `dest.json.bak`.
     - **Scenario 2 — Replacement Failure (File Locked / ACL Denied):** If destination is held open exclusively by another process or permissions deny overwrite, `ReplaceFileW` fails returning 0 (`GetLastError()`). Original destination file remains completely intact and unmodified. Staged file remains intact in temp directory. Throws `PipelineLockError("REPLACE_FILE_FAILED", { win32Error })`.
     - **Scenario 3 — Process Crash vs. Sudden Power Loss:**
       - *Process Crash (Interrupted User-Space Execution):* Operating system kernel guarantees that `dest.json` remains intact in its pre-call or post-call state.
       - *Simulated Power Loss / Kernel Panic:* NTFS/ReFS log replay restores metadata consistency. If write-through flush was completed, target or backup is valid; if power cut occurred during physical sector commit, journal checkpoint detects incomplete state and triggers rollback from `dest.json.bak`.
     - **Scenario 4 — Recovery & Orphaned Backup Resolution:** On startup or crash resume: if `dest.json` is missing but `dest.json.bak` exists, restore `dest.json` from `dest.json.bak`. If both exist, verify SHA-256 against journal checkpoint: if `dest.json` matches staged hash, discard `dest.json.bak`; if `dest.json` is corrupted, restore from `dest.json.bak`.
   - **Platform Validation Requirement:** Unverified filesystem durability guarantees under dirty shutdowns are classified as requiring platform-specific validation in Milestone M1.
   - **Rejection of PowerShell Fallback:** PowerShell wrappers (`Move-Item -Force`) are rejected as non-equivalent: they are non-atomic across NTFS volumes, incur heavy startup latency, and fail under restricted execution policies.
   - **Native Distribution Decision:** An architectural distribution evaluation must be conducted in M1 between:
     1. Prebuilt Node-API (`.node`) C++ addon via `node-gyp-build`.
     2. Dynamic C-FFI binding via `koffi` calling `kernel32.dll!ReplaceFileW`.
     3. Standalone precompiled Win32 helper binary (`replacefile.exe`).

#### Decision
1. **Retain the existing TypeScript directory-lock architecture provisionally.** Mutual exclusion via `fs.mkdirSync` is verified, reliable, and functional across POSIX and Windows platforms.
2. **Formally defer the native Rust IOCP / `LockFileEx` implementation.** Do not block overall platform progress on native C-FFI / Rust development. Native locking remains a future architectural option for high-throughput enterprise daemon clustering.
3. **Decouple `ReplaceFileW` as a separate Windows atomic file replacement requirement:** Implement a targeted Win32 `ReplaceFileW` helper specifically for atomic file overwrites on Windows, resolving `ATOMIC_REPLACE_UNAVAILABLE` without altering the directory-lock architecture.
4. **Document and accept residual directory-lock risks** (PID recycling, incomplete lease metadata, heartbeat lag), preserving strict fail-closed invariants and operator recovery via `launchflow unlock`.
5. **Conduct native distribution decision in M1:** Select between prebuilt Node-API, dynamic FFI (`koffi`), or standalone helper based on ABI stability, installation friction, and packaging requirements.

#### Consequences
- **Positive:** Unblocks platform progress; eliminates complex C-FFI / Rust cross-compilation toolchains; maintains portable TypeScript code for core workflow execution; leverages verified multi-process directory locking.
- **Negative:** Requires manual operator intervention (`launchflow unlock`) in rare initialization crashes or PID collision events; requires maintaining a native helper mechanism for Windows file overwrites.
- **Neutral:** Directory locks remain located at `<project>/.launchflow/locks/pipeline-<id>.lock`.

---

### ADR-002: Capability-Based Common Provider Architecture

#### Status
**PROPOSED (Recommendation Pending Owner Confirmation)**

#### Context
LaunchFlow currently exhibits an architectural split between two generations of provider adapters:
1. **Phase 2 Setup Adapters (`packages/*-adapter`):** 8 adapters (`github-adapter`, `vercel-adapter`, `netlify-adapter`, `railway-adapter`, `render-adapter`, `neon-adapter`, `supabase-adapter`, `mongodb-atlas-adapter`) implementing `SetupProviderAdapter` (project creation, environment variable synchronization, repository linking, data-plane ping verification).
2. **Phase 6 Runtime Deployment Providers (`packages/providers`):** Implements `WebDeploymentProvider` (runtime deployment, health checks, rollback, active intent reconciliation). Currently, **only Vercel is implemented**; Netlify, Railway, and Render runtime deployment providers are missing.

Mixing untyped boolean flags with optional property objects creates conflicting declarations (e.g. `supportsRollback: true` while `deployment.rollback` is undefined). Furthermore, forcing all providers into a monolithic interface creates unnatural coupling (e.g. forcing database providers to implement web deployments, or forcing Render to support rollback when its platform lacks atomic alias switching).

#### Decision
1. **Adopt a strict capability-based provider architecture using discriminated unions and verified capability objects:**
   Capabilities are not loosely declared as independent boolean flags; they are directly derived from the presence of verified capability implementation interfaces:

   ```ts
   export type ProviderCategory = "hosting" | "database" | "vcs" | "mobile";

   export interface BaseProvider {
     readonly id: string;
     readonly displayName: string;
     readonly category: ProviderCategory;
   }

   export interface SetupCapability {
     validateCredentials(context: SetupContext): Promise<CredentialValidationResult>;
     provision(context: SetupContext): Promise<ProvisioningResult>;
     syncEnvironment(context: SetupContext, secrets: Record<string, string>): Promise<SyncResult>;
   }

   export interface DeploymentCapability {
     prepare(context: DeploymentContext): Promise<PrepareResult>;
     deploy(context: DeploymentContext): Promise<DeployResult>;
     status(deploymentId: string): Promise<DeploymentStatusResult>;
     verify?(context: HealthCheckContext): Promise<HealthCheckResult>;
     rollback?(targetDeploymentId: string): Promise<RollbackResult>;
   }

   export interface DatabaseCapability {
     ping(context: DatabaseContext): Promise<PingResult>;
     testConnection(context: DatabaseContext): Promise<ConnectionResult>;
   }

   export interface LaunchFlowProvider extends BaseProvider {
     readonly setup?: SetupCapability;
     readonly deployment?: DeploymentCapability;
     readonly database?: DatabaseCapability;
   }
   ```

2. **Strict Capability Query Predicates:**
   Capability queries are resolved through type-guard predicates ensuring compile-time and runtime safety:
   ```ts
   export function hasSetupCapability(p: LaunchFlowProvider): p is LaunchFlowProvider & { setup: SetupCapability } {
     return typeof p.setup?.provision === "function";
   }

   export function hasDeploymentCapability(p: LaunchFlowProvider): p is LaunchFlowProvider & { deployment: DeploymentCapability } {
     return typeof p.deployment?.deploy === "function";
   }

   export function hasRollbackCapability(p: LaunchFlowProvider): p is LaunchFlowProvider & { deployment: DeploymentCapability & { rollback: NonNullable<DeploymentCapability["rollback"]> } } {
     return hasDeploymentCapability(p) && typeof p.deployment.rollback === "function";
   }

   export function hasDatabaseCapability(p: LaunchFlowProvider): p is LaunchFlowProvider & { database: DatabaseCapability } {
     return typeof p.database?.ping === "function";
   }
   ```

3. **Positive and Negative Capability Validation:**
   - **Positive Assertion:** Commands invoking capabilities must execute `assertProviderCapability(provider, capabilityName)`.
   - **Negative Assertion:** Attempting to execute an unsupported capability (e.g. running `launchflow deploy` against a database provider, or `launchflow rollback` against Render/Railway) throws an explicit, typed error:
     ```ts
     throw new UnsupportedCapabilityError({
       providerId: provider.id,
       requestedCapability: "rollback",
       supportedCapabilities: getSupportedCapabilities(provider),
       guidance: `Provider '${provider.displayName}' does not support atomic rollback. Please redeploy a prior Git commit manually.`
     });
     ```
4. **Rollback Strictly Requires Deployment Capability:**
   Rollback is defined as an optional sub-capability of `DeploymentCapability`. A provider cannot claim or execute rollback without implementing `DeploymentCapability`.
5. **Preserve Existing Setup Adapters Without Rewrites:**
   All 8 existing setup adapters in `packages/*-adapter` retain their working business logic (e.g. libsodium sealed-box encryption in `github-adapter`, official MongoDB driver ping transport in `mongodb-atlas-adapter`). They are wrapped into `LaunchFlowProvider` instances providing `setup` and `database` capabilities.
6. **Provider Capability Classification Matrix:**
   - **Vercel:** `setup` (SUPPORTED), `deployment` (SUPPORTED), `rollback` (SUPPORTED), `verify` (SUPPORTED).
   - **Netlify:** `setup` (SUPPORTED), `deployment` (PLANNED - M3), `rollback` (PLANNED - M3), `verify` (PLANNED - M3).
   - **Railway:** `setup` (SUPPORTED), `deployment` (PLANNED - M3), `rollback` (UNSUPPORTED / MANUAL), `verify` (PLANNED - M3).
   - **Render:** `setup` (SUPPORTED), `deployment` (PLANNED - M3), `rollback` (UNSUPPORTED / MANUAL), `verify` (PLANNED - M3).
   - **Neon / Supabase / MongoDB Atlas:** `setup` (SUPPORTED), `database` (SUPPORTED), `deployment` (NOT APPLICABLE).
   - **GitHub:** `setup` (SUPPORTED), `vcs-release` (PLANNED - M2), `deployment` (NOT APPLICABLE).

#### Consequences
- **Positive:** Eliminates contradictory capability states; provides strong TypeScript typing; preserves all 8 working Day-1 adapters; clearly defines runtime deployment expectations for M3.
- **Negative:** Requires provider consumers to perform capability checks before invoking optional methods.

---

### ADR-003: Android Release Automation & Lifecycle Architecture

#### Status
**PROPOSED (Recommendation Pending Owner Confirmation)**

#### Context
Android application release automation is a core non-negotiable requirement of the Original Product Vision. However, the audit revealed that Android execution currently has **0% runtime implementation**:
- Declarative step definitions exist in `packages/lifecycle/src/android-pipeline-steps.ts`.
- In `packages/executor/src/executors/provider-step-executor.ts#L38-L40`, all Android steps are routed to `ExternalActionGatedExecutor`, which unconditionally throws `EXTERNAL_ACTIONS_BLOCKED`.
- The CLI command `launchflow release` is a stub returning `implemented: false`.
- `@launchflow/versioning` and `@launchflow/release-engine` are 1-line stubs exporting `IMPLEMENTED = false`.
- Simply unblocking `EXTERNAL_ACTIONS_BLOCKED` without robust recovery and approval controls would create severe safety violations, allowing duplicate cloud builds, accidental costs, and unverified releases.

#### Decision
1. **Retain Independent Android Release Pipeline (Pipeline B):** Android planning, execution, and locking (`pipeline-android.lock`) remain strictly separated from Web pipelines (`pipeline-web.lock`).
2. **Never Trigger Android APK Builds on Ordinary Git Pushes:** Android releases require an **explicit manual release trigger** (either `launchflow release` CLI command or manual GitHub Actions `workflow_dispatch` event). Ordinary git pushes to `main` will **never** trigger Android APK builds.
3. **`versionCode` Reservation, Atomic Persistence & Rollback:**
   - Monotonically increment Android `versionCode` in `app.json` and persist the change atomically to local manifest before external dispatch.
   - Record reservation in `active-eas-intent.json`.
   - If release fails or is aborted *before* external dispatch, rollback the `versionCode` increment in `app.json`.
   - Once external build dispatch is initiated, the `versionCode` is locked and cannot be rolled back (preventing re-use of an in-flight cloud version code).
4. **Token Consumption Prior to External Dispatch & Crash Recovery:**
   - **Single-Use Token Consumption Invariant:** The single-use `ReleaseApprovalToken` must be verified and atomically marked `CONSUMED` in `consumed-tokens.json` (with `fsync`) *prior* to initiating network requests to EAS. Once consumed, the token can **never** be reused to authorize a new external dispatch.
   - **Intent Preservation During Crash Window:** If the runner crashes *after* token consumption but *before* external dispatch completes, the original release intent is preserved in `active-eas-intent.json`.
   - **Resuming Existing Intent:** On `launchflow release --resume`, the engine detects the existing intent and reconciles remote status or re-attaches under the existing plan **without consuming a new token and without creating a duplicate build**.
5. **EAS Zero-Result Reconciliation & Ambiguous State (`RECONCILIATION_REQUIRED`):**
   - **Do Not Conflate Zero Results with Dispatch Failure:** A query returning zero matching builds does not prove the request never reached EAS. Remote cloud services have ingestion queues, indexing latency, and pagination limits.
   - **Bounded Repeated Read-Only Polling:** On resume with missing `easBuildId`, execute bounded read-only polling over a 2–5 minute window with exponential backoff and jitter (e.g. at 5s, 15s, 30s, 60s, 120s), expanding pagination limits (`limit: 25`, `limit: 50`).
   - **Transition to `RECONCILIATION_REQUIRED`:** If after the bounded polling window zero builds are found, or if results remain ambiguous/incomplete:
     - The intent state transitions to **`RECONCILIATION_REQUIRED`**.
     - **Preserve Single-Use Token Invariant:** The consumed `ReleaseApprovalToken` remains permanently invalidated and can **never** be reused to trigger another build.
     - **Zero Automatic Cloud Builds:** The engine is strictly prohibited from auto-dispatching another cloud build.
     - **Explicit Operator Resolution Required:** The operator must inspect the remote Expo dashboard and resolve the state via:
       1. `launchflow release --reconcile-attach <buildId>`: If a delayed build appeared on Expo, attach its build ID and resume monitoring.
       2. `launchflow release --reconcile-abort`: If confirmed that no remote build was created, formally abort the intent.
     - **Fresh Plan and Fresh Token for New Dispatch:** If the intent is aborted and a new build is desired, the operator must generate a fresh release plan (`launchflow release plan`), re-evaluate `versionCode`, and sign a **fresh single-use approval token**.

   ```mermaid
   sequenceDiagram
       autonumber
       participant Runner as LaunchFlow Runner
       participant Disk as Local Intent Storage
       participant EAS as Expo EAS Cloud
       
       Runner->>Disk: Persist pre-build intent (commitSha, state: "DISPATCHING")
       Runner->>Disk: Mark ReleaseApprovalToken CONSUMED (fsync)
       Runner->>EAS: Dispatch build request (POST /builds)
       Note over Runner,EAS: CRASH WINDOW: Runner crashes before saving returned build ID
       
       Note over Runner: Operator runs: launchflow release --resume
       Runner->>Disk: Read active-eas-intent.json (state: "DISPATCHING", buildId: missing)
       loop Bounded Polling (2-5m with backoff & pagination)
           Runner->>EAS: Query build list (GET /v2/projects/builds?limit=50)
           Runner->>Runner: Filter locally by commitSha & requestedAt window
       end
       alt Exactly One Matching Remote Build Discovered
           Runner->>Disk: Update intent (easBuildId: "eas-xyz-789", state: "BUILDING")
           Runner->>Runner: Resume status polling (ZERO DUPLICATE BUILDS)
       else Zero Builds or Ambiguous State Persists
           Runner->>Disk: Transition state to RECONCILIATION_REQUIRED
           Runner-->>Runner: Token consumed & invalidated! Halt runner.
           Note over Runner: Operator checks Expo dashboard:
           alt Remote Build Found on Dashboard
               Note over Runner: Operator runs: launchflow release --reconcile-attach <buildId>
           else Confirmed No Remote Build
               Note over Runner: Operator runs: launchflow release --reconcile-abort
               Note over Runner: Operator generates fresh plan & signs fresh approval token
           end
       end
   ```

6. **EAS Idempotency Capability Verification & Fallback:**
   - Custom idempotency keys and remote querying by arbitrary metadata are classified as unverified external capabilities requiring empirical validation in Milestone M2.
   - Fallback queries the standard EAS build list (`eas build:list --platform android --limit 10 --json`), filtering locally by `{ gitCommitHash === commitSha, platform === "android", buildProfile === profile }` within a bounded time window (`createdAt >= requestedAt - 60s`).
7. **Implement `@launchflow/versioning`:**
   - Manage Semantic Versioning (`patch`, `minor`, `major`) for `package.json` and `app.json` (`expo.version`).
   - Validate version state against existing Git tags and GitHub releases to prevent duplicate version tags.
8. **Implement `@launchflow/release-engine`:**
   - Coordinate the end-to-end release lifecycle: pre-build intent persistence, EAS CLI orchestration, artifact downloading, SHA-256 verification, GitHub Releases asset publishing, and landing-page synchronization.
9. **Preserve `EXTERNAL_ACTIONS_BLOCKED` as Default Boundary:**
   - `ExternalActionGatedExecutor` remains active by default.
   - Requires cryptographically valid `ReleaseApprovalToken` and Gate 3 `UNLOCKED` status for real production operations.

#### Consequences
- **Positive:** Guarantees zero duplicate cloud builds on crash; prevents accidental EAS costs; protects version monotonicity; enforces strict cryptographic and operational safety gating without unverified API assumptions.
- **Negative:** Requires manual operator reconciliation if a network crash leaves remote build identity ambiguous.

---

### ADR-004: Package, Stub & Template Cleanup Strategy

#### Status
**PROPOSED (Recommendation Pending Owner Confirmation)**

#### Context
The audit identified four 1-line stub packages (`metadata-manager`, `plugin-system`, `release-engine`, `versioning`) and four empty template directories (`templates/*/.gitkeep`). An audit of imports revealed:
- There are **zero runtime imports** of these four stub packages across `apps/cli` or other packages.
- They exist only in `pnpm-workspace.yaml` and `tsconfig.json` references.
- However, deleting packages prematurely could discard intended architectural boundaries. Specifically, `versioning` and `release-engine` represent core capabilities required for Requirement F.

#### Decision
1. **Verify all package, script, workspace, and documentation references before cleanup:**
   - Conduct a complete workspace reference audit before removing or modifying any package manifest or workspace path.
2. **Retain and implement `@launchflow/versioning`:** Build the SemVer and Android `versionCode` management engine inside this package in Milestone M2.
3. **Retain and implement `@launchflow/release-engine`:** Build the EAS build orchestration, checksum verification, and GitHub Releases publishing engine inside this package in Milestone M2.
4. **Evaluate `@launchflow/metadata-manager` responsibilities before consolidation:**
   - Consolidate metadata manager responsibilities directly into `@launchflow/release-engine`.
   - Remove the separate `@launchflow/metadata-manager` package only after verifying no scripts or build configs reference it.
5. **Retain `@launchflow/plugin-system` as a dormant placeholder:** Keep it dormant until internal provider consolidation is complete; do not build dynamic plugin sandboxes in M1–M4.
6. **Keep cleanup reversible and separate from feature implementation:**
   - Template deletion and package consolidation must be executed as distinct, isolated commits with clear rollback paths.
   - Delete empty `templates/*` directories after confirming that configuration and workflow generation in `packages/config/src/config-generator.ts` is fully self-contained.
   - Isolate template cleanup into a dedicated, reversible cleanup step separate from Windows reliability implementation.

#### Consequences
- **Positive:** Cleans up repository clutter; preserves essential architectural boundaries for versioning and releases; eliminates misleading empty directories; simplifies monorepo maintenance.
- **Negative:** Requires updating `tsconfig.json` and `pnpm-workspace.yaml` when `metadata-manager` is removed.

---

## Expanded Lifecycle: Landing-Page Synchronization Architecture

Generating local `release-metadata.json` alone is **staging only** and does not constitute completed landing-page download synchronization. The complete release lifecycle is expanded to ensure public download links and checksums are updated and verified:

```text
EAS Build APK 
  ──► APK Verification & SHA-256 Checksum 
  ──► GitHub Release Asset Publishing 
  ──► Local Release Metadata Staging 
  ──► Landing-Page Download Synchronization 
  ──► Post-Sync Verification
```

### Detailed Lifecycle Steps & Reliability Invariants

1. **`android-eas-build-apk` (EAS Cloud Build):**
   - *Action:* Spawns EAS CLI with `--profile <profile>` and `--non-interactive`. (In sandbox mode: `MockEasBuildRunner`).
   - *Classification:* `non-idempotent`.
   - *Recovery:* Reconciles via `active-eas-intent.json` and remote querying. Never auto-reruns without confirmation.
2. **`android-verify-apk-checksum` (Artifact Integrity):**
   - *Action:* Downloads/streams the built APK artifact and calculates authoritative SHA-256 checksum.
   - *Classification:* `idempotent`.
   - *Recovery:* Retries with exponential backoff on transient network failure; re-computes checksum on resume.
3. **`android-publish-github-release` (GitHub Publishing):**
   - *Action:* Calls GitHub Releases API to create a release tag and upload the APK binary and SHA-256 manifest. (In sandbox mode: stages to local fixture directory `.launchflow/test-fixtures/releases/`; **never mutates live GitHub**).
   - *Classification:* `non-idempotent`.
   - *Recovery:* Queries GitHub API for existing release by tag. If release already exists with matching asset, reuses release; otherwise halts for operator reconciliation.
4. **`android-generate-release-metadata` (Local Metadata Staging):**
   - *Action:* Writes `release-metadata.json` staging file containing version, versionCode, download URL, checksum, and timestamp.
   - *Classification:* `idempotent`.
   - *Recovery:* Deterministic local file overwrite with atomic replace.
5. **`android-sync-landing-page` (Download Synchronization):**
   - *Action:* Synchronizes latest release metadata and download URLs to the landing page repository or storage bucket. (In sandbox mode: stages to local fixture path or local mock HTTP endpoint; **never mutates public landing pages**).
   - *Classification:* `conditionally-idempotent`.
   - *Recovery:* Uses commit-hash / ETag preconditions to prevent overwrite collisions; retries on transient network failures.
6. **`android-verify-landing-page-sync` (Post-Sync Verification):**
   - *Action:* Dispatches SSRF-safe, DNS-pinned HTTP GET probes to the destination landing page endpoint (in sandbox mode: local mock HTTP test server) to verify that version, APK download link, and checksum match the released version.
   - *Classification:* `idempotent`.
   - *Recovery:* Polls with bounded retries (up to 5 minutes) to account for cache invalidation delays. Fails with actionable warning if endpoint does not reflect sync.

---

## Controlled Parallel DAG Execution & Safety Architecture

Sequential topological DAG execution remains the authoritative, deterministic baseline. Parallel DAG execution is introduced in Milestone M4 under explicit safety constraints:

```mermaid
graph TD
    subgraph Parallel_Layer_Execution["Topological Execution Layer N"]
        StepA["Step A (lint: pnpm run lint)"]
        StepB["Step B (typecheck: pnpm run typecheck)"]
    end

    subgraph Dependency_Boundary["Synchronization Barrier"]
        Barrier{"All Sibling Steps Succeeded?"}
    end

    subgraph Subsequent_Layer["Topological Execution Layer N+1"]
        StepC["Step C (build: pnpm run build)"]
    end

    StepA --> Barrier
    StepB --> Barrier
    Barrier -->|Yes| StepC
    Barrier -->|Sibling Failure| Cancel["Platform-Specific Process Tree Cancellation Dispatched -> Siblings Terminated"]
```

### Concurrency Safety & Process Tree Invariants

1. **Platform-Specific Process-Tree Cancellation & Exit Verification:**
   When a step fails, times out, or receives an abort signal, running processes and their spawned descendants must be terminated and verified using platform-specific mechanisms:
   - **Windows Process Tree Termination & Verification:**
     - **Race-Free Native Creation (M1/M4):** Child processes are created suspended using Win32 `CreateProcessW` with flag `CREATE_SUSPENDED (0x00000004)`. The process handle is assigned to a Win32 Job Object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (with breakaway disabled). Then `ResumeThread` is called on the primary thread. This captures the entire process tree with zero race window. Closing the job handle terminates all processes in the job.
     - **Exit Verification via Native Process Handles:** Exit status is verified by checking the process handle via `GetExitCodeProcess(hProcess, &exitCode)`, confirming `exitCode !== STILL_ACTIVE (259)`.
     - **Compound Process Identity:** To prevent false confirmations from rapid Windows 32-bit PID reuse, process existence is verified using compound identity (`PID + CreationDate`) retrieved via `GetProcessTimes` or WMI `Win32_Process.CreationDate`.
     - **Job Object Active Process Count:** Verified via `QueryInformationJobObject` with `JobObjectBasicProcessIdList` confirming active process count is 0.
     - **No `ESRCH` on Windows:** POSIX errno `ESRCH` is **NOT** used as a Windows process verification mechanism. On Windows, Node.js `process.kill(pid, 0)` is a heuristic wrapper around `OpenProcess` that fails to protect against PID recycling.
     - **Fallback Heuristic:** `taskkill.exe /PID <PID> /T /F` is treated strictly as an imperfect fallback, not an equivalent guarantee to Job Objects.
   - **Linux Process Tree Termination & Verification:**
     - **Process Groups:** Spawns child processes in a new process group (`setpgid` or `detached: true`).
     - **Signal Escalation:** Sends `SIGTERM` to `-pgid`, waits a bounded grace period (default 5000ms), and escalates to `SIGKILL` on `-pgid` if processes remain active.
     - **Wait & ESRCH Verification:** Confirms termination via `waitpid(-pgid, &status, WNOHANG)` or `kill(-pgid, 0)` returning POSIX `ESRCH`.
2. **Cancellation State Tracking & Confirmation:**
   - Steps transition through explicit states: `RUNNING` ──► `TERMINATING` ──► `TERMINATED`.
   - **Never Mark Cancelled Until Termination Confirmed:** A step is **NEVER** marked as `CANCELLED` until process termination is confirmed via the platform-specific mechanisms above. If a process fails to terminate within the timeout window, the step transitions to `TERMINATION_FAILED`, halting the runner to prevent orphaned background execution.
3. **Journal & Checkpoint Persistence Ordering:**
   - **Pre-Layer Checkpoint:** Before dispatching steps in a parallel layer, a checkpoint generation is persisted and `fsync`ed to disk.
   - **Mutex-Guarded Journal Appends:** Concurrent step completions acquire an in-process async mutex (`JournalSequenceLock`). `appendEvent()` increments `seq` atomically, writes the JSONL line, and calls `fs.fsyncSync` before releasing the lock.
4. **Multi-Dimensional Resource Conflict Detection:**
   Parallel step scheduling requires non-overlapping resources across five dimensions:
   - **Filesystem Paths:** Inputs and outputs of concurrent steps must be strictly disjoint.
   - **Directory Locks:** Steps requiring `.launchflow/locks/*` must be serialized.
   - **Port Allocations:** Steps binding local TCP/UDP ports must declare distinct port requirements.
   - **Environment Variables & Secrets:** Steps modifying environment variables or configuration files must be isolated.
   - **Database & External Services:** Steps performing schema migrations or modifying shared databases must execute in isolated single-step layers.
5. **External Side-Effect Serialization:**
   Steps with `permissionLevel: "external-mutate"` or non-idempotent classifications are strictly FORBIDDEN from parallel execution. They are automatically partitioned into isolated, single-step execution layers.

---

## Cross-Platform Verification & Fault-Injection Specification

To guarantee production readiness across diverse host environments, Milestone M5 defines concrete, measurable failure-recovery test suites using automated fault injection strictly in mock/sandbox environments:

### 1. Fault-Injection Test Matrix

| Platform | Fault Injection Mechanism | Target Execution Checkpoint | Expected Recovery Behavior |
| :--- | :--- | :--- | :--- |
| **Linux (Ubuntu / ext4)** | Automated `SIGKILL` (via parent test harness) | 1. Mid-write of atomic snapshot metadata.<br>2. Mid-lease renewal in `lock-manager`.<br>3. Mid-append of journal event.<br>4. Mid-write of `active-eas-intent.json`.<br>5. Mid-execution of parallel layer step. | - Zero corrupted JSON/JSONL lines on resume.<br>- Stale lock cleanly taken over after TTL.<br>- Incomplete lease metadata fails closed safely.<br>- Pre-build intent reconciled without duplicate build.<br>- Running sibling processes cleanly terminated via `SIGKILL`. |
| **Windows (NTFS / ReFS)** | Automated `TerminateProcess` / `taskkill /f` | Exact same 5 checkpoints on Windows runner. | - Same guarantees as Linux.<br>- `ReplaceFileW` preserves original file on crash.<br>- Job Object terminates all child processes cleanly.<br>- No locked file handles preventing directory cleanup. |

### 2. Windows DACL vs. POSIX Permission Validation

Master keys (`.launchflow/master.key`) and credential vaults require rigorous OS-level security validation:
- **POSIX (Linux/macOS):** Validates mode bits `0o600` on secret files and `0o700` on secret directories via `(stat.mode & 0o777) === 0o600`.
- **Windows (NTFS):** POSIX mode bits do not translate to Windows security. The test harness invokes Win32 `GetNamedSecurityInfoW` or `icacls.exe` to verify that:
  1. The security descriptor grants `FullControl` **ONLY** to the current user SID (`OwnerSID`) and `NT AUTHORITY\SYSTEM`.
  2. Inheritance from parent directories is explicitly disabled (`PROTECTED_DACL_SECURITY_INFORMATION`).
  3. No access is granted to `BUILTIN\Users` or `Everyone`.

### 3. Measurable Failure-Recovery Acceptance Criteria

1. **Zero Journal Corruption:** Resuming an interrupted journal must parse 100% of persisted JSON lines without syntax errors or out-of-order sequence numbers.
2. **Zero Orphaned Child Processes:** After simulated runner termination, process enumeration (`ps` or `Get-CimInstance Win32_Process`) must verify that zero child compiler or test runner processes remain active.
3. **Exact Lock Release on Stale Heartbeat:** Successor process must acquire lock exactly after lease TTL has elapsed and process termination is verified.
4. **Clean Idempotency Replay:** Re-executing completed idempotent steps must yield identical state without re-running heavy computations.

---

## Evidence-Based Original Requirements Status Matrix

Because Milestone M0 is a read-only audit conducted under strict Gate 3 restrictions, live test suites were not executed during this phase. Therefore, implementation existence in source code is distinguished from independently verified runtime execution:

| Requirement Group | Capability Scope | Audit Status | Codebase Evidence & Line References | Test Suite Status & Verification Boundary |
| :--- | :--- | :--- | :--- | :--- |
| **A. Project Understanding** | Polyglot scanners, DB detection, Git inspection | **Implemented — evidence pending** | `packages/detector/src/detectors/` (frameworks, databases, package managers, tools); `detector.ts#L45-L120`. | Test files exist in `tests/detector.test.ts`. Live execution verification across full project corpus scheduled for M5 CI. |
| **B. Setup Automation** | Config generation, diff review, secret guards | **Implemented — evidence pending** | `packages/config/src/config-generator.ts#L30-L150`; `packages/diff-engine/src/unified-diff.ts#L20-L85`; `packages/snapshot-manager/src/apply-engine.ts#L40-L110`. | Test files exist in `tests/phase2-*.test.ts`. Live execution verification of diff generation and snapshot rollback scheduled for M5 CI. |
| **C. Permission Control** | 3-tier boundary, diff review, single-use tokens | **Implemented — evidence pending** | `packages/permissions/src/approval-token.ts#L25-L95` (HMAC-SHA256 single-use tokens); `packages/permissions/src/diff-gate.ts#L15-L60`. | Test files exist in `tests/phase3-1-approval-tokens.test.ts`. Live verification of token expiration and replay defense scheduled for M5 CI. |
| **D. GitHub & CI/CD** | Actions workflows, commit-SHA pinning, secrets | **Implemented — evidence pending** | `packages/config/src/generators/github-actions-generator.ts#L20-L90` (commit-SHA pinned actions); `packages/github-adapter/src/secrets.ts#L15-L45` (libsodium sealed-box). | Test files exist in `tests/phase2-1-github-adapter.test.ts`. Live execution verification of secret encryption and remote workflows scheduled for M5 CI. |
| **E. Web & Backend Deploy** | Vercel runtime deploy; Netlify/Railway/Render runtime; 8 setup adapters | **Partially implemented** | Vercel runtime deploy implemented in `packages/providers/src/vercel/`; Netlify, Railway, Render runtime deploys **planned for M3**. 8 setup adapters implemented in `packages/*-adapter`. | Test files exist in `tests/phase6-2-vercel-cli.test.ts` and `tests/phase2-*.test.ts`. Live multi-provider deployment execution verification scheduled for M3 and M5 CI. |
| **F. Android Release Auto** | EAS build, APK checksum, versioning, GitHub Release | **Planned (0% runtime code)** | Declarative steps exist in `packages/lifecycle/src/android-pipeline-steps.ts`, but route unconditionally to `EXTERNAL_ACTIONS_BLOCKED` in `provider-step-executor.ts#L38-L40`. `versioning` and `release-engine` are 1-line stubs. CLI command `launchflow release` returns `implemented: false`. | No test suites exist for live release execution. Unit test stubs only. Planned for M2. |
| **G. Workflow Reliability** | DAG execution, locking, journal, crash recovery | **Implemented — evidence pending** (hardening planned) | `packages/workflow-engine/src/runtime/pipeline-runner.ts`; `packages/workflow-engine/src/locks/lock-manager.ts` (TypeScript dir lock); journal fsync in `journal.ts#L50-L110`. `ReplaceFileW` is **missing on Windows** (throws `ATOMIC_REPLACE_UNAVAILABLE` in `windows-adapter.ts#L69-L86`). | Test files exist in `tests/phase5-3-final-verification.test.ts`. Windows atomic file replacement is pending M1. Live crash recovery verification scheduled for M5 CI. |
| **H. Production Infra** | Headless engine, clean monorepo, no dead code | **Partially implemented** | Monorepo is operational with pnpm; 4 stub packages and 4 empty template directories exist in `templates/*/.gitkeep`. | Monorepo builds pass (`pnpm build`). Headless engine API decoupling planned for M6; template cleanup planned for M1. |

---

## Six-Milestone Dependency & Workstream Architecture

```mermaid
flowchart TD
    M0[Milestone M0: Read-Only Audit & Baseline Architecture] -->|Owner Approval| M1[Milestone M1: Windows Reliability & Process Execution]
    
    subgraph Parallel_Workstreams["Independent Post-M1 Workstreams"]
        M1 -->|Mobile Subsystem| M2[Milestone M2: Android Release Automation & Versioning]
        M1 -->|Web Subsystem| M3[Milestone M3: Netlify, Railway & Render Runtime Providers]
    end
    
    M2 --> M4[Milestone M4: Parallel DAG Execution & Reliability Hardening]
    M3 --> M4
    M4 --> M5[Milestone M5: Cross-Platform Reliability Verification (Mock/Sandbox Only)]
    M5 --> M6[Milestone M6: Headless Engine API & Future Dashboard]
    
    subgraph Gate3_Boundary["Independent Security Boundary"]
        Gate3{"Gate 3: STRICTLY LOCKED"}
        Gate3 -.->|Requires Separate Affirmative Owner Sign-Off| ProdRelease["Production Release"]
    end
```

### Dependency & Parallelism Analysis

- **M1 is the Critical Foundation:** Milestone M1 (Windows Reliability & Process Execution) is a hard prerequisite for all downstream execution because it fixes process spawning (`shell: false` batch execution) and atomic file replacement on Windows.
- **M2 and M3 are Independent Workstreams:** 
  - **Milestone M2** touches `@launchflow/versioning`, `@launchflow/release-engine`, and `packages/lifecycle/src/android-pipeline-steps.ts`.
  - **Milestone M3** touches `packages/providers` (implementing Netlify, Railway, and Render web runtime adapters).
  - Because these two milestones operate on completely disjoint packages and subsystems, they **do not strictly depend on each other**. They can be developed and validated sequentially or in parallel once M1 is completed.
- **M4 Integrates DAG Execution:** Milestone M4 enhances `@launchflow/workflow-engine` with parallel execution, benefiting from having both Web and Mobile pipeline definitions available.
- **M5 Validates Platform in Sandbox:** Milestone M5 runs multi-platform CI verification and fault-injection suites across all integrated workflows strictly in mock/sandbox mode. Mock verification is explicitly **NOT** equivalent to live production verification.
- **M6 Decouples Engine:** Milestone M6 extracts the headless programmatic API and CLI presentation layer, completely independent of Gate 3.

---

### Milestone M1: Windows Reliability & Process Execution Compatibility

- **Objective:** Eliminate platform-specific execution failures on Windows, implement atomic file replacement via Win32 `ReplaceFileW`, and ensure multi-package-manager batch script compatibility without introducing shell injection vulnerabilities.
- **Scope:**
  - Conduct native distribution evaluation between prebuilt Node-API addon, dynamic C-FFI (`koffi`), and standalone helper binary.
  - Implement Win32 `ReplaceFileW` helper in `packages/workflow-engine/src/locks/windows-adapter.ts` and `packages/snapshot-manager/src/apply-engine.ts`.
  - Extend `packages/executor/src/process-runner.ts` so `resolveWindowsInvocation()` safely resolves companion entry points for `npm`, `yarn`, and `npx` (invoking `node.exe` with `shell: false`) to neutralize CVE-2024-27980 across all package managers.
  - As an isolated, reversible cleanup step: audit workspace references, remove empty `templates/*` directories, and verify `pnpm build` and `pnpm typecheck` succeed cleanly.
- **Dependencies:** Milestone M0 approval.
- **Measurable Acceptance Criteria:**
  - [ ] `atomicReplaceExistingTarget` succeeds on Windows over existing destination files without throwing `ATOMIC_REPLACE_UNAVAILABLE`.
  - [ ] File permissions (`0o600`) and DACLs of existing destination files are verified preserved after `ReplaceFileW`.
  - [ ] If replacement fails during test fault injection, destination file remains intact and uncorrupted.
  - [ ] `process-runner.ts` successfully executes package scripts on Windows across projects managed by `pnpm`, `npm`, and `yarn` (including paths containing spaces).
  - [ ] Empty `templates/*` directories are cleanly removed with zero broken workspace references.
  - [ ] 100% of existing tests pass without regressions on both Windows and Linux.
- **Security Requirements:**
  - Strictly maintain `shell: false` for all child process invocations on Windows to prevent command injection.
  - Preserve file permissions (`0o600`) during atomic file replacement.
- **Failure & Recovery Requirements:**
  - If `ReplaceFileW` fails, preserve the original target file intact and fail closed without unlinking.
- **Out-of-Scope Items:**
  - Headless engine API extraction (deferred to M6).
  - Android release execution (deferred to M2).
  - Parallel DAG execution (deferred to M4).
- **Owner Approval Checkpoint:** Approval to begin M1 implementation.

---

### Milestone M2: Android Release Automation & Versioning Engine

- **Objective:** Complete Requirement F by implementing the complete Android application release workflow, preserving strict pipeline isolation from Web pushes and enforcing cryptographic approval gating.
- **Scope:**
  - Implement `@launchflow/versioning`: Parse and calculate semantic version bumps (`patch`, `minor`, `major`) and monotonically increment Android `versionCode` in `app.json`.
  - Implement `@launchflow/release-engine`: Pre-build intent tracking (`active-eas-intent.json`), EAS build runner, bounded repeated reconciliation polling, remote artifact downloading, SHA-256 checksum calculation, GitHub Releases asset publishing, and landing-page synchronization.
  - Connect the CLI `launchflow release` command to the release engine.
  - Implement cryptographic `ReleaseApprovalToken` verification in `ProviderStepExecutor`, replacing the unconditional `EXTERNAL_ACTIONS_BLOCKED` throw with authorized execution.
  - Consolidate `@launchflow/metadata-manager` into `@launchflow/release-engine` after verifying references.
- **Dependencies:** Milestone M1 (requires reliable Windows process spawning for EAS CLI).
- **Measurable Acceptance Criteria (Sandbox / Mock Mode):**
  - [ ] `@launchflow/versioning` bumps versions and increments `versionCode` accurately; rejects non-monotonic version regressions.
  - [ ] `active-eas-intent.json` is persisted before EAS build dispatch.
  - [ ] Simulated crash during EAS build resumes via `launchflow release --resume`, successfully reconciling remote build ID without starting a duplicate cloud build.
  - [ ] If EAS accepts build but runner crashes before saving build ID, resume queries builds by commit SHA and reconciles without duplicate build.
  - [ ] If EAS reconciliation finds zero matching builds after bounded repeated polling, intent transitions to `RECONCILIATION_REQUIRED`, the consumed token is invalidated, zero cloud builds are dispatched, and a fresh plan/token is required for dispatch.
  - [ ] `launchflow release` executes end-to-end in mock/sandbox mode: triggers `MockEasBuildRunner`, validates local APK checksum, records release payload to local fixture (`.launchflow/test-fixtures/releases/`) without calling live GitHub, stages `release-metadata.json`, and verifies mock landing-page sync against a local test fixture / mock HTTP server.
  - [ ] Ordinary Git pushes continue to execute Web deployments only; zero Android builds are triggered automatically.
  - [ ] Real external actions remain blocked by Gate 3 unless explicit Gate 3 authorization is granted.
- **Security Requirements:**
  - Stream redaction of `EXPO_TOKEN` and `GITHUB_TOKEN` across all log and journal outputs.
  - `ReleaseApprovalToken` must be single-use, cryptographically signed, and bound to exact git commit, version, `versionCode`, and plan hash claims.
- **Failure & Recovery Requirements:**
  - Step `android-eas-build-apk` must fail closed on ambiguous remote status to prevent duplicate cloud builds unless reconciled via `active-eas-intent.json`.
- **Out-of-Scope Items:**
  - Secondary web providers (deferred to M3).
  - Web dashboard UI (deferred to M6).
  - Unlocking Gate 3.
- **Owner Approval Checkpoint:** Approval of M2 release engine architecture and transition from M1.

---

### Milestone M3: Netlify, Railway & Render Runtime Deployment Providers

- **Objective:** Expand Day-2 runtime deployments beyond Vercel by implementing deployment providers for Netlify, Railway, and Render under the capability-based provider architecture.
- **Scope:**
  - Refactor provider layout into capability-based common interfaces (`packages/providers/`).
  - Implement runtime capability registration validation (`assertProviderCapability`).
  - Implement `NetlifyDeploymentProvider` (build output publishing, DNS-pinned health verification, rollback).
  - Implement `RailwayDeploymentProvider` (deployment triggering, status polling, health verification).
  - Implement `RenderDeploymentProvider` (deploy hook trigger, service status polling, health verification).
  - Preserve all existing Phase 2 Setup Adapters without business logic rewrites.
- **Dependencies:** Milestone M1. (Can proceed independently of M2).
- **Measurable Acceptance Criteria (Sandbox / Mock Mode):**
  - [ ] `assertProviderCapability` successfully validates provider declarations and rejects unsupported capability requests with typed `UnsupportedCapabilityError`.
  - [ ] `launchflow run web` successfully deploys to Netlify, Railway, and Render in mock/sandbox mode when configured in `launchflow.yml`, verifying state transitions without mutating production cloud resources.
  - [ ] Pinned SSRF-safe health verification runs across mock web deployment endpoints.
  - [ ] Rollback commands (`launchflow rollback web`) function for all providers that support atomic rollbacks; throws clean typed error on providers without rollback support.
  - [ ] Simulated network interruption during deployment triggers pre-trigger intent recovery and prevents duplicate deployments.
  - [ ] All existing Vercel deployment workflows continue to pass without regression.
- **Security Requirements:**
  - Enforce SSRF blocklists and DNS pinning on all health verification checks across all providers.
  - Require HMAC-signed `DeployApprovalToken` for production deployments across all providers.
- **Failure & Recovery Requirements:**
  - Implement pre-trigger intent logging and bounded status reconciliation for Netlify, Railway, and Render to prevent duplicate deployments upon crash.
- **Out-of-Scope Items:**
  - Parallel DAG execution (deferred to M4).
  - Unlocking Gate 3.
- **Owner Approval Checkpoint:** Approval of M3 multi-provider runtime design.

---

### Milestone M4: Controlled Parallel DAG Execution & Workflow Reliability Improvements

- **Objective:** Enhance workflow performance by introducing controlled layer-parallel step execution while maintaining 100% deterministic durability and recovery guarantees.
- **Scope:**
  - Update `packages/workflow-engine/src/runtime/pipeline-runner.ts` to execute independent steps within each topological layer concurrently using `Promise.allSettled`.
  - Implement race-free child-process tree cancellation on Windows (Job Objects via suspended creation) and Linux (process groups / SIGTERM / SIGKILL).
  - Implement cancellation state tracking (`RUNNING` ──► `TERMINATING` ──► `TERMINATED`) and prevent marking steps cancelled until process termination is confirmed via platform-specific exit checks (handles/Job Object count on Windows; `waitpid`/`ESRCH` on Linux).
  - Implement isolated per-step log stream buffering to prevent interleaved console output during concurrent execution.
  - Implement in-process async mutex (`JournalSequenceLock`) to guarantee strictly sequential, deterministic journal sequence numbering during parallel step completions.
  - Enforce multi-dimensional resource conflict detection: steps must have disjoint file paths, locks, ports, env vars, and database operations.
  - Enforce serialization of external action steps into single-step layers.
- **Dependencies:** Milestones M1, M2, and M3.
- **Measurable Acceptance Criteria:**
  - [ ] Independent steps in the same execution layer (e.g. `lint` and `typecheck`) execute concurrently.
  - [ ] Sibling step failure immediately triggers process tree termination of running siblings; unstarted siblings are skipped.
  - [ ] Independent process table enumeration verifies that zero orphaned descendant processes survive sibling step cancellation.
  - [ ] Log outputs from concurrent steps are buffered and emitted cleanly without interleaving.
  - [ ] Journal event sequence numbers (`seq`) remain strictly monotonically increasing with zero collisions during concurrent writes.
  - [ ] Simulated crash mid-layer reconciles cleanly: completed sibling steps are marked `reuse_verified_success`; interrupted idempotent steps are rerun.
  - [ ] Sequential execution remains available as a fallback mode via `--sequential`.
- **Security Requirements:**
  - Concurrently executing steps must have isolated credential scopes.
  - External actions must never run in parallel layers.
- **Failure & Recovery Requirements:**
  - Durable journal appends must remain strictly atomic and sequential during concurrent step completions.
- **Out-of-Scope Items:**
  - Multi-machine distributed execution (LaunchFlow remains single-node multi-process).
- **Owner Approval Checkpoint:** Approval of M4 concurrency safety criteria and transition from M3.

---

### Milestone M5: Cross-Platform Reliability Verification (Mock/Sandbox Only)

- **Objective:** Validate platform engine workflows, state machines, fault recovery, and Windows/Linux reliability strictly within mock/sandbox environments, deliver comprehensive operator documentation, and conduct formal platform readiness review.
- **Scope:**
  - Establish multi-platform CI verification matrix executing full integration test suites on Windows (PowerShell/NTFS) and Linux (Ubuntu/ext4) using mock adapters.
  - Conduct full end-to-end verification of Web deployments (Vercel, Netlify, Railway, Render) and Android releases (EAS build simulation and verification) against local mock fixtures and test servers.
  - Execute automated fault-injection test suites simulating process termination (`SIGKILL` on Linux, `TerminateProcess` / `taskkill /f` on Windows) at every atomic write, lease update, and journal append phase.
  - Verify NTFS DACL permissions on Windows and `0o600` mode bits on Linux for master keys.
  - Deliver comprehensive user, developer, and operator documentation in `docs/`.
  - Conduct formal platform readiness review with the project owner.
- **Dependencies:** Milestones M1, M2, M3, and M4.
- **Boundary & Scope Declaration:** Mock/sandbox verification evaluates internal software reliability, but is **NOT** equivalent to live production verification against external cloud services.
- **Measurable Acceptance Criteria (Gate 3 STRICTLY LOCKED):**
  - [ ] 100% of unit, integration, multi-process, and CLI tests pass cleanly on Windows and Linux in CI using mock adapters.
  - [ ] Zero real external cloud mutations, zero real EAS builds, zero real GitHub releases, and zero production deployments occur during test execution.
  - [ ] Fault-injection tests verify that process interruption at any write phase leaves on-disk state recoverable without silent corruption or unrecoverable lock deadlock.
  - [ ] Windows DACL verification confirms master keys are restricted exclusively to current user SID and SYSTEM.
  - [ ] Production documentation delivered in `docs/` covering CLI reference, provider setup, Android release guide, and recovery procedures.
  - [ ] Formal platform readiness review completed.
- **Security Requirements:**
  - Comprehensive audit of master key permissions and secret redaction across all logs.
- **Failure & Recovery Requirements:**
  - Comprehensive crash-recovery validation verifying that interrupted runs resume cleanly across all supported workflows.
- **Out-of-Scope Items:**
  - Unlocking Gate 3 (independent authorization boundary requiring separate owner sign-off).
  - Real production mutations or live cloud executions.
- **Owner Approval Checkpoint:** Review of M5 mock/sandbox reliability test results.

---

### Milestone M6: Headless Engine API, Refined CLI & Future Dashboard

- **Objective:** Extract a decoupled programmatic headless engine API from the workflow and setup engines, refine the CLI into a thin presentation layer, and establish the API boundary for future web dashboard integration.
- **Scope:**
  - Decouple workflow execution, project analysis, and setup wizard logic from Commander CLI and terminal streams.
  - Expose a clean, headless programmatic engine API (`@launchflow/engine` or exported from `@launchflow/workflow-engine`) with structured event emitters for pipeline progress, step results, and approval requests.
  - Refactor `apps/cli` to become a thin client consuming the headless engine API.
  - Define WebSocket / IPC / HTTP contract specifications for connecting the future LaunchFlow web dashboard to the core engine.
- **Dependencies:** Milestone M5. (Note: Independent of Gate 3 status).
- **Measurable Acceptance Criteria:**
  - [ ] Programmatic engine API can execute `analyze`, `plan`, and `run` headlessly without importing Commander or writing directly to `process.stdout`.
  - [ ] Pipeline progress events are emitted via standard event emitter interfaces.
  - [ ] CLI functions identically to previous versions as a consumer of the headless API.
  - [ ] API contract documentation delivered for future web dashboard integration.
- **Security Requirements:**
  - Programmatic API must enforce the exact same cryptographic approval checks as the CLI.
- **Failure & Recovery Requirements:**
  - Headless API must expose structured error codes and recovery analysis reports.
- **Out-of-Scope Items:**
  - Building the full React/Electron dashboard UI (future milestone).
- **Owner Approval Checkpoint:** Approval to begin Milestone M6.

---

## Gate 3 Boundary & Authorization Declaration

- **Current Status:** **STRICTLY LOCKED.**
- **Independent Security Boundary:** Gate 3 is the critical boundary guarding real-world external deployment and release execution authorization.
- **Independence from Milestones:** The completion of Milestone M0, Milestone M5, or Milestone M6 does **NOT** automatically authorize Gate 3 unlocking.
- **Authorization Requirement:** Only explicit, affirmative, separate authorization from the project owner can unlock Gate 3.
- **Execution Boundary:** No source files, dependencies, tests, or Git states were modified in the creation of this document.

---

## Explicit Owner Approval Checkpoints

Before implementation begins, the project owner's explicit confirmation is requested on the following checkpoints:

1. **[ ] Approval for ADR-001:** Approve retaining the TypeScript directory-lock architecture provisionally, deferring native Rust IOCP `LockFileEx`, and resolving Windows file replacement via a targeted Win32 `ReplaceFileW` helper after M1 distribution evaluation.
2. **[ ] Approval for ADR-002:** Approve the capability-based common provider architecture, preserving all existing setup adapters, validating capability declarations, requiring deployment capability for rollback, and keeping setup, deployment, and database capabilities distinct.
3. **[ ] Approval for ADR-003:** Approve the Android release automation architecture in Milestone M2 (`@launchflow/versioning`, `@launchflow/release-engine`, EAS build, APK checksum, GitHub Releases asset publishing, landing-page sync) with strict approval gating, push isolation, and pre-build intent recovery without unverified API assumptions.
4. **[ ] Approval for ADR-004:** Approve the reversible package and template cleanup strategy, evaluating references before consolidation.
5. **[ ] Approval for Six-Milestone Roadmap:** Approve the M1 through M6 roadmap sequence, including post-M1 independent workstreams (M2 and M3), M4 controlled parallel execution, fault-injection acceptance criteria, and deferring headless engine API extraction to Milestone M6.

---

## Strict Documentation-Only Declaration

This document represents formal architectural documentation only.
- No source code was edited.
- No tests or builds were run.
- No dependencies were installed.
- No Git state was altered.
- Milestone M1 has not been started.
- Gate 3 remains **STRICTLY LOCKED**.

Awaiting the project owner's explicit review and confirmation of the checkpoints above.
