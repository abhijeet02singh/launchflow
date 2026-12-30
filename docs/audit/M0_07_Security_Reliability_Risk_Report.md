# LaunchFlow — Milestone M0: Deliverable 07
## Security & Reliability Risk Report

**Audit Target:** Local workspace `C:\Users\ankit\Downloads\project\launchflow`  
**Audit Date:** 2026-11-11  
**Auditor Roles:** Principal Security Architect, Systems Reliability Engineer, Infrastructure Auditor  
**Audit Boundary:** Strictly Read-Only  
**Gate 3 Status:** STRICTLY LOCKED  

---

### 1. Risk Prioritization Framework

Risks are categorized into four priority levels based on impact and likelihood:
- **CRITICAL:** High risk of data loss, complete execution failure, unhandled crash window, or severe security compromise.
- **HIGH:** Blocks essential product requirements, causes unexpected process termination under standard conditions, or introduces security vulnerabilities.
- **MEDIUM:** Architecture debt, operational friction, partial platform coverage, or maintenance complexity.
- **LOW:** Code cleanliness, documentation omissions, or minor optimization opportunities.

---

### 2. Risk Findings Register

| Finding ID | Priority | Category | Title / Description | Source File Reference |
| :--- | :---: | :---: | :--- | :--- |
| **SEC-01** | **CRITICAL** | Reliability / Windows | Windows Atomic Overwrite Fail-Closed Failure Mode | `packages/workflow-engine/src/locks/windows-adapter.ts#L63-L86` |
| **SEC-02** | **CRITICAL** | Architecture / Reliability | Gate 2 Native Windows Lock Subsystem Completely Missing | Whole repo (0 Rust / Win32 files) |
| **SEC-03** | **HIGH** | Execution / Windows | Windows Batch Spawning Blocked for Non-pnpm Package Managers | `packages/executor/src/process-runner.ts#L40-L47` |
| **SEC-04** | **HIGH** | Product Gap / Gating | Android Pipeline Completely Blocked by Gated Executor | `packages/executor/src/executors/external-action-gated-executor.ts` |
| **SEC-05** | **HIGH** | Concurrency / Windows | Non-Atomic Lease Update Window on Windows | `packages/workflow-engine/src/locks/lock-manager.ts#L74-L82` |
| **SEC-06** | **HIGH** | Architecture Debt | Dual / Disconnected Adapter Implementations (Setup vs Runtime) | `packages/vercel-adapter` vs `packages/providers/src/vercel` |
| **SEC-07** | **MEDIUM** | Security / Auth | Local Master Key Stored in Plaintext on User Filesystem | `packages/providers/src/security/deployment-approval.ts#L63-L65` |
| **SEC-08** | **MEDIUM** | Architecture Debt | Stub Packages Inflating Monorepo Footprint | `packages/metadata-manager`, `plugin-system`, `release-engine`, `versioning` |
| **SEC-09** | **MEDIUM** | Provider Gap | Missing Runtime Deployment Providers for Netlify, Railway, Render | `packages/providers/src/provider-registry.ts` |
| **SEC-10** | **MEDIUM** | Concurrency | Sequential Layer Execution in DAG Pipeline Runner | `packages/workflow-engine/src/runtime/pipeline-runner.ts#L196-L250` |
| **SEC-11** | **LOW** | Code Quality | Empty Template Directories With Orphaned `.gitkeep` Files | `templates/*` |
| **SEC-12** | **LOW** | Documentation | Complete Absence of Engineering and Architecture Documentation | `docs/` |

---

### 3. In-Depth Technical Analysis of Findings

#### Finding SEC-01: Windows Atomic Overwrite Fail-Closed Failure Mode
- **Priority:** **CRITICAL**
- **Impact:** Crashes pipeline execution on Windows whenever atomic file replacement is attempted without a registered mock adapter.
- **Root Cause Analysis:**
  In `packages/workflow-engine/src/locks/windows-adapter.ts#L63-L86`:
  ```ts
  export function atomicReplaceExistingTarget(targetPath: string, replacementPath: string, backupPath?: string): void {
    if (fs.existsSync(targetPath)) {
      if (process.platform === "win32") {
        if (isNativeWindowsReplaceAvailable()) {
          replaceFileWithNativeAdapter(targetPath, replacementPath, backupPath);
          return;
        }
        // Pure Node on Windows: fail closed without modifying existing target
        try { fs.unlinkSync(replacementPath); } catch {}
        throw new PipelineLockError(
          "ATOMIC_REPLACE_UNAVAILABLE",
          `Atomic file replacement for existing target '${targetPath}' is unavailable on Windows without native ReplaceFileW...`
        );
      }
    }
    fs.renameSync(replacementPath, targetPath);
  }
  ```
  Because no native `ReplaceFileW` addon is bundled in the workspace, any operation on Windows that invokes `atomicReplaceExistingTarget` over an existing file will immediately abort with `ATOMIC_REPLACE_UNAVAILABLE`.
- **Remediation:** Implement a lightweight native C/C++ or Rust Node-API addon binding `ReplaceFileW` from `kernel32.dll`, or provide an explicit transactional fallback.

---

#### Finding SEC-02: Gate 2 Native Windows Lock Subsystem Completely Missing
- **Priority:** **CRITICAL**
- **Impact:** System relies entirely on pure Node.js directory-based locking (`fs.mkdirSync`), which does not implement any of the specified Gate 2 features (`LockFileEx`, `UnlockFileEx`, `CancelIoEx`, `IOCP`, `OVERLAPPED`, `Arc`, or atomic reference accounting).
- **Root Cause Analysis:**
  Previous milestones (Gate 2.1 through Gate 2.8) produced detailed specifications and theoretical designs, but **zero implementation code** was ever committed to the repository. No `Cargo.toml`, no Rust files, and no native binaries exist.
- **Remediation:** Keep Gate 3 **STRICTLY LOCKED**. Formally decide whether the TypeScript directory lock meets current product reliability needs, or schedule a dedicated native implementation milestone before Gate 3 unlock.

---

#### Finding SEC-03: Windows Batch Spawning Blocked for Non-pnpm Package Managers
- **Priority:** **HIGH**
- **Impact:** Spawning build, test, or lint scripts fails immediately on Windows if the project uses `npm`, `yarn`, `bun`, or tools like `eas.cmd`.
- **Root Cause Analysis:**
  In `packages/executor/src/process-runner.ts#L40-L47`:
  ```ts
  // Explicitly allowlist verified package managers on Windows
  if (baseName !== "pnpm") {
    throw new LaunchFlowError(
      `Unsupported Windows batch executable "${executable}". Direct execution of arbitrary .cmd/.bat files with shell: false is blocked.`,
      "PROCESS_SPAWN_FAILED",
      `Only verified package manager wrappers (pnpm) are currently supported on Windows. Use a native binary or configure a supported package manager.`
    );
  }
  ```
  This check was introduced to mitigate Node.js CVE-2024-27980 (Windows command injection via batch files spawned with `shell: false`). However, it hardcodes an allowlist containing **only pnpm**. If a detected repository uses `npm` (`npm.cmd`) or `yarn` (`yarn.cmd`), `process-runner.ts` rejects execution with `PROCESS_SPAWN_FAILED`.
- **Remediation:** Extend `resolveWindowsInvocation()` to safely locate the companion `.cjs`/`.js` entry point for `npm` and `yarn` (e.g. `npm-cli.js`), running them directly via `process.execPath` (node.exe) with `shell: false`.

---

#### Finding SEC-04: Android Pipeline Completely Blocked by Gated Executor
- **Priority:** **HIGH**
- **Impact:** Android APK generation and publishing cannot run in real mode.
- **Root Cause Analysis:**
  In `packages/executor/src/executors/provider-step-executor.ts#L38-L40`:
  ```ts
  if (step.pipelineId !== "web") {
    return await this.fallbackGated.execute(step, context);
  }
  ```
  And in `packages/executor/src/executors/external-action-gated-executor.ts#L45-L50`:
  ```ts
  throw new LaunchFlowError(
    `Step "${step.stepId}" requires "external-actions" permission (${step.executorType}), which is strictly blocked in Phase 5.2. External deployments, EAS builds, and GitHub releases are scheduled for Phase 6.`,
    "EXTERNAL_ACTIONS_BLOCKED"
  );
  ```
  Furthermore, `apps/cli/src/commands/lifecycle-commands.ts#L732` marks `launchflow release` as `implemented: false`.
- **Remediation:** Implement an EAS release provider in `packages/providers/src/eas/`, connect it in `ProviderStepExecutor`, and implement the real `launchflow release` lifecycle.

---

#### Finding SEC-05: Non-Atomic Lease Update Window on Windows
- **Priority:** **HIGH**
- **Impact:** Potential lock loss or lease corruption if a crash occurs between `unlinkSync` and `renameSync`.
- **Root Cause Analysis:**
  In `packages/workflow-engine/src/locks/lock-manager.ts#L74-L82`:
  ```ts
  if (process.platform === "win32" && fs.existsSync(targetPath)) {
    if (allowLeaseUnlink) {
      try {
        fs.unlinkSync(targetPath);
      } catch {}
      fs.renameSync(tempPath, targetPath);
      return;
    }
  }
  ```
  To bypass the lack of atomic replacement on Windows, `lock-manager.ts` deletes `lease.json` using `unlinkSync` and then renames `tempPath` to `targetPath`. If the process crashes or is killed between the `unlinkSync` and `renameSync`, the lock directory exists with no `lease.json`. On the next run, `readLeaseMetadata()` fails with `INCOMPLETE_LOCK_METADATA`, requiring manual operator unlocking.
- **Remediation:** Implement native `ReplaceFileW` to make file replacement truly atomic on Windows without unlinking.

---

#### Finding SEC-06: Dual / Disconnected Adapter Implementations
- **Priority:** **HIGH**
- **Impact:** Code fragmentation, architectural confusion, and maintenance overhead.
- **Root Cause Analysis:**
  The repository has two completely separate adapter paradigms:
  1. **Phase 2 Setup Adapters:** (`packages/*-adapter/`) implementing `SetupProviderAdapter` (project creation, env var configuration, Git linking).
  2. **Phase 6 Runtime Providers:** (`packages/providers/src/*`) implementing `WebDeploymentProvider` (runtime deployment, health checks, rollback, active intent store).
  Vercel is the only provider implemented in both places (`packages/vercel-adapter` and `packages/providers/src/vercel`). Netlify, Railway, and Render exist only as Phase 2 Setup Adapters and cannot be targeted for Day-2 deployments via `launchflow run web`.
- **Remediation:** Unify the provider model into a cohesive provider plugin architecture where a single provider class or package exports both `setup` and `deployment` capabilities.

---

#### Finding SEC-07: Local Master Key Stored in Plaintext on User Filesystem
- **Priority:** **MEDIUM**
- **Impact:** Any process running under the same user account can read the HMAC signing key and forge deployment approval tokens.
- **Root Cause Analysis:**
  In `packages/providers/src/security/deployment-approval.ts#L63-L65`:
  ```ts
  const newKey = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(keyPath, newKey, { encoding: "utf8", mode: 0o600 });
  ```
  The 256-bit HMAC key is stored as a plaintext hex string in `%LOCALAPPDATA%\LaunchFlow\secrets\master.key` (Windows) or `~/.local/state/launchflow/secrets/master.key` (POSIX). While file permissions are restricted to `0o600`, there is no OS keychain / DPAPI (Data Protection API) encryption applied.
- **Remediation:** On Windows, wrap master key persistence with Windows DPAPI (`CryptProtectData`); on macOS, use Keychain; on Linux, use Secret Service API.

---

#### Finding SEC-08: Stub Packages Inflating Monorepo Footprint
- **Priority:** **MEDIUM**
- **Impact:** Misleading project structure and empty packages that export `IMPLEMENTED = false`.
- **Root Cause Analysis:**
  Four packages in `packages/`:
  - `metadata-manager`
  - `plugin-system`
  - `release-engine`
  - `versioning`
  are 1-line stubs created in Phase 1 that were never implemented.
- **Remediation:** Either implement their functionality (version bumping in `versioning`, release publishing in `release-engine`) or consolidate them into core engines to reduce monorepo maintenance overhead.

---

#### Finding SEC-09: Sequential Layer Execution in DAG Pipeline Runner
- **Priority:** **MEDIUM**
- **Impact:** Underutilization of multi-core CPU capacity during independent build/test tasks.
- **Root Cause Analysis:**
  `topological-sort.ts` correctly partitions independent steps into concurrent execution layers (`executionLayers: [ ["step-lint", "step-typecheck"] ]`). However, in `pipeline-runner.ts#L196`, steps are executed sequentially in a `for (const stepId of plan.dag.topologicalOrder)` loop rather than executing layer members concurrently via `Promise.allSettled()`.
- **Remediation:** Update `pipeline-runner.ts` to execute steps within the same topological layer concurrently using bounded worker pools while streaming isolated log buffers.

