import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  LaunchFlowError,
  VALID_INIT_TARGETS,
  type HistoryEntry,
  type SnapshotRecord
} from "@launchflow/core";
import { redactObject } from "@launchflow/logger";
import { resolveCanonicalProjectRoot } from "@launchflow/permissions";

export interface StateStoreOptions {
  /**
   * Optional custom root directory for LaunchFlow state (used by isolated unit tests).
   * If omitted, defaults to `process.env.LAUNCHFLOW_STATE_DIR` or user-level OS state directory.
   */
  readonly stateRootDir?: string;
  /**
   * Explicit opt-in for storing state inside `<projectRoot>/.launchflow`.
   * False by default so target project directories remain completely clean.
   */
  readonly useProjectLocalState?: boolean;
}

const FileSnapshotStateSchema = z.object({
  exists: z.boolean(),
  content: z.string().nullable(),
  sha256: z.string().nullable(),
  byteLength: z.number().int().nonnegative()
});

const SnapshotRecordSchema = z.object({
  schemaVersion: z.literal("1.0"),
  snapshotId: z.string().min(1),
  createdAt: z.string().min(1),
  canonicalProjectRoot: z.string().min(1),
  projectName: z.string().min(1),
  selectedTarget: z.enum(VALID_INIT_TARGETS),
  planHash: z.string().min(1),
  approvalTokenId: z.string().min(1),
  files: z.array(
    z.object({
      relativePath: z.string().min(1),
      pipeline: z.enum(["shared", "web", "android"]),
      classification: z.enum(["create", "update", "keep-existing", "unchanged"]),
      modifiedByApply: z.boolean(),
      before: FileSnapshotStateSchema,
      after: FileSnapshotStateSchema
    })
  ),
  integrityHash: z.string().min(1)
});

const HistoryEntrySchema = z.object({
  schemaVersion: z.literal("1.0"),
  eventId: z.string().min(1),
  eventType: z.enum(["apply", "revert"]),
  timestamp: z.string().min(1),
  canonicalProjectRoot: z.string().min(1),
  projectName: z.string().min(1),
  snapshotId: z.string().min(1),
  planHash: z.string().min(1),
  approvalTokenId: z.string().min(1),
  affectedFiles: z.array(z.string()),
  summary: z.string().min(1)
});

const HistoryFileSchema = z.object({
  schemaVersion: z.literal("1.0"),
  entries: z.array(HistoryEntrySchema)
});

/**
 * Computes the deterministic SHA-256 integrity hash for a `SnapshotRecord` (excluding `integrityHash` itself).
 */
export function computeSnapshotIntegrityHash(
  recordWithoutIntegrity: Omit<SnapshotRecord, "integrityHash">
): string {
  const payload = JSON.stringify({
    schemaVersion: recordWithoutIntegrity.schemaVersion,
    snapshotId: recordWithoutIntegrity.snapshotId,
    createdAt: recordWithoutIntegrity.createdAt,
    canonicalProjectRoot: recordWithoutIntegrity.canonicalProjectRoot,
    projectName: recordWithoutIntegrity.projectName,
    selectedTarget: recordWithoutIntegrity.selectedTarget,
    planHash: recordWithoutIntegrity.planHash,
    approvalTokenId: recordWithoutIntegrity.approvalTokenId,
    files: recordWithoutIntegrity.files
  });
  return crypto.createHash("sha256").update(payload, "utf8").digest("hex");
}

function getDefaultUserStateBaseDir(): string {
  const envOverride = process.env["LAUNCHFLOW_STATE_DIR"];
  if (envOverride && envOverride.trim().length > 0) {
    return path.resolve(envOverride.trim());
  }

  if (process.platform === "win32") {
    const localAppData = process.env["LOCALAPPDATA"];
    if (localAppData) {
      return path.join(localAppData, "LaunchFlow", "state");
    }
  } else {
    const xdgState = process.env["XDG_STATE_HOME"];
    if (xdgState) {
      return path.join(xdgState, "launchflow", "state");
    }
    return path.join(os.homedir(), ".local", "state", "launchflow", "state");
  }

  return path.join(os.homedir(), ".launchflow", "state");
}

/**
 * Resolves the state directory for a specific project workspace WITHOUT creating it on disk.
 * Ensures read-only commands (`preview`, `status`, `history`) never create directories.
 */
export function resolveWorkspaceStateDir(
  projectRoot: string,
  options: StateStoreOptions = {}
): string {
  const canonicalRoot = resolveCanonicalProjectRoot(projectRoot);

  if (options.useProjectLocalState) {
    return path.join(canonicalRoot, ".launchflow");
  }

  const baseDir = options.stateRootDir
    ? path.resolve(options.stateRootDir)
    : getDefaultUserStateBaseDir();

  const normalizedForHash =
    process.platform === "win32" ? canonicalRoot.toLowerCase() : canonicalRoot;
  const hashPrefix = crypto
    .createHash("sha256")
    .update(normalizedForHash, "utf8")
    .digest("hex")
    .slice(0, 16);

  const safeSlug =
    path
      .basename(canonicalRoot)
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "-")
      .replace(/-+/g, "-")
      .slice(0, 32) || "workspace";

  return path.join(baseDir, `${safeSlug}-${hashPrefix}`);
}

function ensurePrivateDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
}

function atomicWriteStateFile(filePath: string, content: string): void {
  ensurePrivateDir(path.dirname(filePath));
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err: unknown) {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Best-effort temp cleanup
      }
    }
    throw err;
  }
}

/**
 * Persists an immutable `SnapshotRecord` in `<stateDir>/snapshots/<snapshotId>.json`.
 * Refuses to overwrite if a snapshot with the same ID already exists.
 */
export function saveImmutableSnapshotRecord(
  recordWithoutIntegrity: Omit<SnapshotRecord, "integrityHash">,
  options: StateStoreOptions = {}
): { snapshot: SnapshotRecord; stateDir: string } {
  const stateDir = resolveWorkspaceStateDir(
    recordWithoutIntegrity.canonicalProjectRoot,
    options
  );
  const snapshotsDir = path.join(stateDir, "snapshots");
  ensurePrivateDir(snapshotsDir);

  const sanitizedBase = redactObject(recordWithoutIntegrity) as Omit<
    SnapshotRecord,
    "integrityHash"
  >;
  const integrityHash = computeSnapshotIntegrityHash(sanitizedBase);
  const fullRecord: SnapshotRecord = {
    ...sanitizedBase,
    integrityHash
  };

  const snapshotFilePath = path.join(snapshotsDir, `${fullRecord.snapshotId}.json`);
  if (fs.existsSync(snapshotFilePath)) {
    throw new LaunchFlowError(
      `Immutable snapshot "${fullRecord.snapshotId}" already exists and cannot be overwritten.`,
      "IMMUTABLE_SNAPSHOT_VIOLATION"
    );
  }

  atomicWriteStateFile(snapshotFilePath, `${JSON.stringify(fullRecord, null, 2)}\n`);
  return { snapshot: fullRecord, stateDir };
}

/**
 * Loads and validates a `SnapshotRecord` by ID (or loads the most recent snapshot if `snapshotId` is omitted).
 * Verifies both Zod schema and SHA-256 `integrityHash` to detect snapshot corruption.
 */
export function loadVerifiedSnapshotRecord(
  projectRoot: string,
  snapshotId?: string,
  options: StateStoreOptions = {}
): SnapshotRecord {
  const stateDir = resolveWorkspaceStateDir(projectRoot, options);
  const snapshotsDir = path.join(stateDir, "snapshots");

  if (!fs.existsSync(snapshotsDir)) {
    throw new LaunchFlowError(
      "No LaunchFlow snapshots exist for this workspace yet.",
      "SNAPSHOT_NOT_FOUND",
      "Run `launchflow apply` before attempting to revert."
    );
  }

  let targetFile: string;
  if (snapshotId) {
    if (!/^[A-Za-z0-9_-]+$/.test(snapshotId)) {
      throw new LaunchFlowError(
        `Invalid snapshot ID "${snapshotId}".`,
        "INVALID_SNAPSHOT_ID"
      );
    }
    targetFile = path.join(snapshotsDir, `${snapshotId}.json`);
    if (!fs.existsSync(targetFile)) {
      throw new LaunchFlowError(
        `Snapshot "${snapshotId}" was not found in ${snapshotsDir}.`,
        "SNAPSHOT_NOT_FOUND"
      );
    }
  } else {
    const files = fs
      .readdirSync(snapshotsDir)
      .filter((f) => f.endsWith(".json"))
      .sort();
    if (files.length === 0) {
      throw new LaunchFlowError(
        "No LaunchFlow snapshots exist for this workspace yet.",
        "SNAPSHOT_NOT_FOUND"
      );
    }
    targetFile = path.join(snapshotsDir, files[files.length - 1]!);
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(fs.readFileSync(targetFile, "utf8"));
  } catch {
    throw new LaunchFlowError(
      `Snapshot file "${path.basename(targetFile)}" is corrupted (invalid JSON).`,
      "CORRUPTED_SNAPSHOT"
    );
  }

  const schemaCheck = SnapshotRecordSchema.safeParse(parsedRaw);
  if (!schemaCheck.success) {
    throw new LaunchFlowError(
      `Snapshot file "${path.basename(targetFile)}" failed schema validation.`,
      "CORRUPTED_SNAPSHOT"
    );
  }

  const record = schemaCheck.data as SnapshotRecord;
  const expectedIntegrity = computeSnapshotIntegrityHash(record);
  if (record.integrityHash !== expectedIntegrity) {
    throw new LaunchFlowError(
      `Snapshot "${record.snapshotId}" failed SHA-256 integrity verification (tampering or corruption detected).`,
      "CORRUPTED_SNAPSHOT"
    );
  }

  return record;
}

/**
 * Lists all verified snapshots for a workspace in chronological order (read-only).
 */
export function listWorkspaceSnapshots(
  projectRoot: string,
  options: StateStoreOptions = {}
): readonly SnapshotRecord[] {
  const stateDir = resolveWorkspaceStateDir(projectRoot, options);
  const snapshotsDir = path.join(stateDir, "snapshots");
  if (!fs.existsSync(snapshotsDir)) {
    return [];
  }

  const files = fs
    .readdirSync(snapshotsDir)
    .filter((f) => f.endsWith(".json"))
    .sort();

  const records: SnapshotRecord[] = [];
  for (const file of files) {
    const id = file.replace(/\.json$/, "");
    records.push(loadVerifiedSnapshotRecord(projectRoot, id, options));
  }
  return records;
}

/**
 * Reads the append-only audit history for a workspace (read-only; returns `[]` if none exists).
 */
export function readWorkspaceHistory(
  projectRoot: string,
  options: StateStoreOptions = {}
): readonly HistoryEntry[] {
  const stateDir = resolveWorkspaceStateDir(projectRoot, options);
  const historyPath = path.join(stateDir, "history.json");
  if (!fs.existsSync(historyPath)) {
    return [];
  }

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(historyPath, "utf8"));
  } catch {
    throw new LaunchFlowError(
      "LaunchFlow history.json is corrupted (invalid JSON).",
      "CORRUPTED_HISTORY"
    );
  }

  const parsed = HistoryFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new LaunchFlowError(
      "LaunchFlow history.json failed schema validation.",
      "CORRUPTED_HISTORY"
    );
  }

  return parsed.data.entries as HistoryEntry[];
}

/**
 * Appends a new immutable `HistoryEntry` (`apply` or `revert`) to `<stateDir>/history.json`.
 */
export function appendWorkspaceHistoryEntry(
  entry: HistoryEntry,
  options: StateStoreOptions = {}
): void {
  const stateDir = resolveWorkspaceStateDir(entry.canonicalProjectRoot, options);
  const historyPath = path.join(stateDir, "history.json");
  const existing = readWorkspaceHistory(entry.canonicalProjectRoot, options);

  const sanitizedEntry = redactObject(entry) as HistoryEntry;
  const updated = {
    schemaVersion: "1.0" as const,
    entries: [...existing, sanitizedEntry]
  };

  atomicWriteStateFile(historyPath, `${JSON.stringify(updated, null, 2)}\n`);
}

/**
 * Reads and updates the persistent ledger of consumed single-use approval token IDs.
 */
export function loadConsumedApprovalTokens(
  projectRoot: string,
  options: StateStoreOptions = {}
): ReadonlySet<string> {
  const stateDir = resolveWorkspaceStateDir(projectRoot, options);
  const ledgerPath = path.join(stateDir, "consumed-approvals.json");
  if (!fs.existsSync(ledgerPath)) {
    return new Set();
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(ledgerPath, "utf8")) as { tokenIds?: unknown };
    if (Array.isArray(parsed.tokenIds)) {
      return new Set(parsed.tokenIds.filter((id): id is string => typeof id === "string"));
    }
  } catch {
    // Ignore malformed ledger and treat as empty
  }
  return new Set();
}

const STALE_LOCK_MS = 10_000;
const LOCK_TIMEOUT_MS = 5_000;

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    if (err !== null && typeof err === "object" && "code" in err && err.code === "EPERM") {
      return true;
    }
    return false;
  }
}

function isLockStale(lockPath: string): boolean {
  try {
    const stat = fs.statSync(lockPath);
    if (Date.now() - stat.mtimeMs > STALE_LOCK_MS) {
      return true;
    }
    const raw = fs.readFileSync(lockPath, "utf8").trim();
    if (raw) {
      const parsed = JSON.parse(raw) as { pid?: unknown; createdAt?: unknown };
      if (typeof parsed.createdAt === "number" && Date.now() - parsed.createdAt > STALE_LOCK_MS) {
        return true;
      }
      if (typeof parsed.pid === "number" && !isProcessAlive(parsed.pid)) {
        return true;
      }
    }
  } catch {
    // If lock disappeared or is unreadable mid-check, treat as removable/stale
    return true;
  }
  return false;
}

function acquireExclusiveLock(lockPath: string): void {
  ensurePrivateDir(path.dirname(lockPath));
  const start = Date.now();
  const waitBuffer = new Int32Array(new SharedArrayBuffer(4));

  while (Date.now() - start <= LOCK_TIMEOUT_MS) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        const metadata = JSON.stringify({ pid: process.pid, createdAt: Date.now() });
        fs.writeFileSync(fd, metadata, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      return;
    } catch (err: unknown) {
      const code =
        err !== null && typeof err === "object" && "code" in err ? String(err.code) : "";
      if (code !== "EEXIST") {
        throw err;
      }

      if (isLockStale(lockPath)) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // Another process may have cleaned it up
        }
        continue;
      }

      Atomics.wait(waitBuffer, 0, 0, 15);
    }
  }

  throw new LaunchFlowError(
    `Timed out acquiring exclusive state lock at "${lockPath}".`,
    "STATE_LOCK_TIMEOUT",
    "Ensure no other LaunchFlow process is hung and retry."
  );
}

/**
 * Atomically checks and records a consumed single-use approval token ID across processes
 * using an exclusive `wx` lockfile with automatic stale-lock recovery.
 */
export function recordConsumedApprovalToken(
  projectRoot: string,
  tokenId: string,
  options: StateStoreOptions = {}
): void {
  const stateDir = resolveWorkspaceStateDir(projectRoot, options);
  const lockPath = path.join(stateDir, "consumed-approvals.lock");
  const ledgerPath = path.join(stateDir, "consumed-approvals.json");

  acquireExclusiveLock(lockPath);
  try {
    const existingSet = loadConsumedApprovalTokens(projectRoot, options);
    if (existingSet.has(tokenId)) {
      throw new LaunchFlowError(
        `Approval token "${tokenId}" has already been consumed. Approval tokens are strictly single-use.`,
        "APPROVAL_ALREADY_CONSUMED",
        "Generate a fresh preview and approve the operation again."
      );
    }
    const updated = [...existingSet, tokenId];
    atomicWriteStateFile(ledgerPath, `${JSON.stringify({ tokenIds: updated }, null, 2)}\n`);
  } finally {
    try {
      if (fs.existsSync(lockPath)) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // Best-effort lock cleanup
    }
  }
}

