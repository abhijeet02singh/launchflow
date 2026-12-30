import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  DeploymentStatus,
  DeploymentTarget,
  PreTriggerIntent,
  WebProvider
} from "@launchflow/core";
import { atomicReplaceTarget, resolveWorkspaceStateDir, type StateStoreOptions } from "@launchflow/snapshot-manager";

export type DeploymentStoreOptions = StateStoreOptions;

export interface DeploymentRecord {
  readonly schemaVersion: "1.0";
  readonly provider: WebProvider;
  readonly environment: DeploymentTarget;
  readonly remoteDeploymentId: string;
  readonly deploymentUrl: string;
  readonly state: DeploymentStatus;
  readonly runId?: string | undefined;
  readonly intentId: string;
  readonly requestFingerprint: string;
  readonly commitSha?: string | undefined;
  readonly branch?: string | undefined;
  readonly verificationResult?: {
    readonly status: "healthy" | "unhealthy" | "skipped";
    readonly httpStatusCode?: number | undefined;
    readonly verifiedAt: string;
    readonly error?: string | undefined;
  } | undefined;
  readonly deployedAt: string;
  readonly failureReason?: string | undefined;
}

export type DeploymentAuditEventType =
  | "DEPLOYMENT_SUCCESS"
  | "DEPLOYMENT_FAILED"
  | "DEPLOYMENT_REJECTED"
  | "ROLLBACK_SUCCESS"
  | "ROLLBACK_FAILED"
  | "RECONCILE_ATTACH"
  | "RECONCILE_ABORT"
  | "INTENT_FORCE_ABANDONED";

export interface DeploymentAuditEvent {
  readonly eventId: string;
  readonly eventType: DeploymentAuditEventType;
  readonly timestamp: string;
  readonly provider: WebProvider;
  readonly environment?: string | undefined;
  readonly intentId?: string | undefined;
  readonly remoteDeploymentId?: string | undefined;
  readonly runId?: string | undefined;
  readonly summary: string;
  readonly operatorNote?: string | undefined;
  readonly details?: Readonly<Record<string, unknown>> | undefined;
}

export function resolveDeploymentsDir(
  canonicalProjectRoot: string,
  options?: StateStoreOptions,
  ensureExists = false
): string {
  const stateDir = resolveWorkspaceStateDir(canonicalProjectRoot, options);
  const dir = path.join(stateDir, "deployments");
  if (ensureExists) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}

function atomicWriteJson(targetPath: string, data: unknown): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `.tmp-${crypto.randomUUID()}`);
  try {
    const fd = fs.openSync(tmpPath, "w", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(data, null, 2) + "\n", "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    atomicReplaceTarget({
      targetPath,
      stagedPath: tmpPath,
      protectDacl: true
    });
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
 * Persists an active PreTriggerIntent before external deployment request dispatch.
 */
export function saveActivePreTriggerIntent(
  canonicalProjectRoot: string,
  intent: PreTriggerIntent,
  options?: StateStoreOptions
): void {
  const dir = resolveDeploymentsDir(canonicalProjectRoot, options, true);
  const intentPath = path.join(dir, "active-web-intent.json");
  atomicWriteJson(intentPath, intent);
}

/**
 * Retrieves the currently unresolved PreTriggerIntent, or null if none exists.
 */
export function getActivePreTriggerIntent(
  canonicalProjectRoot: string,
  options?: StateStoreOptions
): PreTriggerIntent | null {
  const dir = resolveDeploymentsDir(canonicalProjectRoot, options, false);
  const intentPath = path.join(dir, "active-web-intent.json");
  if (!fs.existsSync(intentPath)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(intentPath, "utf8");
    return JSON.parse(raw) as PreTriggerIntent;
  } catch {
    return null;
  }
}

/**
 * Safely removes the active PreTriggerIntent upon successful completion or operator resolution.
 */
export function clearActivePreTriggerIntent(
  canonicalProjectRoot: string,
  options?: StateStoreOptions
): void {
  const dir = resolveDeploymentsDir(canonicalProjectRoot, options, false);
  const intentPath = path.join(dir, "active-web-intent.json");
  if (fs.existsSync(intentPath)) {
    try {
      fs.unlinkSync(intentPath);
    } catch {
      // Ignored if already removed
    }
  }
}

/**
 * Persists the latest deployment status record for the workspace.
 */
export function saveDeploymentRecord(
  canonicalProjectRoot: string,
  record: DeploymentRecord,
  options?: StateStoreOptions
): void {
  const dir = resolveDeploymentsDir(canonicalProjectRoot, options, true);
  const recordPath = path.join(dir, "latest-web-deployment.json");
  atomicWriteJson(recordPath, record);
}

/**
 * Retrieves the latest deployment record for the workspace, or null if never deployed.
 */
export function getLatestDeploymentRecord(
  canonicalProjectRoot: string,
  options?: StateStoreOptions
): DeploymentRecord | null {
  const dir = resolveDeploymentsDir(canonicalProjectRoot, options, false);
  const recordPath = path.join(dir, "latest-web-deployment.json");
  if (!fs.existsSync(recordPath)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(recordPath, "utf8");
    return JSON.parse(raw) as DeploymentRecord;
  } catch {
    return null;
  }
}

/**
 * Records an immutable deployment audit event.
 */
export function recordDeploymentAuditEvent(
  canonicalProjectRoot: string,
  event: DeploymentAuditEvent,
  options?: StateStoreOptions
): void {
  const dir = resolveDeploymentsDir(canonicalProjectRoot, options, true);
  const auditPath = path.join(dir, "audit-events.json");
  const existing = listDeploymentAuditEvents(canonicalProjectRoot, options);
  const updated = [...existing, event];
  atomicWriteJson(auditPath, updated);
}

/**
 * Lists all deployment audit events for the workspace.
 */
export function listDeploymentAuditEvents(
  canonicalProjectRoot: string,
  options?: StateStoreOptions
): readonly DeploymentAuditEvent[] {
  const dir = resolveDeploymentsDir(canonicalProjectRoot, options, false);
  const auditPath = path.join(dir, "audit-events.json");
  if (!fs.existsSync(auditPath)) {
    return [];
  }
  try {
    const raw = fs.readFileSync(auditPath, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as DeploymentAuditEvent[]) : [];
  } catch {
    return [];
  }
}

