# LaunchFlow M2.1 — Android Release Intent & Recovery State Machine

**Document Status:** Technical Design (`STRICT_DESIGN_ONLY_MODE`)  
**Date:** 2026-11-17  
**Baseline:** M0 FCR-02, FCR-03, FCR-06 | M1.3 `atomicReplaceTarget`  
**Governance:** Gate 3 STRICTLY LOCKED

---

## 1. Durable Release State Artifacts (`DESIGN_PROPOSAL`)

Stored under LaunchFlow's protected state directory (`<stateDir>/releases/android/`), persisted atomically via M1.3 `atomicReplaceTarget` (`protectDacl: true`):
- `active-android-intent.json` (`PreTriggerReleaseIntent`) — written *before* any external EAS or GitHub mutation.
- `latest-android-release.json` (`ReleaseRecord`) — updated upon completion or terminal failure.
- `release-audit-events.json` — append-only structured release audit log (zero secrets).

```typescript
export type AndroidReleasePhaseState =
  | "INTENT_CREATED"
  | "VERSION_BUMP_IN_PROGRESS"
  | "VERSION_BUMPED"
  | "EAS_BUILD_DISPATCHED"
  | "EAS_BUILD_COMPLETED"
  | "APK_VERIFIED"
  | "GITHUB_RELEASE_CREATED"
  | "GITHUB_ASSET_UPLOADED"
  | "METADATA_SYNCED"
  | "COMPLETED"
  | "RECONCILIATION_REQUIRED"
  | "FAILED_ROLLED_BACK";

export interface PreTriggerReleaseIntent {
  readonly schemaVersion: "1.0";
  readonly intentId: string;
  readonly idempotencyKey: string; // SHA-256(planHash + versionName + versionCode + profile)
  readonly planHash: string;
  readonly approvalTokenId: string;
  readonly versionName: string;
  readonly versionCode: number;
  readonly previousVersionName: string;
  readonly previousVersionCode: number;
  readonly buildProfile: string;
  readonly targetTag: string;
  readonly githubOwner?: string | undefined;
  readonly githubRepo?: string | undefined;
  readonly easBuildId?: string | undefined;
  readonly apkSha256?: string | undefined;
  readonly githubReleaseId?: number | undefined;
  readonly state: AndroidReleasePhaseState;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ReleaseRecord {
  readonly schemaVersion: "1.0";
  readonly intentId: string;
  readonly versionName: string;
  readonly versionCode: number;
  readonly tag: string;
  readonly buildProfile: string;
  readonly easBuildId: string;
  readonly apkSha256: string;
  readonly apkByteLength: number;
  readonly githubReleaseUrl?: string | undefined;
  readonly apkDownloadUrl?: string | undefined;
  readonly metadataSynced: boolean;
  readonly status: "completed" | "failed" | "reconciliation-required";
  readonly completedAt: string;
}
```

---

## 2. State Transition Diagram (`DESIGN_PROPOSAL`)

```mermaid
stateDiagram-v2
    [*] --> INTENT_CREATED: Persist PreTriggerReleaseIntent (atomicReplaceTarget)
    INTENT_CREATED --> VERSION_BUMPED: Bump package.json & app.json (atomicReplaceTarget)
    VERSION_BUMPED --> EAS_BUILD_DISPATCHED: Consume ReleaseApprovalToken & invoke eas build
    EAS_BUILD_DISPATCHED --> EAS_BUILD_COMPLETED: Record easBuildId & artifactUrl
    EAS_BUILD_DISPATCHED --> RECONCILIATION_REQUIRED: Crash / timeout / ambiguous network error
    EAS_BUILD_COMPLETED --> APK_VERIFIED: Download APK, check ZIP/size, compute SHA-256
    APK_VERIFIED --> GITHUB_RELEASE_CREATED: getReleaseByTag or createRelease (draft)
    GITHUB_RELEASE_CREATED --> GITHUB_ASSET_UPLOADED: Idempotent uploadReleaseAsset + publish
    GITHUB_RELEASE_CREATED --> RECONCILIATION_REQUIRED: Ambiguous HTTP 5xx / timeout
    GITHUB_ASSET_UPLOADED --> METADATA_SYNCED: atomicReplaceTarget(release-metadata.json)
    METADATA_SYNCED --> COMPLETED: Persist ReleaseRecord & clear active intent
    RECONCILIATION_REQUIRED --> EAS_BUILD_COMPLETED: eas build:view / bounded list match
    RECONCILIATION_REQUIRED --> GITHUB_RELEASE_CREATED: getReleaseByTag match
    RECONCILIATION_REQUIRED --> FAILED_ROLLED_BACK: Operator abort + version rollback
```

---

## 3. Crash & Failure Recovery Matrix (`DESIGN_PROPOSAL`)

| Crash / Failure Point | Persisted Intent State | Required Recovery Action (`--reconcile`) | Duplicate Prevention Guarantee |
| :--- | :--- | :--- | :--- |
| **Crash during version bump** | `INTENT_CREATED` | Roll back `package.json`/`app.json` from snapshot; clear intent. | Zero external mutations occurred. |
| **Crash after token consumed, before `eas build` returns** | `EAS_BUILD_DISPATCHED` (`easBuildId` absent) | Query bounded `eas build:list --json` (`createdAt >= intent.createdAt`). If 1 match → adopt `easBuildId`; if 0 or >1 → halt in `RECONCILIATION_REQUIRED` (per M0 FCR-06). | **Never** auto-dispatches a second EAS build or reuses consumed token. |
| **Crash while waiting on EAS build** | `EAS_BUILD_DISPATCHED` (`easBuildId` present) | Query `eas build:view <easBuildId> --json`. If `finished` → advance to `EAS_BUILD_COMPLETED`; if `in-progress` → resume wait; if `errored`/`canceled` → roll back local version files. | Reuses existing `easBuildId` without re-triggering build. |
| **Crash during APK download/SHA-256** | `EAS_BUILD_COMPLETED` | Re-download from `artifactUrl` to fresh `.tmp-*.apk` and re-verify SHA-256/ZIP. | Safe idempotent read-only retry. |
| **Ambiguous HTTP error on `createRelease`** | `APK_VERIFIED` | Call `getReleaseByTag(owner, repo, targetTag)`. If found → adopt `githubReleaseId` and advance to `GITHUB_RELEASE_CREATED`. | Prevents duplicate tag/release creation. |
| **Partial/broken asset upload (`state !== "uploaded"` or checksum mismatch)** | `GITHUB_RELEASE_CREATED` | Call `listReleaseAssets`: delete incomplete/mismatched asset or reuse `"uploaded"` asset matching `name` + `byteLength` + SHA-256. | Prevents duplicate or corrupted release assets. |
| **Crash during `release-metadata.json` sync** | `GITHUB_ASSET_UPLOADED` | Re-run M1.3 `atomicReplaceTarget` (and `recoverAtomicReplaceJournal` if `.lf_tx_*.journal` exists). | Atomic NTFS replacement; release already published. |

