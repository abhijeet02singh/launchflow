import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  atomicReplaceTarget,
  resolveWorkspaceStateDir,
  type StateStoreOptions
} from "@launchflow/snapshot-manager";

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
  readonly idempotencyKey: string;
  readonly planHash: string;
  readonly approvalTokenId: string;
  readonly easProjectId?: string | undefined;
  readonly applicationId?: string | undefined;
  readonly versionName: string;
  readonly versionCode: number;
  readonly previousVersionName: string;
  readonly previousVersionCode: number;
  readonly buildProfile: string;
  readonly targetTag: string;
  readonly githubOwner?: string | undefined;
  readonly githubRepo?: string | undefined;
  readonly easBuildId?: string | undefined;
  readonly apkArtifactUrl?: string | undefined;
  readonly apkLocalPath?: string | undefined;
  readonly apkSha256?: string | undefined;
  readonly apkByteLength?: number | undefined;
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
  readonly easBuildId?: string | undefined;
  readonly apkSha256?: string | undefined;
  readonly apkByteLength?: number | undefined;
  readonly githubReleaseUrl?: string | undefined;
  readonly apkDownloadUrl?: string | undefined;
  readonly metadataSynced: boolean;
  readonly status: "completed" | "failed" | "reconciliation-required";
  readonly completedAt: string;
}

export function resolveAndroidReleaseStateDir(
  canonicalProjectRoot: string,
  options?: StateStoreOptions,
  ensureExists = false
): string {
  const dir = path.join(resolveWorkspaceStateDir(canonicalProjectRoot, options), "releases", "android");
  if (ensureExists) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}

function writeJsonAtomic(targetPath: string, data: unknown): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stagedPath = path.join(dir, `.tmp-rel-${process.pid}-${crypto.randomUUID()}.json`);
  try {
    const fd = fs.openSync(stagedPath, "w", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(data, null, 2) + "\n", "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    atomicReplaceTarget({
      targetPath,
      stagedPath,
      protectDacl: true
    });
  } catch (err: unknown) {
    if (fs.existsSync(stagedPath)) {
      try {
        fs.unlinkSync(stagedPath);
      } catch {
        // best-effort
      }
    }
    throw err;
  }
}

export function computeReleaseIdempotencyKey(params: {
  planHash: string;
  versionName: string;
  versionCode: number;
  buildProfile: string;
}): string {
  return crypto
    .createHash("sha256")
    .update(`${params.planHash}:${params.versionName}:${params.versionCode}:${params.buildProfile}`, "utf8")
    .digest("hex");
}

export function saveActiveReleaseIntent(
  canonicalProjectRoot: string,
  intent: PreTriggerReleaseIntent,
  options?: StateStoreOptions
): void {
  const dir = resolveAndroidReleaseStateDir(canonicalProjectRoot, options, true);
  writeJsonAtomic(path.join(dir, "active-android-intent.json"), intent);
}

export function getActiveReleaseIntent(
  canonicalProjectRoot: string,
  options?: StateStoreOptions
): PreTriggerReleaseIntent | null {
  const dir = resolveAndroidReleaseStateDir(canonicalProjectRoot, options, false);
  const intentPath = path.join(dir, "active-android-intent.json");
  if (!fs.existsSync(intentPath)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(intentPath, "utf8")) as PreTriggerReleaseIntent;
}

export function clearActiveReleaseIntent(
  canonicalProjectRoot: string,
  options?: StateStoreOptions
): void {
  const dir = resolveAndroidReleaseStateDir(canonicalProjectRoot, options, false);
  const intentPath = path.join(dir, "active-android-intent.json");
  if (fs.existsSync(intentPath)) {
    fs.unlinkSync(intentPath);
  }
}

export function saveReleaseRecord(
  canonicalProjectRoot: string,
  record: ReleaseRecord,
  options?: StateStoreOptions
): void {
  const dir = resolveAndroidReleaseStateDir(canonicalProjectRoot, options, true);
  writeJsonAtomic(path.join(dir, "latest-android-release.json"), record);
}

export function getLatestReleaseRecord(
  canonicalProjectRoot: string,
  options?: StateStoreOptions
): ReleaseRecord | null {
  const dir = resolveAndroidReleaseStateDir(canonicalProjectRoot, options, false);
  const recordPath = path.join(dir, "latest-android-release.json");
  if (!fs.existsSync(recordPath)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(recordPath, "utf8")) as ReleaseRecord;
}

