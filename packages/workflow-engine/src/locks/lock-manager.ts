import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PipelineLockError,
  type LockAcquisitionResult,
  type LockLeaseMetadata,
  type PipelineId,
  type ProcessLivenessStatus
} from "@launchflow/core";
import { checkProcessLiveness, getProcessCreationIdentity } from "./liveness.js";
import { atomicReplaceExistingTarget } from "./windows-adapter.js";

export const DEFAULT_LOCK_TTL_MS = 30_000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;

export interface AcquireLockOptions {
  readonly canonicalProjectRoot: string;
  readonly pipelineId: PipelineId;
  readonly runId: string;
  readonly ttlMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly hostname?: string;
  readonly pid?: number;
  readonly onOwnershipLost?: (reason: string) => void;
}

export interface PipelineLockHandle {
  readonly lease: LockLeaseMetadata;
  readonly pipelineId: PipelineId;
  readonly lockDir: string;
  readonly abortController: AbortController;
  assertLockHeld(): void;
  release(): void;
}

export function resolveLocksBaseDir(canonicalProjectRoot: string): string {
  return path.join(canonicalProjectRoot, ".launchflow", "locks");
}

export function resolvePipelineLockDir(
  canonicalProjectRoot: string,
  pipelineId: PipelineId
): string {
  return path.join(resolveLocksBaseDir(canonicalProjectRoot), `pipeline-${pipelineId}.lock`);
}

function resolveLeasePath(lockDir: string): string {
  return path.join(lockDir, "lease.json");
}

function atomicWriteJson<T>(targetPath: string, data: T): void {
  const dir = path.dirname(targetPath);
  const tempPath = path.join(dir, `.tmp-${crypto.randomUUID()}.json`);
  const content = JSON.stringify(data, null, 2);
  try {
    const fd = fs.openSync(tempPath, "w", 0o600);
    try {
      fs.writeFileSync(fd, content, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    atomicReplaceExistingTarget(targetPath, tempPath);
  } catch (err: unknown) {
    if (fs.existsSync(tempPath)) {
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // Best-effort temp cleanup
      }
    }
    throw err;
  }
}

export function readLeaseMetadata(
  lockDir: string
): { lease: LockLeaseMetadata | null; errorReason: "MISSING" | "EMPTY" | "MALFORMED" | null } {
  const leasePath = resolveLeasePath(lockDir);
  if (!fs.existsSync(leasePath)) {
    return { lease: null, errorReason: "MISSING" };
  }

  let content: string;
  try {
    content = fs.readFileSync(leasePath, "utf8");
  } catch {
    return { lease: null, errorReason: "MISSING" };
  }

  if (!content || content.trim().length === 0) {
    return { lease: null, errorReason: "EMPTY" };
  }

  try {
    const parsed = JSON.parse(content) as LockLeaseMetadata;
    if (
      !parsed ||
      parsed.schemaVersion !== "1.0" ||
      !parsed.leaseId ||
      !parsed.pid ||
      !parsed.hostname ||
      !parsed.expiresAt
    ) {
      return { lease: null, errorReason: "MALFORMED" };
    }
    return { lease: parsed, errorReason: null };
  } catch {
    return { lease: null, errorReason: "MALFORMED" };
  }
}

/**
 * Attempts to acquire an atomic pipeline lock directory.
 */
export async function acquirePipelineLock(
  options: AcquireLockOptions
): Promise<PipelineLockHandle> {
  const {
    canonicalProjectRoot,
    pipelineId,
    runId,
    ttlMs = DEFAULT_LOCK_TTL_MS,
    heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
    hostname = os.hostname(),
    pid = process.pid,
    onOwnershipLost
  } = options;

  const locksBaseDir = resolveLocksBaseDir(canonicalProjectRoot);
  if (!fs.existsSync(locksBaseDir)) {
    fs.mkdirSync(locksBaseDir, { recursive: true });
  }

  const lockDir = resolvePipelineLockDir(canonicalProjectRoot, pipelineId);
  const leasePath = resolveLeasePath(lockDir);

  let acquiredDirectory = false;
  try {
    fs.mkdirSync(lockDir, { recursive: false });
    acquiredDirectory = true;
  } catch (err: unknown) {
    const error = err as NodeJS.ErrnoException;
    if (error.code !== "EEXIST") {
      throw error;
    }
  }

  if (!acquiredDirectory) {
    // Lock directory already exists — inspect lease and evaluate takeover or fail closed
    const { lease: existingLease, errorReason } = readLeaseMetadata(lockDir);

    if (errorReason !== null) {
      // Incomplete lock metadata crash window: FAIL CLOSED!
      throw new PipelineLockError(
        "INCOMPLETE_LOCK_METADATA",
        `Lock directory '${lockDir}' exists but lacks valid lease metadata (${errorReason}). A process may have crashed mid-initialization.`,
        {
          pipelineId,
          lockPath: lockDir,
          actionableHint: `Run 'launchflow unlock ${pipelineId} --force-incomplete' after confirming no LaunchFlow processes are active.`
        }
      );
    }

    if (!existingLease) {
      throw new PipelineLockError(
        "INCOMPLETE_LOCK_METADATA",
        `Lock directory '${lockDir}' exists without lease.json.`,
        { pipelineId, lockPath: lockDir }
      );
    }

    const liveness: ProcessLivenessStatus = checkProcessLiveness(
      existingLease.pid,
      existingLease.hostname,
      {
        currentHostname: hostname,
        expectedCreationTime: existingLease.processCreationTime
      }
    );
    const now = Date.now();
    const isExpired = now > Date.parse(existingLease.expiresAt);

    if (liveness === "alive") {
      throw new PipelineLockError(
        "PIPELINE_LOCKED",
        `Pipeline '${pipelineId}' is currently locked by active process PID ${existingLease.pid} on host '${existingLease.hostname}' (lease expires: ${existingLease.expiresAt}).`,
        {
          pipelineId,
          lockPath: lockDir,
          actionableHint: "Wait for the active pipeline run to finish or terminate the running process before retrying."
        }
      );
    }

    if (liveness === "unknown") {
      throw new PipelineLockError(
        "PIPELINE_LOCKED",
        `Pipeline '${pipelineId}' is locked by process PID ${existingLease.pid} on host '${existingLease.hostname}' whose liveness cannot be safely determined (cross-host or inaccessible).`,
        {
          pipelineId,
          lockPath: lockDir,
          actionableHint: `Verify on host '${existingLease.hostname}' that the process is not running, then use 'launchflow unlock ${pipelineId}'.`
        }
      );
    }

    // Process is confirmed DEAD (ESRCH)
    if (!isExpired) {
      throw new PipelineLockError(
        "PIPELINE_LOCKED",
        `Pipeline '${pipelineId}' lock owner PID ${existingLease.pid} is terminated, but lease has not expired yet (${existingLease.expiresAt}). Automatic stale takeover will be allowed after expiration.`,
        { pipelineId, lockPath: lockDir }
      );
    }

    // Both conditions met: local PID confirmed dead AND lease expired -> safe stale takeover
    // Verify directory is still present and perform atomic takeover
    try {
      // Re-read lease to ensure no concurrent process raced
      const reCheck = readLeaseMetadata(lockDir);
      if (reCheck.lease?.leaseId !== existingLease.leaseId) {
        throw new PipelineLockError(
          "STALE_LOCK_TAKEOVER_FAILED",
          `Concurrent race detected while attempting stale lock takeover for pipeline '${pipelineId}'.`,
          { pipelineId, lockPath: lockDir }
        );
      }
    } catch (err: unknown) {
      if (err instanceof PipelineLockError) {
        throw err;
      }
      throw new PipelineLockError(
        "STALE_LOCK_TAKEOVER_FAILED",
        `Failed to takeover stale lock for pipeline '${pipelineId}': ${String(err)}`,
        { pipelineId, lockPath: lockDir }
      );
    }
  }

  // Create new lease
  const nowIso = new Date().toISOString();
  const leaseId = crypto.randomUUID();
  const expiresAtIso = new Date(Date.now() + ttlMs).toISOString();

  const newLease: LockLeaseMetadata = {
    schemaVersion: "1.0",
    pipelineId,
    leaseId,
    runId,
    pid,
    processCreationTime: getProcessCreationIdentity(pid),
    hostname,
    createdAt: nowIso,
    expiresAt: expiresAtIso,
    heartbeatAt: nowIso,
    ttlMs
  };

  try {
    atomicWriteJson(leasePath, newLease);
  } catch (err) {
    // If writing lease fails on initial mkdir, attempt cleanup of empty directory
    if (acquiredDirectory) {
      try {
        fs.rmdirSync(lockDir);
      } catch {
        // ignore
      }
    }
    throw err;
  }

  const abortController = new AbortController();
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let isReleased = false;

  const handleHeartbeat = () => {
    if (isReleased) {
      return;
    }
    try {
      const current = readLeaseMetadata(lockDir);
      if (current.errorReason !== null || current.lease?.leaseId !== leaseId) {
        // Ownership lost!
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        const reason = `Lock ownership lost: lease on disk ${
          current.lease ? `belongs to leaseId '${current.lease.leaseId}'` : "is missing or invalid"
        }`;
        onOwnershipLost?.(reason);
        abortController.abort(new PipelineLockError("LEASE_LOST", reason, { pipelineId, lockPath: lockDir }));
        return;
      }

      // Extend lease
      const extendedNow = new Date().toISOString();
      const extendedExpires = new Date(Date.now() + ttlMs).toISOString();
      const updatedLease: LockLeaseMetadata = {
        ...current.lease,
        heartbeatAt: extendedNow,
        expiresAt: extendedExpires
      };
      atomicWriteJson(leasePath, updatedLease);
    } catch (err) {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      const reason = `Failed to update lock heartbeat: ${String(err)}`;
      onOwnershipLost?.(reason);
      abortController.abort(new PipelineLockError("LEASE_LOST", reason, { pipelineId, lockPath: lockDir }));
    }
  };

  heartbeatTimer = setInterval(handleHeartbeat, heartbeatIntervalMs);
  if (heartbeatTimer.unref) {
    heartbeatTimer.unref();
  }

  const handle: PipelineLockHandle = {
    lease: newLease,
    pipelineId,
    lockDir,
    abortController,
    assertLockHeld: () => {
      if (isReleased) {
        throw new PipelineLockError(
          "LEASE_LOST",
          `Lock for pipeline '${pipelineId}' was already released.`,
          { pipelineId, lockPath: lockDir }
        );
      }
      if (abortController.signal.aborted) {
        throw new PipelineLockError(
          "LEASE_LOST",
          `Lock for pipeline '${pipelineId}' was lost: ${String(abortController.signal.reason)}`,
          { pipelineId, lockPath: lockDir }
        );
      }
      const current = readLeaseMetadata(lockDir);
      if (current.errorReason !== null || current.lease?.leaseId !== leaseId) {
        throw new PipelineLockError(
          "LEASE_LOST",
          `Lock for pipeline '${pipelineId}' was stolen or modified on disk.`,
          { pipelineId, lockPath: lockDir }
        );
      }
    },
    release: () => {
      if (isReleased) {
        return;
      }
      isReleased = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }

      try {
        const current = readLeaseMetadata(lockDir);
        if (current.lease?.leaseId === leaseId) {
          // Clean up lease.json
          try {
            fs.unlinkSync(leasePath);
          } catch {
            // ignore
          }
          // Remove lock directory
          try {
            fs.rmdirSync(lockDir);
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore errors during release
      }
    }
  };

  return handle;
}

export interface UnlockPipelineOptions {
  readonly canonicalProjectRoot: string;
  readonly pipelineId: PipelineId;
  readonly forceIncomplete?: boolean;
  readonly confirmed?: boolean;
}

export interface UnlockResult {
  readonly unlocked: boolean;
  readonly reason: string;
  readonly previousLease?: LockLeaseMetadata | null;
}

/**
 * Manually releases or clears a pipeline lock directory.
 */
export function unlockPipeline(options: UnlockPipelineOptions): UnlockResult {
  const { canonicalProjectRoot, pipelineId, forceIncomplete = false, confirmed = false } = options;
  const lockDir = resolvePipelineLockDir(canonicalProjectRoot, pipelineId);
  const leasePath = resolveLeasePath(lockDir);

  if (!fs.existsSync(lockDir)) {
    return {
      unlocked: false,
      reason: `No lock directory found for pipeline '${pipelineId}'.`
    };
  }

  const { lease, errorReason } = readLeaseMetadata(lockDir);

  if (errorReason !== null) {
    if (!forceIncomplete) {
      throw new PipelineLockError(
        "INCOMPLETE_LOCK_METADATA",
        `Lock directory '${lockDir}' exists with incomplete lease metadata (${errorReason}). Use '--force-incomplete' with explicit operator confirmation to clear it.`,
        { pipelineId, lockPath: lockDir }
      );
    }

    if (!confirmed) {
      throw new PipelineLockError(
        "UNLOCK_CONFIRMATION_REQUIRED",
        `Explicit operator confirmation is required to force-unlock pipeline '${pipelineId}'. Ensure no LaunchFlow processes are active.`,
        { pipelineId, lockPath: lockDir }
      );
    }

    // Force unlock incomplete directory
    try {
      if (fs.existsSync(leasePath)) {
        fs.unlinkSync(leasePath);
      }
      // Remove any temporary files in lockDir
      const files = fs.readdirSync(lockDir);
      for (const file of files) {
        fs.unlinkSync(path.join(lockDir, file));
      }
      fs.rmdirSync(lockDir);
      return {
        unlocked: true,
        reason: `Incomplete lock directory for pipeline '${pipelineId}' was successfully removed after operator confirmation.`,
        previousLease: null
      };
    } catch (err) {
      throw new PipelineLockError(
        "UNLOCK_CONFIRMATION_REQUIRED",
        `Failed to remove incomplete lock directory: ${String(err)}`,
        { pipelineId, lockPath: lockDir }
      );
    }
  }

  if (lease) {
    if (forceIncomplete) {
      throw new PipelineLockError(
        "INVALID_UNLOCK_TARGET",
        `Pipeline '${pipelineId}' has a valid, intact lease (PID ${lease.pid}, leaseId ${lease.leaseId}). The '--force-incomplete' flag is only valid for corrupted or missing lease metadata.`,
        { pipelineId, lockPath: lockDir }
      );
    }

    const liveness = checkProcessLiveness(lease.pid, lease.hostname, {
      expectedCreationTime: lease.processCreationTime
    });
    if (liveness === "alive") {
      throw new PipelineLockError(
        "PIPELINE_LOCKED",
        `Cannot unlock pipeline '${pipelineId}': active process PID ${lease.pid} on host '${lease.hostname}' is still running.`,
        { pipelineId, lockPath: lockDir }
      );
    }

    if (!confirmed) {
      throw new PipelineLockError(
        "UNLOCK_CONFIRMATION_REQUIRED",
        `Explicit operator confirmation is required to unlock pipeline '${pipelineId}'.`,
        { pipelineId, lockPath: lockDir }
      );
    }

    try {
      if (fs.existsSync(leasePath)) {
        fs.unlinkSync(leasePath);
      }
      const files = fs.readdirSync(lockDir);
      for (const file of files) {
        fs.unlinkSync(path.join(lockDir, file));
      }
      fs.rmdirSync(lockDir);
      return {
        unlocked: true,
        reason: `Lock for pipeline '${pipelineId}' (previously held by terminated PID ${lease.pid}) was removed.`,
        previousLease: lease
      };
    } catch (err) {
      throw new PipelineLockError(
        "UNLOCK_CONFIRMATION_REQUIRED",
        `Failed to remove lock directory: ${String(err)}`,
        { pipelineId, lockPath: lockDir }
      );
    }
  }

  return {
    unlocked: false,
    reason: "No lock state resolved."
  };
}
