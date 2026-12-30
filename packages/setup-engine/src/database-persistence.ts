import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  LaunchFlowError,
  type DatabaseConnectivityResult,
  type DatabaseConnectivityState,
  type DatabaseLockInspectionResult,
  type DatabaseLockInspectionStatus,
  type DatabaseLockPayload,
  type PersistedDatabaseVerificationDocument,
  type PersistedDatabaseVerificationEntry
} from "@launchflow/core";

export const DATABASE_VERIFICATION_FILENAME = "database-verification.json";
export const DATABASE_VERIFICATION_LOCK_FILENAME = "database-verification.lock";
export const SUPPORTED_VERIFICATION_PERSISTENCE_SCHEMA_VERSION = 1;

const VALID_CONNECTIVITY_STATES = new Set<DatabaseConnectivityState>([
  "UNCHECKED",
  "HOST_UNREACHABLE",
  "TLS_HANDSHAKE_FAILED",
  "AUTH_FAILED",
  "DATABASE_NOT_FOUND",
  "READ_ONLY_PROBE_FAILED",
  "CONNECTIVITY_VERIFIED",
  "VERIFICATION_CANCELLED",
  "VERIFICATION_UNCERTAIN",
  "DRIVER_UNAVAILABLE",
  "UNKNOWN"
]);

const SENSITIVE_KEYWORDS = [
  "password",
  "passwd",
  "secret",
  "token",
  "credential",
  "cred",
  "bearer",
  "apikey",
  "key",
  "admin",
  "user"
];

const RFC1123_HOSTNAME_REGEX =
  /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
const IPV4_REGEX =
  /^(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/;
const ENGINE_VERSION_REGEX = /^[0-9]+(\.[0-9]+)*(-[a-zA-Z0-9.]+)?$/;
const ERROR_CODE_REGEX = /^[a-zA-Z0-9_-]{1,32}$/;

const APPROVED_SAFE_MESSAGES: Record<DatabaseConnectivityState, string> = {
  AUTH_FAILED: "Database authentication failed. Verify database user credentials.",
  HOST_UNREACHABLE: "Database host is unreachable. Verify network connectivity, host address, and firewall rules.",
  TLS_HANDSHAKE_FAILED: "Database TLS handshake failed. Verify TLS configuration and certificates.",
  DRIVER_UNAVAILABLE: "MongoDB transport driver is unavailable. Ensure required driver dependencies are present.",
  VERIFICATION_UNCERTAIN: "Database verification timed out. Connectivity status is uncertain.",
  VERIFICATION_CANCELLED: "Database connectivity verification was cancelled.",
  READ_ONLY_PROBE_FAILED: "Database ping probe returned non-success response.",
  DATABASE_NOT_FOUND: "Specified database was not found on server.",
  UNCHECKED: "Database verification was not executed.",
  CONNECTIVITY_VERIFIED: "",
  UNKNOWN: "Database verification encountered an unclassified error."
};

/**
 * Custom replace adapter interface for testing platform-specific atomic replacement.
 */
export interface CustomWindowsReplaceAdapter {
  replaceFile(targetPath: string, replacementPath: string, backupPath?: string): boolean;
}

let customWindowsReplaceAdapter: CustomWindowsReplaceAdapter | null = null;

export function setCustomWindowsReplaceAdapterForTesting(adapter: CustomWindowsReplaceAdapter | null): void {
  customWindowsReplaceAdapter = adapter;
}

export type DirectorySyncStatus = "synced" | "unsupported" | "skipped_windows";

export interface DirectorySyncReport {
  readonly status: DirectorySyncStatus;
  readonly reason?: string | undefined;
}

/**
 * Synchronizes the parent directory to disk after rename operations on platforms that support it.
 *
 * Durability & Platform Classification:
 * - POSIX (Linux, macOS, BSD): Opens directory descriptor O_RDONLY and calls fsyncSync(dirFd).
 *   Ensures directory entry metadata durability across crashes.
 *   Recognized unsupported filesystem codes (EINVAL, ENOTSUP, EOPNOTSUPP, EBADF, EISDIR, EPERM)
 *   gracefully degrade to status: "unsupported" with documented rationale.
 *   Critical I/O errors (EIO, ENOSPC, EROFS) throw DIRECTORY_SYNC_FAILED to prevent silent data loss.
 * - Windows (Win32): Standard Win32 Node.js cannot open directory file descriptors with openSync
 *   (throws EPERM/EISDIR). Windows directory durability relies on the filesystem driver's cache flush policy.
 *   Note: NTFS journaling alone guarantees file system structure integrity, but does NOT guarantee
 *   immediate physical write-through of directory index buffers to non-volatile storage without
 *   dedicated volume flush calls.
 */
export function syncDirectoryIfSupported(dirPath: string): DirectorySyncReport {
  if (process.platform === "win32") {
    return {
      status: "skipped_windows",
      reason:
        "Windows Win32 does not support directory-level descriptor fsync; directory flush relies on OS filesystem caching policy."
    };
  }

  let dirFd: number | undefined;
  try {
    try {
      dirFd = fs.openSync(dirPath, "r");
    } catch (openErr: any) {
      if (
        openErr.code === "EISDIR" ||
        openErr.code === "ENOTSUP" ||
        openErr.code === "EOPNOTSUPP"
      ) {
        return {
          status: "unsupported",
          reason: `Opening directory for sync is not supported on this filesystem (${openErr.code}).`
        };
      }
      // Permission errors (EACCES, EPERM), missing directory (ENOENT), or storage failures:
      throw new LaunchFlowError(
        `Directory synchronization open failed for "${dirPath}": ${openErr.message} (${openErr.code})`,
        "DIRECTORY_SYNC_FAILED"
      );
    }

    try {
      fs.fsyncSync(dirFd);
      return { status: "synced" };
    } catch (syncErr: any) {
      if (
        syncErr.code === "EINVAL" ||
        syncErr.code === "ENOTSUP" ||
        syncErr.code === "EOPNOTSUPP" ||
        syncErr.code === "EBADF"
      ) {
        return {
          status: "unsupported",
          reason: `Directory fsync is not supported on this filesystem (${syncErr.code}).`
        };
      }
      // Permission errors (EACCES, EPERM), actual storage failure, or hardware I/O error (EIO, EROFS, ENOSPC):
      throw new LaunchFlowError(
        `Critical I/O error during directory synchronization for "${dirPath}": ${syncErr.message} (${syncErr.code})`,
        "DIRECTORY_SYNC_FAILED"
      );
    }
  } finally {
    if (dirFd !== undefined) {
      try {
        fs.closeSync(dirFd);
      } catch {
        // ignore close error
      }
    }
  }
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
 * Resolves the state directory for database verification records.
 * Supports both (projectRoot, options) and (options) parameter shapes.
 */
export function resolveDatabaseStateDir(
  projectRootOrOptions?:
    | string
    | {
        stateDir?: string | undefined;
        cwd?: string | undefined;
        useProjectLocalState?: boolean | undefined;
      },
  maybeOptions?: {
    stateDir?: string | undefined;
    useProjectLocalState?: boolean | undefined;
  }
): string {
  let projectRoot: string;
  let stateDir: string | undefined;
  let useProjectLocalState: boolean | undefined;

  if (typeof projectRootOrOptions === "string") {
    projectRoot = projectRootOrOptions;
    stateDir = maybeOptions?.stateDir;
    useProjectLocalState = maybeOptions?.useProjectLocalState;
  } else {
    projectRoot = projectRootOrOptions?.cwd ?? process.cwd();
    stateDir = projectRootOrOptions?.stateDir;
    useProjectLocalState = projectRootOrOptions?.useProjectLocalState;
  }

  if (stateDir) {
    return path.resolve(stateDir);
  }

  const canonicalRoot = path.resolve(projectRoot);
  if (useProjectLocalState) {
    return path.join(canonicalRoot, ".launchflow");
  }

  const baseDir = getDefaultUserStateBaseDir();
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

/**
 * Strictly sanitizes and projects a DatabaseConnectivityResult to allowlisted public fields.
 * Discards any secrets, tokens, URIs, usernames, or arbitrary runtime properties.
 */
export function projectSafeVerificationForPersistence(
  raw: unknown
): DatabaseConnectivityResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      state: "UNKNOWN",
      verifiedAt: new Date().toISOString(),
      host: "unknown",
      port: 27017,
      tlsEstablished: false,
      safeErrorMessage: APPROVED_SAFE_MESSAGES.UNKNOWN
    };
  }

  const obj = raw as Record<string, unknown>;

  // 1. Strict state validation
  const stateCandidate = typeof obj.state === "string" ? obj.state.trim() : "";
  const validatedState: DatabaseConnectivityState = VALID_CONNECTIVITY_STATES.has(
    stateCandidate as DatabaseConnectivityState
  )
    ? (stateCandidate as DatabaseConnectivityState)
    : "UNKNOWN";

  // 2. Strict static error message resolution
  let safeMsg: string | undefined;
  if (validatedState !== "CONNECTIVITY_VERIFIED") {
    safeMsg = APPROVED_SAFE_MESSAGES[validatedState] ?? APPROVED_SAFE_MESSAGES.UNKNOWN;
  }

  // 3. Strict host validation
  let safeHost = "unknown";
  if (typeof obj.host === "string") {
    const trimmed = obj.host.trim();
    if (
      trimmed.length > 0 &&
      trimmed.length <= 255 &&
      !/[\s@:\/\\<>"'`]/.test(trimmed) &&
      (RFC1123_HOSTNAME_REGEX.test(trimmed) || IPV4_REGEX.test(trimmed))
    ) {
      safeHost = trimmed;
    }
  }

  // 4. Strict port validation
  const safePort =
    typeof obj.port === "number" &&
    Number.isInteger(obj.port) &&
    obj.port >= 1 &&
    obj.port <= 65535
      ? obj.port
      : 27017;

  // 5. Strict verifiedAt validation
  let safeVerifiedAt: string;
  if (
    typeof obj.verifiedAt === "string" &&
    obj.verifiedAt.trim().length > 0 &&
    !isNaN(Date.parse(obj.verifiedAt))
  ) {
    try {
      safeVerifiedAt = new Date(obj.verifiedAt).toISOString();
    } catch {
      safeVerifiedAt = new Date().toISOString();
    }
  } else {
    safeVerifiedAt = new Date().toISOString();
  }

  // 6. Strict tlsEstablished validation
  const safeTls = Boolean(obj.tlsEstablished);

  const projected: Record<string, unknown> = {
    state: validatedState,
    verifiedAt: safeVerifiedAt,
    host: safeHost,
    port: safePort,
    tlsEstablished: safeTls
  };

  // 7. Strict roundTripLatencyMs validation
  if (
    typeof obj.roundTripLatencyMs === "number" &&
    Number.isFinite(obj.roundTripLatencyMs) &&
    obj.roundTripLatencyMs >= 0
  ) {
    projected.roundTripLatencyMs = obj.roundTripLatencyMs;
  }

  // 8. Strict engineVersion validation
  if (typeof obj.engineVersion === "string") {
    const trimmedVersion = obj.engineVersion.trim();
    if (ENGINE_VERSION_REGEX.test(trimmedVersion)) {
      projected.engineVersion = trimmedVersion;
    }
  }

  // 9. Strict errorCode validation without sensitive keywords
  if (typeof obj.errorCode === "string") {
    const trimmedCode = obj.errorCode.trim();
    const lowerCode = trimmedCode.toLowerCase();
    const hasSensitive = SENSITIVE_KEYWORDS.some((kw) => lowerCode.includes(kw));
    if (ERROR_CODE_REGEX.test(trimmedCode) && !hasSensitive) {
      projected.errorCode = trimmedCode;
    }
  }

  // 10. Safe error message
  if (safeMsg !== undefined) {
    projected.safeErrorMessage = safeMsg;
  }

  return projected as unknown as DatabaseConnectivityResult;
}

/**
 * Validates the schema of a persisted database verification document.
 * Fails closed on invalid schema versions or malformed root structures.
 */
export function validatePersistedVerificationDocument(
  data: unknown
): PersistedDatabaseVerificationDocument {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new LaunchFlowError(
      "Persisted database verification data must be a valid JSON object.",
      "PERSISTENCE_CORRUPTION_DETECTED"
    );
  }

  const root = data as Record<string, unknown>;

  if (typeof root.schemaVersion !== "number" || !Number.isInteger(root.schemaVersion)) {
    throw new LaunchFlowError(
      "Persisted database verification data is missing 'schemaVersion'.",
      "PERSISTENCE_CORRUPTION_DETECTED"
    );
  }

  if (root.schemaVersion > SUPPORTED_VERIFICATION_PERSISTENCE_SCHEMA_VERSION || root.schemaVersion < 1) {
    throw new LaunchFlowError(
      `Unsupported database verification schema version ${root.schemaVersion}. Supported version is ${SUPPORTED_VERIFICATION_PERSISTENCE_SCHEMA_VERSION}.`,
      "PERSISTENCE_SCHEMA_UNSUPPORTED"
    );
  }

  if (typeof root.generation !== "number" || !Number.isInteger(root.generation) || root.generation < 1) {
    throw new LaunchFlowError(
      "Persisted database verification data has invalid 'generation' (must be a positive integer).",
      "PERSISTENCE_CORRUPTION_DETECTED"
    );
  }

  if (typeof root.updatedAt !== "string" || isNaN(Date.parse(root.updatedAt))) {
    throw new LaunchFlowError(
      "Persisted database verification data has invalid 'updatedAt' timestamp.",
      "PERSISTENCE_CORRUPTION_DETECTED"
    );
  }

  if (!root.records || typeof root.records !== "object" || Array.isArray(root.records)) {
    throw new LaunchFlowError(
      "Persisted database verification data is missing valid 'records' map.",
      "PERSISTENCE_CORRUPTION_DETECTED"
    );
  }

  const rawRecords = root.records as Record<string, unknown>;
  const validatedRecords: Record<string, PersistedDatabaseVerificationEntry> = {};

  for (const [key, entryRaw] of Object.entries(rawRecords)) {
    if (!entryRaw || typeof entryRaw !== "object" || Array.isArray(entryRaw)) {
      continue;
    }
    const entryObj = entryRaw as Record<string, unknown>;
    const serviceId = typeof entryObj.serviceId === "string" && entryObj.serviceId.trim().length > 0
      ? entryObj.serviceId.trim()
      : "database";
    const targetEnvironment = typeof entryObj.targetEnvironment === "string" && entryObj.targetEnvironment.trim().length > 0
      ? entryObj.targetEnvironment.trim()
      : "development";

    validatedRecords[key] = {
      serviceId,
      targetEnvironment,
      verification: projectSafeVerificationForPersistence(entryObj.verification)
    };
  }

  return {
    schemaVersion: root.schemaVersion,
    generation: root.generation,
    updatedAt: new Date(root.updatedAt).toISOString(),
    records: validatedRecords
  };
}

/**
 * Loads persisted database verification records using crash-safe generation-based recovery.
 * Inspects primary, .bak, .prev, and temporary swap candidates.
 * Quarantines corrupt primary files and restores highest valid generation.
 */
export function loadPersistedDatabaseVerification(
  stateDir: string
): { document: PersistedDatabaseVerificationDocument | null; recoveredFrom: string } {
  const primaryPath = path.join(stateDir, DATABASE_VERIFICATION_FILENAME);
  const bakPath = path.join(stateDir, `${DATABASE_VERIFICATION_FILENAME}.bak`);
  const prevPath = path.join(stateDir, `${DATABASE_VERIFICATION_FILENAME}.prev`);

  interface Candidate {
    readonly source: string;
    readonly filePath: string;
    readonly document: PersistedDatabaseVerificationDocument;
  }

  const candidates: Candidate[] = [];
  let filesFound = false;

  // Gather swap files if any exist from interrupted operations
  let swapFiles: string[] = [];
  try {
    if (fs.existsSync(stateDir)) {
      swapFiles = fs
        .readdirSync(stateDir)
        .filter((f) => f.startsWith(`${DATABASE_VERIFICATION_FILENAME}.swap.`))
        .map((f) => path.join(stateDir, f));
    }
  } catch {
    // ignore
  }

  const targetsToCheck: Array<{ source: string; filePath: string; isPrimary: boolean }> = [
    { source: "PRIMARY", filePath: primaryPath, isPrimary: true },
    { source: "BACKUP", filePath: bakPath, isPrimary: false },
    { source: "PREV", filePath: prevPath, isPrimary: false },
    ...swapFiles.map((f) => ({ source: "SWAP", filePath: f, isPrimary: false }))
  ];

  for (const target of targetsToCheck) {
    if (!fs.existsSync(target.filePath)) {
      continue;
    }
    filesFound = true;

    try {
      const content = fs.readFileSync(target.filePath, "utf8");
      if (!content || content.trim().length === 0) {
        throw new Error("File is empty");
      }
      const parsed = JSON.parse(content);
      const validated = validatePersistedVerificationDocument(parsed);
      candidates.push({
        source: target.source,
        filePath: target.filePath,
        document: validated
      });
    } catch {
      // Corrupt candidate
      if (target.isPrimary) {
        // Quarantine corrupt primary file to prevent unrecoverable overwrite
        try {
          const quarantinePath = path.join(
            stateDir,
            `${DATABASE_VERIFICATION_FILENAME}.corrupt.${Date.now()}`
          );
          fs.renameSync(target.filePath, quarantinePath);
        } catch {
          // ignore quarantine failure
        }
      }
    }
  }

  if (candidates.length === 0) {
    if (filesFound) {
      throw new LaunchFlowError(
        "All database verification persistence files are corrupt or unreadable.",
        "PERSISTENCE_CORRUPTION_DETECTED"
      );
    }
    return { document: null, recoveredFrom: "NONE" };
  }

  // Sort candidates strictly by generation descending (highest generation wins, NOT newest mtime)
  candidates.sort((a, b) => {
    if (b.document.generation !== a.document.generation) {
      return b.document.generation - a.document.generation;
    }
    // Tie-breaker: prefer PRIMARY, then BACKUP, then PREV
    const priority: Record<string, number> = { PRIMARY: 3, BACKUP: 2, PREV: 1, SWAP: 0 };
    return (priority[b.source] ?? 0) - (priority[a.source] ?? 0);
  });

  const best = candidates[0]!;

  // If best candidate is not primary, restore it to primary
  if (best.source !== "PRIMARY") {
    try {
      const serialized = JSON.stringify(best.document, null, 2);
      fs.writeFileSync(primaryPath, serialized, "utf8");
    } catch {
      // non-fatal
    }
  }

  return {
    document: best.document,
    recoveredFrom: best.source
  };
}

/**
 * Saves a database verification document atomically using platform-appropriate replacement.
 * Uses scratch files, fsync, and generation tracking.
 */
export function savePersistedDatabaseVerification(
  stateDir: string,
  document: PersistedDatabaseVerificationDocument
): void {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  // Clean dead orphan scratch files in state directory.
  // Never delete another active writer's scratch file: inspect the embedded PID.
  try {
    const scratchFiles = fs
      .readdirSync(stateDir)
      .filter((f) => f.startsWith(`${DATABASE_VERIFICATION_FILENAME}.scratch.`));
    for (const sf of scratchFiles) {
      try {
        const parts = sf.split(".");
        // Format: database-verification.json.scratch.<pid>.<timestamp>.<uuid>
        if (parts.length >= 4 && parts[2] === "scratch") {
          const scratchPid = parseInt(parts[3] ?? "", 10);
          if (!isNaN(scratchPid) && scratchPid > 0 && scratchPid !== process.pid) {
            try {
              process.kill(scratchPid, 0);
              // Process is alive! Do NOT remove active writer's scratch file.
              continue;
            } catch (err: any) {
              if (err.code !== "ESRCH") {
                // Uncertain process status (e.g. permission error): do NOT remove
                continue;
              }
              // Confirmed dead PID (ESRCH): safe to clean up orphan scratch file
            }
          }
        }
        fs.unlinkSync(path.join(stateDir, sf));
      } catch {
        // ignore individual unlink failure
      }
    }
  } catch {
    // ignore directory read failure
  }

  const primaryPath = path.join(stateDir, DATABASE_VERIFICATION_FILENAME);
  const bakPath = path.join(stateDir, `${DATABASE_VERIFICATION_FILENAME}.bak`);
  const prevPath = path.join(stateDir, `${DATABASE_VERIFICATION_FILENAME}.prev`);

  // Guard against generation regression: a valid higher generation is never replaced by a lower generation
  if (fs.existsSync(primaryPath)) {
    try {
      const existingContent = fs.readFileSync(primaryPath, "utf8");
      if (existingContent && existingContent.trim().length > 0) {
        const existingParsed = JSON.parse(existingContent);
        if (
          existingParsed &&
          typeof existingParsed === "object" &&
          typeof existingParsed.generation === "number" &&
          existingParsed.generation > document.generation
        ) {
          throw new LaunchFlowError(
            `Cannot overwrite newer database verification generation (${existingParsed.generation}) with older generation (${document.generation}).`,
            "GENERATION_REGRESSION_REJECTED"
          );
        }
      }
    } catch (err) {
      if (err instanceof LaunchFlowError) {
        throw err;
      }
      // If existing primary is corrupt/unreadable, replacement is permitted
    }
  }

  const scratchPath = path.join(
    stateDir,
    `${DATABASE_VERIFICATION_FILENAME}.scratch.${process.pid}.${Date.now()}.${crypto.randomUUID()}`
  );

  const content = JSON.stringify(document, null, 2);

  // 1. Write scratch file with synchronous flush
  const fd = fs.openSync(scratchPath, "w", 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  // 2. Atomic Replacement
  if (!fs.existsSync(primaryPath)) {
    // First generation: rename scratch to primary
    fs.renameSync(scratchPath, primaryPath);
    syncDirectoryIfSupported(stateDir);
    try {
      fs.copyFileSync(primaryPath, bakPath);
    } catch {
      // ignore
    }
    return;
  }

  // Primary exists
  if (process.platform !== "win32") {
    // POSIX: atomic rename-over-target (no unlink-before-rename)
    try {
      fs.copyFileSync(primaryPath, prevPath);
    } catch {
      // ignore
    }
    fs.renameSync(scratchPath, primaryPath);
    syncDirectoryIfSupported(stateDir);
    try {
      fs.copyFileSync(primaryPath, bakPath);
    } catch {
      // ignore
    }
    return;
  }

  // Windows platform handling
  if (customWindowsReplaceAdapter) {
    customWindowsReplaceAdapter.replaceFile(primaryPath, scratchPath, bakPath);
    return;
  }

  // Windows pure-Node backup/swap/rollback handling
  try {
    fs.copyFileSync(primaryPath, bakPath);
  } catch {
    // ignore
  }

  const swapPath = path.join(
    stateDir,
    `${DATABASE_VERIFICATION_FILENAME}.swap.${Date.now()}.${crypto.randomUUID()}`
  );

  try {
    fs.renameSync(primaryPath, swapPath);
    fs.renameSync(scratchPath, primaryPath);
    syncDirectoryIfSupported(stateDir);
    try {
      fs.copyFileSync(primaryPath, bakPath);
    } catch {
      // ignore
    }
    try {
      fs.renameSync(swapPath, prevPath);
    } catch {
      try {
        fs.unlinkSync(swapPath);
      } catch {
        // ignore
      }
    }
  } catch (err) {
    // Rollback swap to primary if swap occurred
    if (fs.existsSync(swapPath) && !fs.existsSync(primaryPath)) {
      try {
        fs.renameSync(swapPath, primaryPath);
      } catch {
        // ignore
      }
    }
    try {
      if (fs.existsSync(scratchPath)) {
        fs.unlinkSync(scratchPath);
      }
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Handle returned on successful lock acquisition.
 */
export interface DatabaseLockHandle {
  readonly lockPath: string;
  readonly ownerToken: string;
  readonly pid: number;
  readonly fd: number;
  release(): void;
}

/**
 * Inspects the database verification lock state without modifying or deleting anything.
 * Strictly read-only and diagnostic.
 */
export function inspectDatabaseVerificationLock(
  lockPath: string
): DatabaseLockInspectionResult {
  if (!fs.existsSync(lockPath)) {
    return {
      status: "NO_LOCK_EXISTS",
      lockPath,
      exists: false
    };
  }

  let content: string;
  try {
    content = fs.readFileSync(lockPath, "utf8");
  } catch (err: any) {
    return {
      status: "MALFORMED_LOCK_CONTENT",
      lockPath,
      exists: true,
      details: `Cannot read lock file: ${err.message}`
    };
  }

  if (!content || content.trim().length === 0) {
    return {
      status: "MALFORMED_LOCK_CONTENT",
      lockPath,
      exists: true,
      details: "Lock file is empty"
    };
  }

  let parsed: any;
  try {
    parsed = JSON.parse(content);
  } catch {
    return {
      status: "MALFORMED_LOCK_CONTENT",
      lockPath,
      exists: true,
      details: "Lock file content is not valid JSON"
    };
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof parsed.pid !== "number" ||
    !Number.isInteger(parsed.pid) ||
    parsed.pid <= 0 ||
    typeof parsed.ownerToken !== "string" ||
    parsed.ownerToken.trim().length === 0
  ) {
    return {
      status: "MALFORMED_LOCK_CONTENT",
      lockPath,
      exists: true,
      details: "Lock file payload is missing required schema fields (pid, ownerToken)"
    };
  }

  const pid = parsed.pid;
  const hostname = typeof parsed.hostname === "string" ? parsed.hostname : "unknown-host";
  const ownerToken = parsed.ownerToken;
  const acquiredAt = typeof parsed.acquiredAt === "string" ? parsed.acquiredAt : undefined;

  // Liveness check
  if (parsed.hostname && parsed.hostname !== os.hostname()) {
    return {
      status: "UNCERTAIN_PROCESS_IDENTITY",
      lockPath,
      exists: true,
      pid,
      hostname,
      ownerToken,
      acquiredAt,
      details: `Lock was acquired on a different host '${parsed.hostname}'. Cannot verify PID liveness across hosts.`
    };
  }

  try {
    process.kill(pid, 0);
    // Process is alive!
    return {
      status: "LIVE_PROCESS_LOCK",
      lockPath,
      exists: true,
      pid,
      hostname,
      ownerToken,
      acquiredAt
    };
  } catch (err: any) {
    if (err.code === "ESRCH") {
      // Dead PID: process does not exist
      return {
        status: "ABANDONED_LOCK_DETECTED",
        lockPath,
        exists: true,
        pid,
        hostname,
        ownerToken,
        acquiredAt,
        details: `Process with PID ${pid} is no longer running.`
      };
    }
    if (err.code === "EPERM") {
      // Process exists under another user
      return {
        status: "LIVE_PROCESS_LOCK",
        lockPath,
        exists: true,
        pid,
        hostname,
        ownerToken,
        acquiredAt,
        details: `Process with PID ${pid} exists under different user credentials.`
      };
    }
    return {
      status: "UNCERTAIN_PROCESS_IDENTITY",
      lockPath,
      exists: true,
      pid,
      hostname,
      ownerToken,
      acquiredAt,
      details: `Process liveness check returned: ${err.message}`
    };
  }
}

let preUnlinkHookForTesting: (() => void) | null = null;

export function setPreUnlinkHookForTesting(hook: (() => void) | null): void {
  preUnlinkHookForTesting = hook;
}

/**
 * Releases a database verification lock with pre-unlink ownership validation.
 *
 * Threat Model Distinction:
 * - Threat Model A (Cooperative LaunchFlow Processes):
 *   Sound mutual exclusion is guaranteed by exclusive creation (fs.openSync with "wx", 0o600)
 *   and strict fail-closed no-takeover policy. No cooperative LaunchFlow instance ever
 *   replaces or unlinks an active lock belonging to another process.
 *
 * - Threat Model B (Out-of-Band Adversarial Replacement):
 *   If an uncooperative external actor or root adversary unlinks or replaces `lockPath`
 *   out-of-band during the release sequence:
 *   Pre-unlink checks (inode matching on POSIX, token/PID matching on all platforms)
 *   detect replacements occurring prior to the check and fail closed.
 *   HOWEVER, because Node.js standard filesystem APIs rely on path-based unlink (unlink(2)
 *   and DeleteFileW), pure user-space JavaScript CANNOT eliminate the microsecond window
 *   between the final check and the unlink syscall.
 *   If replacement occurs immediately before the unlink syscall, the replacement file
 *   will be unlinked. Post-unlink link-count inspections detect this discrepancy after the fact
 *   but CANNOT prevent the deletion.
 *   Eliminating this window entirely would require OS kernel advisory locking primitives
 *   (flock(2) on POSIX, LockFileEx on Win32 via a compiled native C++ addon), which would
 *   introduce platform-dependent binary dependencies. LaunchFlow deliberately rejects
 *   native addons, enforces fail-closed checks, and documents this boundary explicitly.
 */
export function safeReleaseDatabaseLock(
  lockPath: string,
  expectedOwnerToken: string,
  expectedPid: number,
  fd?: number
): boolean {
  if (!fs.existsSync(lockPath)) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    return false;
  }

  // 1. Initial Identity Verification: read and verify content before releasing
  try {
    const content = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(content) as DatabaseLockPayload;
    if (parsed.ownerToken !== expectedOwnerToken || parsed.pid !== expectedPid) {
      // Ownership cannot be proven (mismatched token or PID)
      // Fail closed: leave untouched
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      return false;
    }
  } catch {
    // Parse error or permission error: leave untouched
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    return false;
  }

  // 2. POSIX Release (maintains fd open to compare inodes and detect out-of-band replacement)
  if (process.platform !== "win32" && fd !== undefined) {
    try {
      const fstatBefore = fs.fstatSync(fd);
      const statBefore = fs.statSync(lockPath);
      if (fstatBefore.ino !== statBefore.ino || fstatBefore.dev !== statBefore.dev) {
        // Inode mismatch: lockPath points to a different filesystem object!
        fs.closeSync(fd);
        return false;
      }

      // Pre-unlink hook for deterministic testing of race condition
      if (preUnlinkHookForTesting) {
        try {
          preUnlinkHookForTesting();
        } catch {
          // ignore
        }
      }

      // Path-based unlink syscall
      fs.unlinkSync(lockPath);

      // Post-unlink link-count check:
      // Note: This detects whether the unlinked entry belonged to this descriptor.
      // It does NOT prevent deletion if an adversary replaced lockPath immediately before unlinkSync.
      const fstatAfter = fs.fstatSync(fd);
      fs.closeSync(fd);

      if (fstatAfter.nlink !== 0) {
        // The unlinked entry was not this file descriptor's entry!
        return false;
      }
      return true;
    } catch {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      return false;
    }
  }

  // 3. Windows Release (Win32 requires closing open handle before unlink)
  if (fd !== undefined) {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
  }

  // Final pre-unlink identity re-check (narrows the window before DeleteFileW)
  try {
    const finalContent = fs.readFileSync(lockPath, "utf8");
    const finalParsed = JSON.parse(finalContent) as DatabaseLockPayload;
    if (finalParsed.ownerToken !== expectedOwnerToken || finalParsed.pid !== expectedPid) {
      // Mismatch detected before unlink: fail closed, leave untouched
      return false;
    }
  } catch {
    return false;
  }

  // Pre-unlink hook for deterministic testing of race condition
  if (preUnlinkHookForTesting) {
    try {
      preUnlinkHookForTesting();
    } catch {
      // ignore
    }
  }

  // Path-based unlink syscall (DeleteFileW on Windows)
  try {
    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Acquires exclusive creation lock on `database-verification.lock`.
 * Never automatically recovers or takes over abandoned locks.
 * Waits up to timeoutMs (default 5s) for live processes.
 */
export async function acquireDatabaseVerificationLock(
  lockPath: string,
  options: {
    timeoutMs?: number | undefined;
    pollIntervalMs?: number | undefined;
    clock?: (() => number) | undefined;
  } = {}
): Promise<DatabaseLockHandle> {
  const timeoutMs = options.timeoutMs ?? 5000;
  const pollIntervalMs = options.pollIntervalMs ?? 100;
  const now = options.clock ?? (() => Date.now());
  const startTime = now();

  // Ensure parent directory exists
  const dir = path.dirname(lockPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      const ownerToken = crypto.randomUUID();
      const payload: DatabaseLockPayload = {
        pid: process.pid,
        ownerToken,
        acquiredAt: new Date().toISOString(),
        hostname: os.hostname()
      };
      fs.writeFileSync(fd, JSON.stringify(payload, null, 2), "utf8");
      fs.fsyncSync(fd);

      let released = false;
      const handle: DatabaseLockHandle = {
        lockPath,
        ownerToken,
        pid: process.pid,
        fd,
        release: () => {
          if (released) return;
          released = true;
          safeReleaseDatabaseLock(lockPath, ownerToken, process.pid, fd);
        }
      };
      return handle;
    } catch (err: any) {
      if (err.code !== "EEXIST") {
        throw err;
      }

      // Lock file already exists. Inspect state.
      const inspect = inspectDatabaseVerificationLock(lockPath);

      if (inspect.status === "MALFORMED_LOCK_CONTENT") {
        throw new LaunchFlowError(
          "Database verification lock file contains malformed or unreadable data. Fail closed.",
          "DATABASE_LOCK_MALFORMED"
        );
      }

      if (inspect.status === "ABANDONED_LOCK_DETECTED") {
        throw new LaunchFlowError(
          `Database verification lock was abandoned by dead PID ${inspect.pid} on ${inspect.hostname}. LaunchFlow never automatically takes over abandoned locks.`,
          "ABANDONED_LOCK_DETECTED",
          "Ensure no LaunchFlow processes are running for this workspace and manually inspect/remove the lock file."
        );
      }

      if (inspect.status === "UNCERTAIN_PROCESS_IDENTITY") {
        throw new LaunchFlowError(
          "Database verification lock process identity or ownership is uncertain. Fail closed.",
          "DATABASE_LOCK_UNCERTAIN"
        );
      }

      // If status === "LIVE_PROCESS_LOCK"
      const elapsed = now() - startTime;
      if (elapsed >= timeoutMs) {
        throw new LaunchFlowError(
          `Database verification lock is held by live PID ${inspect.pid} on ${inspect.hostname} (waited ${Math.round(elapsed / 1000)}s).`,
          "DATABASE_VERIFICATION_LOCKED",
          "Wait for active database operations to complete."
        );
      }

      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  }
}

/**
 * End-to-end atomic persistence helper for database verification.
 * Acquires exclusive lock, loads latest generation, merges entry, writes atomically, and releases lock.
 */
export async function persistDatabaseVerificationResult(
  projectRoot: string,
  serviceId: string,
  targetEnvironment: string,
  verification: DatabaseConnectivityResult,
  options?: {
    stateDir?: string | undefined;
    useProjectLocalState?: boolean | undefined;
    lockTimeoutMs?: number | undefined;
  }
): Promise<PersistedDatabaseVerificationDocument> {
  const stateDir = resolveDatabaseStateDir(projectRoot, options);
  const lockPath = path.join(stateDir, DATABASE_VERIFICATION_LOCK_FILENAME);

  const lockHandle = await acquireDatabaseVerificationLock(lockPath, {
    ...(options?.lockTimeoutMs !== undefined ? { timeoutMs: options.lockTimeoutMs } : {})
  });

  try {
    let existingDoc: PersistedDatabaseVerificationDocument | null = null;
    try {
      const loaded = loadPersistedDatabaseVerification(stateDir);
      existingDoc = loaded.document;
    } catch (err: any) {
      if (err instanceof LaunchFlowError && err.code === "PERSISTENCE_CORRUPTION_DETECTED") {
        // Quarantined/corrupt; start fresh generation 1
        existingDoc = null;
      } else {
        throw err;
      }
    }

    const nextGeneration = existingDoc ? existingDoc.generation + 1 : 1;
    const existingRecords = existingDoc ? { ...existingDoc.records } : {};

    const recordKey = `${targetEnvironment}:${serviceId}`;
    existingRecords[recordKey] = {
      serviceId,
      targetEnvironment,
      verification: projectSafeVerificationForPersistence(verification)
    };

    const newDoc: PersistedDatabaseVerificationDocument = {
      schemaVersion: SUPPORTED_VERIFICATION_PERSISTENCE_SCHEMA_VERSION,
      generation: nextGeneration,
      updatedAt: new Date().toISOString(),
      records: existingRecords
    };

    savePersistedDatabaseVerification(stateDir, newDoc);
    return newDoc;
  } finally {
    lockHandle.release();
  }
}
