# LaunchFlow — Milestone M0: Deliverable 08
## Retain, Improve, Remove & Build Decisions

**Audit Target:** Local workspace `C:\Users\ankit\Downloads\project\launchflow`  
**Audit Date:** 2026-11-11  
**Auditor Roles:** Principal Software Architect, Staff Full-Stack Engineer, DevOps Architect  
**Audit Boundary:** Strictly Read-Only  
**Gate 3 Status:** STRICTLY LOCKED  

---

### 1. Decision Framework

To maximize engineering velocity while safeguarding platform integrity, every package, subsystem, and component is assigned an explicit, evidence-based architectural decision:
- **RETAIN:** Existing implementation is clean, well-tested, functional, and aligns with the original vision. Keep intact.
- **IMPROVE:** Existing implementation is fundamentally sound but requires bug fixes, platform hardening, or feature completion.
- **REFACTOR:** Existing implementation has structural defects, duplication, or design disconnects requiring reorganization without altering its purpose.
- **REMOVE:** Redundant, dead, or misleading code that should be eliminated to simplify the codebase.
- **BUILD:** Essential original vision capability that does not currently exist.
- **DEFER:** Secondary or advanced capability not required for the immediate next phase.

---

### 2. Decision Matrix by Package and Component

| Package / Component | Current State | Audit Decision | Architectural Rationale |
| :--- | :--- | :---: | :--- |
| **`@launchflow/core`** | Fully functional domain types & contracts | **RETAIN** | Comprehensive, type-safe foundation covering all platforms, engines, permissions, and errors. |
| **`@launchflow/logger`** | Fully functional structured logger | **RETAIN** | Clean secret redaction, custom secret registration, and in-memory log history. |
| **`@launchflow/detector`** | 15 scanners for frameworks, DBs, Git | **RETAIN** | Deep, robust, and accurate discovery engine across polyglot project structures. |
| **`@launchflow/config`** | Config & GitHub Actions generator | **IMPROVE** | Solid generation logic with commit-SHA pinning; needs cleanup of template loading and variable interpolation. |
| **`@launchflow/diff-engine`**| Preview builder and unified diff | **RETAIN** | High-fidelity textual diffing with accurate conflict detection. |
| **`@launchflow/permissions`**| 3-tier permission model & token hashing | **RETAIN** | Deterministic SHA-256 `planHash` calculation and single-use approval token verification are robust. |
| **`@launchflow/snapshot-manager`**| Apply & Revert engine with state store | **IMPROVE** | Core snapshot journaling and rollback work well; improve atomic file replacement on Windows to prevent `EPERM`. |
| **`@launchflow/executor`** | Process runner, redactor, approval check | **IMPROVE** | Robust process spawning and CVE-2024-27980 protection; extend Windows `.cmd` resolution to `npm` and `yarn`. |
| **`@launchflow/lifecycle`** | 10-stage lifecycle, declarative steps | **RETAIN** | Clean separation between Web and Android pipelines. |
| **`@launchflow/workflow-engine`** (DAG, Journal, Recovery) | Topological DAG sort, durable journal, recovery engine | **RETAIN** | Durable append-only journal (`.jsonl`), checkpoint generations, and crash recovery are rock-solid. |
| **`@launchflow/workflow-engine`** (Locks) | Directory-based lock manager | **IMPROVE** | TypeScript directory lock works well; replace `windows-adapter.ts` fail-closed stub with real Win32 `ReplaceFileW`. |
| **Gate 2 Native Rust / IOCP Lock Module** | 0% implemented (Specification only) | **DEFER** | Do not block overall platform launch on a complex kernel driver. Directory locking is verified; revisit native Rust after M1. |
| **`packages/vercel-adapter` & `packages/providers`** | Disconnected dual-adapter implementation | **REFACTOR** | Unify Phase 2 Setup Adapter and Phase 6 Runtime Provider into a consolidated provider architecture. |
| **Phase 2 Setup Adapters** (Netlify, Railway, Render, Neon, Supabase, Mongo) | Functional setup & provisioning adapters | **RETAIN** | Excellent provisioning, connection string parsing, and data-plane ping verification. |
| **Runtime Providers for Netlify, Railway, Render** | Missing in `packages/providers` | **BUILD** | Implement runtime deployment providers matching the `WebDeploymentProvider` contract established by Vercel. |
| **`@launchflow/versioning`** | 1-line stub (`IMPLEMENTED = false`) | **BUILD** | Implement real SemVer bump logic (`patch`, `minor`, `major`) and release note parsing. |
| **`@launchflow/release-engine`** | 1-line stub (`IMPLEMENTED = false`) | **BUILD** | Implement release orchestration, EAS build invocation, APK checksum generation, and GitHub Releases asset publishing. |
| **`@launchflow/metadata-manager`**| 1-line stub (`IMPLEMENTED = false`) | **REMOVE / CONSOLIDATE** | Redundant; release metadata generation is already cleanly handled in `config-generator.ts`. Consolidate into `release-engine`. |
| **`@launchflow/plugin-system`** | 1-line stub (`IMPLEMENTED = false`) | **DEFER** | External third-party plugin system is not required for core product functionality; defer to future milestone. |
| **`templates/*`** | Empty directories with `.gitkeep` | **REMOVE** | Misleading; template generation is handled programmatically in `config-generator.ts`. Delete empty directories. |
| **`apps/cli`** | 14 functional commands, 1 stub command | **IMPROVE** | Implement real `launchflow release` command logic, connecting it to the built `release-engine`. |

---

### 3. Summary of Action Items

1. **Retain (Do Not Rewrite):**
   - Core contracts (`@launchflow/core`)
   - Structured logger (`@launchflow/logger`)
   - Detection engine (`@launchflow/detector`)
   - Diff preview engine (`@launchflow/diff-engine`)
   - Cryptographic approval model (`@launchflow/permissions`)
   - DAG workflow engine, journals, checkpoints, and recovery (`@launchflow/workflow-engine`)
   - Setup adapters for GitHub, Vercel, Netlify, Railway, Render, Neon, Supabase, MongoDB Atlas.
   - Vercel runtime deployment provider (`packages/providers/src/vercel`).
2. **Improve (Harden & Complete):**
   - Windows file replacement in `windows-adapter.ts` and `apply-engine.ts`.
   - Windows executable resolution in `process-runner.ts` to support `npm` and `yarn`.
   - DAG execution concurrency (run layer steps concurrently instead of sequentially).
3. **Refactor (Consolidate):**
   - Merge Phase 2 Setup Adapters and Phase 6 Runtime Deployment Providers into a single coherent provider contract.
4. **Remove (Prune Dead Code):**
   - Delete empty `templates/*` directories.
   - Consolidate stub `@launchflow/metadata-manager` into `@launchflow/release-engine`.
5. **Build (Construct Missing Functionality):**
   - Android EAS build invocation and APK checksum verification.
   - GitHub Releases APK upload adapter.
   - Real semantic versioning in `@launchflow/versioning`.
   - Runtime deployment providers for Netlify, Railway, and Render.
   - Real CLI `launchflow release` command execution path.
6. **Defer (Post-M1):**
   - Gate 2 native Rust Windows lock module (keep directory lock for now; evaluate native addon later).
   - Third-party plugin ecosystem (`@launchflow/plugin-system`).

