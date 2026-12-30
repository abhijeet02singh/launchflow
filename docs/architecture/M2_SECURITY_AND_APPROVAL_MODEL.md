# LaunchFlow M2.1 — Security and Release Approval Model

**Document Status:** Technical Design (`STRICT_DESIGN_ONLY_MODE`)  
**Date:** 2026-11-17  
**Baseline:** M1.3 `master.key` NTFS DACL (`deployment-approval.ts`) | M0 Gate 3 Boundary  
**Governance:** Gate 3 STRICTLY LOCKED

---

## 1. `ReleaseApprovalToken` Contract (`DESIGN_PROPOSAL`)

Modeled after `SOURCE_VERIFIED` `DeployApprovalToken` in [`deployment-approval.ts`](file:///c:/Users/ankit/Downloads/project/launchflow/packages/providers/src/security/deployment-approval.ts), signed with HMAC-SHA256 using LaunchFlow's protected `master.key` (M1.3 User + SYSTEM NTFS DACL):

```typescript
export interface ReleaseApprovalToken {
  readonly schemaVersion: "1.0";
  readonly tokenId: string;
  readonly issuedAt: string;
  readonly expiresAt: string; // Default TTL: 600s
  readonly workspaceId: string;
  readonly canonicalProjectRoot: string;
  readonly pipelineId: "android";
  readonly exactOperation: "android-release";
  readonly planHash: string;
  readonly intentId: string;
  readonly versionName: string;
  readonly versionCode: number;
  readonly buildProfile: string;
  readonly targetTag: string;
  readonly targetRepository?: string | undefined; // "owner/repo"
  readonly requiredEnvVarNames: readonly string[]; // e.g. ["EXPO_TOKEN", "GITHUB_TOKEN"]
  readonly signature: string; // HMAC-SHA256 over canonical JSON excluding "signature"
}
```

### Cryptographic & Replay Invariants
1. **Master Key Protection (`SOURCE_VERIFIED`):** `master.key` is protected by M1.3 `applyAndVerifyProtectedDacl` (Current User + `S-1-5-18`, `SE_DACL_PROTECTED = true`) and is never deleted or overwritten if DACL verification fails.
2. **Canonical Binding:** Token verification uses `crypto.timingSafeEqual` and checks `schemaVersion`, `expiresAt`, `canonicalProjectRoot`, `planHash`, `intentId`, `versionName`, `versionCode`, `buildProfile`, and `targetTag`. Any drift invalidates the token (`RELEASE_APPROVAL_INVALIDATED`).
3. **Single-Use Consumption & Crash Recovery (Per M0 FCR-03):**
   - Token is atomically recorded in `consumed-release-tokens.json` (via `atomicReplaceTarget`) **before** dispatching `eas build`.
   - Replaying a consumed token for a new plan fails closed (`RELEASE_APPROVAL_ALREADY_CONSUMED`).
   - Resuming an interrupted `active-android-intent.json` (`--reconcile`) reconciles the existing intent *without* consuming a new token or dispatching a new build.

---

## 2. Two-Layer Authorization Boundary (Token vs. Gate 3) (`DESIGN_PROPOSAL`)

`ReleaseApprovalToken` **never** bypasses Gate 3 (`EXTERNAL_ACTIONS_BLOCKED`):

```text
Step Execution ("external-actions")
  ├── 1. Is dryRun === true?
  │      └── YES → Execute dry-run simulation (zero mutations)
  ├── 2. Is Gate 3 LOCKED (EXTERNAL_ACTIONS_BLOCKED)?
  │      └── YES → FAIL CLOSED ("EXTERNAL_ACTIONS_BLOCKED") — even with valid ReleaseApprovalToken!
  └── 3. Gate 3 UNLOCKED (future M2 execution authorization)
         ├── Validate ReleaseApprovalToken (HMAC, expiry, planHash, version, profile, repo)
         ├── Atomically consume tokenId
         └── Execute external action with PreTriggerReleaseIntent
```

---

## 3. Credential, SSRF & Command Execution Security (`DESIGN_PROPOSAL`)

1. **Secrets (`EXPO_TOKEN`, `GITHUB_TOKEN`):**
   - Never stored in `launchflow.yml`, `WorkflowExecutionPlan`, `ReleaseApprovalToken`, `PreTriggerReleaseIntent`, `ReleaseRecord`, or `release-metadata.json`.
   - Injected only via `buildProcessEnvironment` and registered in `StreamingSecretRedactor`.
   - `GitHubClient` errors pass through `redactSecrets` before logging or throwing.
2. **Process Execution:**
   - All CLI invocations (`eas`) use `shell: false` with verified companion JS resolution (`process.execPath`).
   - Remote `npx` / `pnpm dlx` / `yarn dlx` remain blocked by M1.3 `assertGate3PackageExecutionPolicy`.
3. **SSRF & Artifact Integrity:**
   - EAS APK download URLs must be `https://`, pass `ssrf-verifier`, enforce `maxBytes`, and pass ZIP/APK signature + streaming SHA-256 verification before GitHub upload.

