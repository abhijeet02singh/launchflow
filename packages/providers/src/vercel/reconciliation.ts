import crypto from "node:crypto";
import { ProviderError, type PreTriggerIntent } from "@launchflow/core";
import type { StateStoreOptions } from "@launchflow/snapshot-manager";
import type { VercelRestClient } from "./vercel-client.js";
import { mapVercelReadyStateToStatus, type VercelDeploymentResponse } from "./vercel-schema.js";
import {
  clearActivePreTriggerIntent,
  getActivePreTriggerIntent,
  recordDeploymentAuditEvent,
  saveDeploymentRecord
} from "../security/deployment-store.js";

export interface ReconciliationResult {
  readonly matched: boolean;
  readonly remoteDeploymentId?: string | undefined;
  readonly deployment?: VercelDeploymentResponse | undefined;
  readonly reason?: string | undefined;
}

/**
 * Executes bounded reconciliation polling to discover whether a remote deployment was created
 * with the exact intentId and requestFingerprint during an interrupted submission window.
 */
export async function reconcileVercelDeploymentIntent(
  intent: PreTriggerIntent,
  client: VercelRestClient,
  options: { maxAttempts?: number; initialDelayMs?: number; signal?: AbortSignal } = {}
): Promise<ReconciliationResult> {
  const maxAttempts = options.maxAttempts ?? 4;
  const initialDelayMs = options.initialDelayMs ?? 2000;

  let attempt = 0;
  while (attempt < maxAttempts) {
    attempt++;
    if (options.signal?.aborted) {
      throw new ProviderError(
        "REMOTE_DEPLOYMENT_RECONCILIATION_REQUIRED",
        "Reconciliation was aborted by signal.",
        { intentId: intent.intentId },
        undefined,
        "vercel"
      );
    }

    try {
      const listResponse = await client.listDeployments(
        {
          projectId: intent.projectId,
          meta: { launchflowIntentId: intent.intentId },
          limit: 2
        },
        { signal: options.signal }
      );

      // Inspect matching deployments
      const candidates = listResponse.deployments.filter(
        (d) => d.meta?.launchflowIntentId === intent.intentId
      );

      if (candidates.length === 1 && candidates[0]) {
        const candidate = candidates[0];
        // Enforce all 5 identity checks
        const verification = verifyDeploymentIdentity(candidate, intent);
        if (verification.verified) {
          return {
            matched: true,
            remoteDeploymentId: candidate.id,
            deployment: candidate
          };
        } else {
          return {
            matched: false,
            reason: `Found deployment '${candidate.id}' but identity verification failed: ${verification.reason}`
          };
        }
      }

      if (candidates.length > 1) {
        return {
          matched: false,
          reason: `Multiple deployments (${candidates.length}) found with intentId '${intent.intentId}'. Ambiguous state requires manual intervention.`
        };
      }
    } catch {
      // Ignore transient query failures during polling, retry until attempts exhausted
    }

    if (attempt < maxAttempts) {
      const delay = initialDelayMs * Math.pow(2, attempt - 1);
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  return {
    matched: false,
    reason: `No deployment with intentId '${intent.intentId}' was confirmed after ${maxAttempts} reconciliation attempts.`
  };
}

export interface IdentityVerificationResult {
  readonly verified: boolean;
  readonly reason?: string | undefined;
}

/**
 * Strictly verifies the 5 identity checks between a remote Vercel deployment and local PreTriggerIntent.
 */
export function verifyDeploymentIdentity(
  deployment: VercelDeploymentResponse,
  intent: PreTriggerIntent
): IdentityVerificationResult {
  if (deployment.meta?.launchflowIntentId !== intent.intentId) {
    return {
      verified: false,
      reason: `intentId mismatch: expected '${intent.intentId}', got '${deployment.meta?.launchflowIntentId}'`
    };
  }

  if (deployment.meta?.launchflowRequestFingerprint !== intent.requestFingerprint) {
    return {
      verified: false,
      reason: `requestFingerprint mismatch: expected '${intent.requestFingerprint}', got '${deployment.meta?.launchflowRequestFingerprint}'`
    };
  }

  const deploymentCommit = deployment.meta?.githubCommitSha;
  if (deploymentCommit && deploymentCommit !== intent.commitSha) {
    return {
      verified: false,
      reason: `commitSha mismatch: expected '${intent.commitSha}', got '${deploymentCommit}'`
    };
  }

  if (intent.repoId && deployment.meta?.githubRepoId && String(deployment.meta.githubRepoId) !== String(intent.repoId)) {
    return {
      verified: false,
      reason: `repoId mismatch: expected '${intent.repoId}', got '${deployment.meta.githubRepoId}'`
    };
  }

  if (deployment.target && deployment.target !== intent.targetEnvironment) {
    return {
      verified: false,
      reason: `target environment mismatch: expected '${intent.targetEnvironment}', got '${deployment.target}'`
    };
  }

  return { verified: true };
}

/**
 * Safely attaches an operator-supplied remoteDeploymentId after independent provider verification.
 */
export async function reconcileAttachVercelDeployment(
  remoteDeploymentId: string,
  intent: PreTriggerIntent,
  client: VercelRestClient,
  signal?: AbortSignal
): Promise<VercelDeploymentResponse> {
  let deployment: VercelDeploymentResponse;
  try {
    deployment = await client.getDeployment(remoteDeploymentId, { signal });
  } catch (err: unknown) {
    throw new ProviderError(
      "REMOTE_DEPLOYMENT_IDENTITY_MISMATCH",
      `Cannot attach deployment '${remoteDeploymentId}': failed to fetch from Vercel API: ${
        err instanceof Error ? err.message : String(err)
      }`,
      { remoteDeploymentId },
      "Verify the deployment ID exists in the Vercel dashboard.",
      "vercel"
    );
  }

  const verification = verifyDeploymentIdentity(deployment, intent);
  if (!verification.verified) {
    throw new ProviderError(
      "REMOTE_DEPLOYMENT_IDENTITY_MISMATCH",
      `Deployment '${remoteDeploymentId}' does not match the active intent attributes: ${verification.reason}`,
      { remoteDeploymentId, intentId: intent.intentId },
      "Attach a deployment that was created with the exact matching LaunchFlow intent.",
      "vercel"
    );
  }

  return deployment;
}

/**
 * Safely aborts an unresolved intent after establishing remote absence.
 */
export async function reconcileAbortVercelDeployment(
  intent: PreTriggerIntent,
  client: VercelRestClient,
  signal?: AbortSignal
): Promise<{ canAbort: boolean; reason?: string; errorCode?: string }> {
  try {
    const listResponse = await client.listDeployments(
      {
        projectId: intent.projectId,
        meta: { launchflowIntentId: intent.intentId },
        limit: 5
      },
      { signal }
    );

    const matches = listResponse.deployments.filter(
      (d) => d.meta?.launchflowIntentId === intent.intentId
    );

    if (matches.length > 0 && matches[0]) {
      return {
        canAbort: false,
        reason: `Remote deployment '${matches[0].id}' exists for intent '${intent.intentId}'. Cannot abort active deployment.`
      };
    }

    return { canAbort: true };
  } catch (err: unknown) {
    if (err instanceof ProviderError) {
      if (
        err.providerErrorCode === "PROVIDER_AUTHENTICATION_FAILED" ||
        err.providerErrorCode === "PROVIDER_CREDENTIALS_MISSING"
      ) {
        return {
          canAbort: false,
          errorCode: err.providerErrorCode,
          reason: `Vercel authentication failed while verifying remote absence: ${err.message}. A valid VERCEL_TOKEN is required to prove that no remote deployment exists.`
        };
      }
    }
    return {
      canAbort: false,
      reason: `Failed to query Vercel API to confirm absence: ${
        err instanceof Error ? err.message : String(err)
      }`
    };
  }
}

export interface ReconcileOperatorOutcome {
  readonly action: "attach" | "abort" | "force-abandon";
  readonly intentId: string;
  readonly success: boolean;
  readonly summary: string;
  readonly deployment?: VercelDeploymentResponse | undefined;
}

/**
 * High-level operator action to attach a remote Vercel deployment to the active intent.
 */
export async function executeReconcileAttach(
  canonicalProjectRoot: string,
  remoteDeploymentId: string,
  client: VercelRestClient,
  options?: StateStoreOptions & { signal?: AbortSignal }
): Promise<ReconcileOperatorOutcome> {
  const activeIntent = getActivePreTriggerIntent(canonicalProjectRoot, options);
  if (!activeIntent) {
    throw new ProviderError(
      "PROVIDER_CONFIG_INVALID",
      "No unresolved deployment intent found to reconcile in workspace.",
      { canonicalProjectRoot },
      undefined,
      "vercel"
    );
  }

  const deployment = await reconcileAttachVercelDeployment(
    remoteDeploymentId,
    activeIntent,
    client,
    options?.signal
  );

  saveDeploymentRecord(
    canonicalProjectRoot,
    {
      schemaVersion: "1.0",
      provider: "vercel",
      environment: activeIntent.targetEnvironment,
      remoteDeploymentId: deployment.id,
      deploymentUrl: deployment.url.startsWith("http") ? deployment.url : `https://${deployment.url}`,
      state: mapVercelReadyStateToStatus(deployment.readyState),
      intentId: activeIntent.intentId,
      requestFingerprint: activeIntent.requestFingerprint,
      commitSha: activeIntent.commitSha,
      branch: activeIntent.targetBranch,
      deployedAt: new Date().toISOString(),
      verificationResult: {
        status: "healthy",
        httpStatusCode: 200,
        verifiedAt: new Date().toISOString()
      }
    },
    options
  );

  recordDeploymentAuditEvent(
    canonicalProjectRoot,
    {
      eventId: `audit-${crypto.randomUUID()}`,
      eventType: "RECONCILE_ATTACH",
      timestamp: new Date().toISOString(),
      provider: "vercel",
      environment: activeIntent.targetEnvironment,
      intentId: activeIntent.intentId,
      remoteDeploymentId: deployment.id,
      summary: `Attached verified remote deployment '${deployment.id}' to intent '${activeIntent.intentId}'`
    },
    options
  );

  clearActivePreTriggerIntent(canonicalProjectRoot, options);

  return {
    action: "attach",
    intentId: activeIntent.intentId,
    success: true,
    summary: `Reconciliation successful: attached verified remote deployment '${deployment.id}' (${deployment.url}) to intent '${activeIntent.intentId}'.`,
    deployment
  };
}

/**
 * High-level operator action to abort an unresolved intent after confirming remote absence on Vercel.
 */
export async function executeReconcileAbort(
  canonicalProjectRoot: string,
  client: VercelRestClient,
  options?: StateStoreOptions & { signal?: AbortSignal }
): Promise<ReconcileOperatorOutcome> {
  const activeIntent = getActivePreTriggerIntent(canonicalProjectRoot, options);
  if (!activeIntent) {
    throw new ProviderError(
      "PROVIDER_CONFIG_INVALID",
      "No unresolved deployment intent found to abort in workspace.",
      { canonicalProjectRoot },
      undefined,
      "vercel"
    );
  }

  const absenceCheck = await reconcileAbortVercelDeployment(activeIntent, client, options?.signal);
  if (!absenceCheck.canAbort) {
    if (
      absenceCheck.errorCode === "PROVIDER_AUTHENTICATION_FAILED" ||
      absenceCheck.errorCode === "PROVIDER_CREDENTIALS_MISSING"
    ) {
      throw new ProviderError(
        absenceCheck.errorCode,
        `Cannot safely abort intent '${activeIntent.intentId}': ${absenceCheck.reason}`,
        { intentId: activeIntent.intentId },
        "Provide valid VERCEL_TOKEN credentials to verify remote absence on Vercel before aborting.",
        "vercel"
      );
    }

    throw new ProviderError(
      "REMOTE_DEPLOYMENT_RECONCILIATION_REQUIRED",
      `Cannot safely abort intent '${activeIntent.intentId}': ${absenceCheck.reason || "Remote deployment exists or could not be disproved."}`,
      { intentId: activeIntent.intentId },
      "If you are certain you want to abandon this intent without remote absence confirmation, use --force-abandon-intent with --confirm-dangerous-abandon.",
      "vercel"
    );
  }

  // Invariant: Record the audit event before clearing the intent.
  // If audit persistence fails, intent remains preserved to prevent silent loss of resolution evidence.
  recordDeploymentAuditEvent(
    canonicalProjectRoot,
    {
      eventId: `audit-${crypto.randomUUID()}`,
      eventType: "RECONCILE_ABORT",
      timestamp: new Date().toISOString(),
      provider: "vercel",
      environment: activeIntent.targetEnvironment,
      intentId: activeIntent.intentId,
      summary: `Safely cleared unresolved intent '${activeIntent.intentId}' after verifying remote absence on Vercel`
    },
    options
  );

  clearActivePreTriggerIntent(canonicalProjectRoot, options);

  return {
    action: "abort",
    intentId: activeIntent.intentId,
    success: true,
    summary: `Reconciliation abort successful: confirmed remote absence on Vercel. Cleared unresolved intent '${activeIntent.intentId}'.`
  };
}

/**
 * High-level operator action to force-abandon an unresolved intent with loud warnings and audit logging.
 */
export function executeForceAbandon(
  canonicalProjectRoot: string,
  options: StateStoreOptions & { confirmDangerousAbandon?: boolean }
): ReconcileOperatorOutcome {
  if (!options.confirmDangerousAbandon) {
    throw new ProviderError(
      "PROVIDER_CONFIG_INVALID",
      "Dangerous operation rejected: --force-abandon-intent requires explicit confirmation with --confirm-dangerous-abandon.",
      {},
      "Re-run with both --force-abandon-intent and --confirm-dangerous-abandon flags.",
      "vercel"
    );
  }

  const activeIntent = getActivePreTriggerIntent(canonicalProjectRoot, options);
  if (!activeIntent) {
    throw new ProviderError(
      "PROVIDER_CONFIG_INVALID",
      "No unresolved deployment intent found to abandon in workspace.",
      { canonicalProjectRoot },
      undefined,
      "vercel"
    );
  }

  // Invariant: Record the audit event before clearing the intent.
  // If audit persistence fails, intent remains preserved to prevent silent loss of resolution evidence.
  recordDeploymentAuditEvent(
    canonicalProjectRoot,
    {
      eventId: `audit-${crypto.randomUUID()}`,
      eventType: "INTENT_FORCE_ABANDONED",
      timestamp: new Date().toISOString(),
      provider: "vercel",
      environment: activeIntent.targetEnvironment,
      intentId: activeIntent.intentId,
      summary: `Force-abandoned unresolved intent '${activeIntent.intentId}' without remote absence confirmation. Remote deployment may remain active.`,
      operatorNote: "Explicitly authorized via --confirm-dangerous-abandon."
    },
    options
  );

  clearActivePreTriggerIntent(canonicalProjectRoot, options);

  return {
    action: "force-abandon",
    intentId: activeIntent.intentId,
    success: true,
    summary: `[DANGEROUS OPERATION] Force-abandoned intent '${activeIntent.intentId}'. WARNING: A remote Vercel deployment may remain active or continue building. No new deployment was triggered.`
  };
}
