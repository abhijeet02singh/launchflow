import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execSync } from "node:child_process";
import {
  ProviderError,
  type DeployRequest,
  type DeployResult,
  type RollbackRequest,
  type RollbackResult,
  type WebProviderCapabilities
} from "@launchflow/core";
import type {
  CancellationResult,
  PrepareResult,
  ProviderContext,
  StatusResult,
  ValidationResult,
  VerificationResult,
  WebDeploymentProvider
} from "../types.js";
import type { HttpTransport } from "./http-transport.js";
import { VercelRestClient } from "./vercel-client.js";
import { mapVercelReadyStateToStatus, type VercelDeploymentResponse } from "./vercel-schema.js";
import { executePinnedHealthCheck } from "../security/pinned-dispatcher.js";
import { validateHostname, type DnsLookupFn } from "../security/ssrf-verifier.js";
import {
  clearActivePreTriggerIntent,
  recordDeploymentAuditEvent,
  saveActivePreTriggerIntent,
  saveDeploymentRecord
} from "../security/deployment-store.js";

export interface VercelProviderOptions {
  readonly transport?: HttpTransport | undefined;
  readonly dnsLookup?: DnsLookupFn | undefined;
  readonly pollingIntervalMs?: number | undefined;
  readonly pollingTimeoutMs?: number | undefined;
}

/**
 * Extracts GitHub { owner, repo } from HTTPS or SSH remote URLs.
 */
export function parseGitHubOwnerRepo(
  remoteUrl: string | null
): { readonly owner: string; readonly repo: string } | null {
  if (!remoteUrl) return null;
  const trimmed = remoteUrl.trim();
  const stripped = trimmed.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@\s]+@/g, "$1");
  const match =
    /(?:github\.com[:/])([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/)?$/i.exec(stripped);
  if (!match || !match[1] || !match[2]) return null;
  return { owner: match[1], repo: match[2] };
}

/**
 * Detects local git repository GitHub owner/repo safely in read-only mode.
 */
export function detectLocalGitHubRepo(
  cwd: string
): { readonly owner: string; readonly repo: string } | null {
  try {
    const rawRemote = execSync("git config --get remote.origin.url", {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 3000
    }).trim();
    return parseGitHubOwnerRepo(rawRemote);
  } catch {
    return null;
  }
}

/**
 * Set of HTTP status codes where Vercel API response semantics establish that NO deployment was created.
 *
 * 400: Bad Request — Validation or syntax error in request body (e.g. missing repoId). Rejected before build creation.
 * 401: Unauthorized — Authentication failed at the API gateway before deployment dispatch.
 * 403: Forbidden — Project/team authorization failed before deployment dispatch.
 * 404: Not Found — Target project does not exist. Rejected before deployment dispatch.
 * 422: Unprocessable Entity — Semantic validation failure rejected upfront.
 *
 * All other status codes (including 408 Request Timeout, 409 Conflict, 429 Too Many Requests, and all 5xx)
 * represent uncertain remote creation status and MUST preserve the active intent for operator reconciliation.
 */
const DEFINITIVE_REJECTION_STATUS_CODES = new Set<number>([400, 401, 403, 404, 422]);

/**
 * Evaluates whether an error represents a definitive HTTP rejection by Vercel where
 * response semantics establish that no remote deployment was created.
 *
 * Preserves the active intent whenever remote creation status is uncertain (e.g. 408, 409, 429, 5xx, network drops).
 */
export function isDefinitiveRejection(err: unknown): boolean {
  if (typeof err === "object" && err !== null) {
    const details = (err as { details?: { statusCode?: unknown } }).details;
    const statusCode = details?.statusCode ?? (err as { statusCode?: unknown }).statusCode;
    if (typeof statusCode === "number") {
      return DEFINITIVE_REJECTION_STATUS_CODES.has(statusCode);
    }
  }
  return false;
}

/**
 * Concrete WebDeploymentProvider adapter for Vercel.
 */
export class VercelDeploymentProvider implements WebDeploymentProvider {
  public readonly provider = "vercel" as const;
  public readonly displayName = "Vercel";
  public readonly capabilities: WebProviderCapabilities = Object.freeze({
    supportsPreview: true,
    supportsRollback: true,
    supportsHealthCheck: true,
    supportsCancellation: true
  });

  private readonly transportOverride?: HttpTransport | undefined;
  private readonly dnsLookupOverride?: DnsLookupFn | undefined;
  private readonly pollingIntervalMs: number;
  private readonly pollingTimeoutMs: number;

  constructor(options: VercelProviderOptions = {}) {
    this.transportOverride = options.transport;
    this.dnsLookupOverride = options.dnsLookup;
    this.pollingIntervalMs = options.pollingIntervalMs ?? 1000;
    this.pollingTimeoutMs = options.pollingTimeoutMs ?? 600_000; // 10 minutes default
  }

  /**
   * Prepares workspace and checks local configuration presence.
   */
  public async prepare(context: ProviderContext): Promise<PrepareResult> {
    const targetDir = path.resolve(context.canonicalProjectRoot, context.workingDirectory);
    if (!fs.existsSync(targetDir)) {
      throw new ProviderError(
        "PROVIDER_CONFIG_INVALID",
        `Web target directory '${context.workingDirectory}' does not exist on disk.`,
        { targetDirectory: context.workingDirectory },
        "Verify targetDirectory in launchflow.yml.",
        "vercel"
      );
    }

    const warnings: string[] = [];
    let frameworkDetected: string | undefined;

    // Check framework detection hints
    const packageJsonPath = path.join(targetDir, "package.json");
    if (fs.existsSync(packageJsonPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
        const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
        if (deps["next"]) frameworkDetected = "nextjs";
        else if (deps["vite"]) frameworkDetected = "vite";
        else if (deps["remix"]) frameworkDetected = "remix";
      } catch {
        warnings.push("Could not parse package.json for framework detection.");
      }
    }

    return {
      success: true,
      frameworkDetected,
      warnings
    };
  }

  /**
   * Validates Vercel credentials and project configuration.
   */
  public async validate(context: ProviderContext): Promise<ValidationResult> {
    const env = context.environment || process.env;
    const missingSecretNames: string[] = [];
    const errorMessages: string[] = [];

    const token = env["VERCEL_TOKEN"];
    if (!token || token.trim().length === 0) {
      missingSecretNames.push("VERCEL_TOKEN");
      errorMessages.push("Missing required environment secret 'VERCEL_TOKEN'.");
    }

    const projectId = env["VERCEL_PROJECT_ID"];
    if (!projectId || projectId.trim().length === 0) {
      missingSecretNames.push("VERCEL_PROJECT_ID");
      errorMessages.push("Missing required environment secret 'VERCEL_PROJECT_ID'.");
    }

    const orgId = env["VERCEL_ORG_ID"];
    if (!orgId || orgId.trim().length === 0) {
      missingSecretNames.push("VERCEL_ORG_ID");
      errorMessages.push("Missing required environment secret 'VERCEL_ORG_ID'.");
    }

    const targetDir = path.resolve(context.canonicalProjectRoot, context.workingDirectory);
    let detectedConfigPath: string | undefined;
    const vercelJsonPath = path.join(targetDir, "vercel.json");
    if (fs.existsSync(vercelJsonPath)) {
      detectedConfigPath = "vercel.json";
      try {
        JSON.parse(fs.readFileSync(vercelJsonPath, "utf8"));
      } catch {
        errorMessages.push("Invalid JSON syntax in vercel.json.");
      }
    }

    return {
      valid: errorMessages.length === 0,
      detectedConfigPath,
      missingSecretNames,
      errorMessages
    };
  }

  /**
   * Deploys the web application to Vercel (Preview or Production).
   */
  public async deploy(request: DeployRequest, context: ProviderContext): Promise<DeployResult> {
    const startTime = Date.now();

    // Dry Run Simulation
    if (context.dryRun) {
      const simulatedUrl =
        request.target === "production"
          ? "https://my-app-production.vercel.app"
          : `https://my-app-${request.targetBranch.replace(/[^a-z0-9]/gi, "-")}.vercel.app`;

      context.logger.info(
        `[dry-run] Simulated Vercel deployment: ${request.target} (${simulatedUrl})`
      );

      return {
        remoteDeploymentId: "dpl_dryrun_simulated",
        deploymentUrl: simulatedUrl,
        target: request.target,
        status: "READY",
        durationMs: Date.now() - startTime,
        verifiedIdentity: {
          intentId: request.intentId,
          requestFingerprint: request.requestFingerprint,
          projectId: "prj_dryrun",
          commitSha: request.commitSha,
          target: request.target
        }
      };
    }

    // Real Execution
    const client = this.createClient(context);
    const projectId = this.getProjectId(context);

    // Fetch and validate trusted Vercel project metadata
    const project = await client.getProject(projectId, { signal: context.signal });

    if (!project.link) {
      throw new ProviderError(
        "PROVIDER_CONFIG_INVALID",
        `Vercel project '${projectId}' is not linked to a Git repository. Connect the repository in the Vercel dashboard.`,
        { projectId },
        "Connect the repository in the Vercel dashboard or verify project link.",
        "vercel"
      );
    }

    if (project.link.type !== "github") {
      throw new ProviderError(
        "PROVIDER_CONFIG_INVALID",
        `Vercel project '${projectId}' is linked to unsupported Git provider '${project.link.type}'. Only 'github' is supported.`,
        { projectId, gitProvider: project.link.type },
        "Connect a GitHub repository to the Vercel project.",
        "vercel"
      );
    }

    const repoId = project.link.repoId;
    if (repoId === undefined || repoId === null || String(repoId).trim().length === 0) {
      throw new ProviderError(
        "PROVIDER_CONFIG_INVALID",
        `Vercel project '${projectId}' Git link metadata is missing 'repoId'.`,
        { projectId, link: project.link },
        "Verify or reconnect the GitHub repository in the Vercel project settings.",
        "vercel"
      );
    }

    // Validate local Git repository origin matches Vercel project link to prevent cross-repo deploy spoofing
    const localGitHubRepo = detectLocalGitHubRepo(context.canonicalProjectRoot);
    if (localGitHubRepo && project.link.org && project.link.repo) {
      const localOwner = localGitHubRepo.owner.toLowerCase();
      const localRepo = localGitHubRepo.repo.toLowerCase();
      const vercelOwner = project.link.org.toLowerCase();
      const vercelRepo = project.link.repo.toLowerCase();

      if (localOwner !== vercelOwner || localRepo !== vercelRepo) {
        throw new ProviderError(
          "PROVIDER_CONFIG_INVALID",
          `Local repository origin (${localGitHubRepo.owner}/${localGitHubRepo.repo}) does not match Vercel project link (${project.link.org}/${project.link.repo}).`,
          {
            localRepo: `${localGitHubRepo.owner}/${localGitHubRepo.repo}`,
            vercelRepo: `${project.link.org}/${project.link.repo}`,
            projectId
          },
          "Ensure your local git remote points to the same GitHub repository configured in Vercel.",
          "vercel"
        );
      }
    }

    // Compute canonical request fingerprint binding project.link.repoId
    const canonicalRequestFingerprint = crypto
      .createHash("sha256")
      .update(`${request.requestFingerprint}:${repoId}`)
      .digest("hex");

    // Persist pre-trigger intent before POST request to prevent duplicate deployments
    saveActivePreTriggerIntent(
      context.canonicalProjectRoot,
      {
        intentId: request.intentId,
        requestFingerprint: canonicalRequestFingerprint,
        projectId,
        targetBranch: request.targetBranch,
        commitSha: request.commitSha,
        targetEnvironment: request.target,
        timestamp: new Date().toISOString(),
        status: "PRE_TRIGGER_INTENT",
        repoId
      },
      context.stateStoreOptions
    );

    // 1. Submit deployment to Vercel REST API (Strictly single-attempt, no auto-retry on drop)
    let deployment: VercelDeploymentResponse;
    try {
      deployment = await client.createDeployment(
        {
          name: path.basename(request.targetDirectory) || "app",
          projectId,
          target: request.target,
          gitSource: {
            type: "github",
            ref: request.targetBranch,
            sha: request.commitSha,
            repoId
          },
          meta: {
            launchflowIntentId: request.intentId,
            launchflowRequestFingerprint: canonicalRequestFingerprint,
            githubCommitSha: request.commitSha,
            githubRepoId: String(repoId)
          }
        },
        { signal: context.signal }
      );
    } catch (deployErr: unknown) {
      if (isDefinitiveRejection(deployErr)) {
        const statusCode =
          deployErr instanceof ProviderError && typeof deployErr.details?.statusCode === "number"
            ? deployErr.details.statusCode
            : 400;
        const rawMessage = deployErr instanceof Error ? deployErr.message : String(deployErr);
        const sanitizedMessage = client.redact(rawMessage);

        try {
          recordDeploymentAuditEvent(
            context.canonicalProjectRoot,
            {
              eventId: `audit-${crypto.randomUUID()}`,
              eventType: "DEPLOYMENT_REJECTED",
              timestamp: new Date().toISOString(),
              provider: "vercel",
              environment: request.target,
              intentId: request.intentId,
              summary: `Deployment request rejected definitively by Vercel API (HTTP ${statusCode}): ${sanitizedMessage}. Pre-trigger intent safely resolved.`,
              details: {
                statusCode,
                reason: sanitizedMessage,
                resolvedAs: "REJECTED_NO_REMOTE_DEPLOYMENT"
              }
            },
            context.stateStoreOptions
          );

          // Invariant: ONLY clear pre-trigger intent if the audit event was successfully persisted.
          // If audit persistence fails, the intent remains preserved on disk to prevent silent loss of state.
          clearActivePreTriggerIntent(context.canonicalProjectRoot, context.stateStoreOptions);
        } catch (auditOrClearErr: unknown) {
          context.logger?.error(
            `Failed to persist audit event or safely clear intent: ${auditOrClearErr instanceof Error ? auditOrClearErr.message : String(auditOrClearErr)}. Active intent '${request.intentId}' preserved to avoid silent loss of state.`
          );
        }
      }

      throw deployErr;
    }

    const remoteDeploymentId = deployment.id;
    const initialUrl = deployment.url.startsWith("http") ? deployment.url : `https://${deployment.url}`;

    // 2. Poll deployment status until terminal state or deadline
    let currentDeployment = deployment;
    let pollAttempts = 0;
    const maxPollAttempts = Math.ceil(this.pollingTimeoutMs / this.pollingIntervalMs);

    while (
      currentDeployment.readyState !== "READY" &&
      currentDeployment.readyState !== "ERROR" &&
      currentDeployment.readyState !== "CANCELED"
    ) {
      pollAttempts++;
      if (pollAttempts > maxPollAttempts) {
        throw new ProviderError(
          "REMOTE_DEPLOYMENT_RECONCILIATION_REQUIRED",
          `Deployment '${remoteDeploymentId}' polling timed out after ${this.pollingTimeoutMs}ms. Status is uncertain.`,
          { remoteDeploymentId, readyState: currentDeployment.readyState },
          "Reconcile status with `launchflow run web --resume`.",
          "vercel"
        );
      }

      await this.sleep(this.pollingIntervalMs, context.signal);
      currentDeployment = await client.getDeployment(remoteDeploymentId, { signal: context.signal });
    }

    const finalStatus = mapVercelReadyStateToStatus(currentDeployment.readyState);
    const finalUrl = currentDeployment.url.startsWith("http")
      ? currentDeployment.url
      : `https://${currentDeployment.url}`;

    // 3. Handle terminal failures
    if (finalStatus === "FAILED" || finalStatus === "CANCELLED") {
      saveDeploymentRecord(
        context.canonicalProjectRoot,
        {
          schemaVersion: "1.0",
          provider: "vercel",
          environment: request.target,
          remoteDeploymentId,
          deploymentUrl: finalUrl,
          state: finalStatus === "CANCELLED" ? "CANCELLED" : "FAILED",
          intentId: request.intentId,
          requestFingerprint: canonicalRequestFingerprint,
          commitSha: request.commitSha,
          branch: request.targetBranch,
          deployedAt: new Date().toISOString(),
          failureReason: currentDeployment.errorMessage || "Remote deployment failed"
        },
        context.stateStoreOptions
      );
      recordDeploymentAuditEvent(
        context.canonicalProjectRoot,
        {
          eventId: `audit-${crypto.randomUUID()}`,
          eventType: "DEPLOYMENT_FAILED",
          timestamp: new Date().toISOString(),
          provider: "vercel",
          environment: request.target,
          intentId: request.intentId,
          remoteDeploymentId,
          summary: `Deployment to Vercel (${request.target}) failed remotely: ${currentDeployment.errorMessage || "Unknown error"}`
        },
        context.stateStoreOptions
      );
      clearActivePreTriggerIntent(context.canonicalProjectRoot, context.stateStoreOptions);

      throw new ProviderError(
        "PROVIDER_TERMINAL_ERROR",
        `Vercel deployment '${remoteDeploymentId}' failed remotely with readyState: ${currentDeployment.readyState}. Error: ${currentDeployment.errorMessage || "Unknown error"}`,
        {
          remoteDeploymentId,
          readyState: currentDeployment.readyState,
          errorCode: currentDeployment.errorCode,
          errorMessage: currentDeployment.errorMessage
        },
        "Inspect build logs in the Vercel dashboard.",
        "vercel"
      );
    }

    // 4. Run SSRF-pinned HTTPS health check on READY deployment
    const verifyResult = await this.verify(finalUrl, context);
    if (!verifyResult.verified) {
      saveDeploymentRecord(
        context.canonicalProjectRoot,
        {
          schemaVersion: "1.0",
          provider: "vercel",
          environment: request.target,
          remoteDeploymentId,
          deploymentUrl: finalUrl,
          state: "READY",
          intentId: request.intentId,
          requestFingerprint: canonicalRequestFingerprint,
          commitSha: request.commitSha,
          branch: request.targetBranch,
          deployedAt: new Date().toISOString(),
          verificationResult: {
            status: "unhealthy",
            httpStatusCode: verifyResult.statusCode,
            verifiedAt: new Date().toISOString(),
            error: verifyResult.error || "Non-2xx response"
          }
        },
        context.stateStoreOptions
      );
      clearActivePreTriggerIntent(context.canonicalProjectRoot, context.stateStoreOptions);

      throw new ProviderError(
        "HEALTH_CHECK_FAILED",
        `Deployment succeeded remotely but health check failed for '${finalUrl}': ${verifyResult.error || "Non-2xx response"}`,
        { remoteDeploymentId, finalUrl },
        "Verify that application serves an HTTP 2xx response on root endpoint.",
        "vercel"
      );
    }

    // Persist verified deployment status and clear intent
    saveDeploymentRecord(
      context.canonicalProjectRoot,
      {
        schemaVersion: "1.0",
        provider: "vercel",
        environment: request.target,
        remoteDeploymentId,
        deploymentUrl: finalUrl,
        state: "READY",
        intentId: request.intentId,
        requestFingerprint: canonicalRequestFingerprint,
        commitSha: request.commitSha,
        branch: request.targetBranch,
        deployedAt: new Date().toISOString(),
        verificationResult: {
          status: "healthy",
          httpStatusCode: verifyResult.statusCode,
          verifiedAt: new Date().toISOString()
        }
      },
      context.stateStoreOptions
    );
    recordDeploymentAuditEvent(
      context.canonicalProjectRoot,
      {
        eventId: `audit-${crypto.randomUUID()}`,
        eventType: "DEPLOYMENT_SUCCESS",
        timestamp: new Date().toISOString(),
        provider: "vercel",
        environment: request.target,
        intentId: request.intentId,
        remoteDeploymentId,
        summary: `Successfully deployed to Vercel (${request.target}) at ${finalUrl}`
      },
      context.stateStoreOptions
    );
    clearActivePreTriggerIntent(context.canonicalProjectRoot, context.stateStoreOptions);

    return {
      remoteDeploymentId,
      deploymentUrl: finalUrl,
      target: request.target,
      status: "READY",
      durationMs: Date.now() - startTime,
      verifiedIdentity: {
        intentId: request.intentId,
        requestFingerprint: canonicalRequestFingerprint,
        projectId,
        commitSha: request.commitSha,
        target: request.target,
        repoId
      }
    };
  }

  /**
   * Verifies health of a deployment URL using SSRF-pinned HTTPS connection.
   */
  public async verify(url: string, context: ProviderContext): Promise<VerificationResult> {
    if (context.dryRun) {
      return {
        verified: true,
        finalUrl: url,
        statusCode: 200,
        durationMs: 50,
        redirectCount: 0
      };
    }

    return await executePinnedHealthCheck(url, {
      customDnsLookup: this.dnsLookupOverride,
      allowedProviderSuffix: "vercel"
    });
  }

  /**
   * Cancels an in-flight deployment on Vercel.
   */
  public async cancel(deploymentId: string, context: ProviderContext): Promise<CancellationResult> {
    if (context.dryRun) {
      return { cancelled: true, remoteDeploymentId: deploymentId };
    }

    const client = this.createClient(context);
    const result = await client.cancelDeployment(deploymentId, { signal: context.signal });
    return {
      cancelled: result.readyState === "CANCELED",
      remoteDeploymentId: deploymentId
    };
  }

  /**
   * Restores an existing deployment by re-assigning its production domain alias.
   */
  public async rollback(request: RollbackRequest, context: ProviderContext): Promise<RollbackResult> {
    const startTime = Date.now();

    if (context.dryRun) {
      return {
        targetDeploymentId: request.targetDeploymentId,
        restoredDomain: request.targetDomain || "my-app.vercel.app",
        aliasUid: "al_dryrun_simulated",
        status: "READY",
        durationMs: 50
      };
    }

    const client = this.createClient(context);

    // 1. Pre-validate target deployment existence and readiness
    const targetDeployment = await client.getDeployment(request.targetDeploymentId, { signal: context.signal });
    if (targetDeployment.readyState !== "READY") {
      throw new ProviderError(
        "PROVIDER_CONFIG_INVALID",
        `Cannot rollback to deployment '${request.targetDeploymentId}' because its status is '${targetDeployment.readyState}' (expected 'READY').`,
        { targetDeploymentId: request.targetDeploymentId, readyState: targetDeployment.readyState },
        "Select a verified, successfully completed deployment for rollback.",
        "vercel"
      );
    }

    // 2. Assign production alias to target deployment
    const targetDomain = request.targetDomain || targetDeployment.url;
    validateHostname(targetDomain);

    const aliasResult = await client.assignAlias(request.targetDeploymentId, targetDomain, { signal: context.signal });

    // 3. Post-rollback health verification on the restored domain
    const restoredUrl = `https://${aliasResult.alias}`;
    let verifyError: unknown;
    try {
      await this.verify(restoredUrl, context);
    } catch (err: unknown) {
      verifyError = err;
    }

    if (verifyError) {
      saveDeploymentRecord(
        context.canonicalProjectRoot,
        {
          schemaVersion: "1.0",
          provider: "vercel",
          environment: "production",
          remoteDeploymentId: request.targetDeploymentId,
          deploymentUrl: restoredUrl,
          state: "FAILED",
          intentId: `rollback-${request.targetDeploymentId}`,
          requestFingerprint: `rollback-fingerprint-${request.targetDeploymentId}`,
          deployedAt: new Date().toISOString(),
          verificationResult: {
            status: "unhealthy",
            verifiedAt: new Date().toISOString(),
            error: verifyError instanceof Error ? verifyError.message : String(verifyError)
          },
          failureReason: `Rollback alias assigned to '${aliasResult.alias}', but post-rollback health verification failed: ${verifyError instanceof Error ? verifyError.message : String(verifyError)}`
        },
        context.stateStoreOptions
      );

      recordDeploymentAuditEvent(
        context.canonicalProjectRoot,
        {
          eventId: `audit-${crypto.randomUUID()}`,
          eventType: "ROLLBACK_FAILED",
          timestamp: new Date().toISOString(),
          provider: "vercel",
          environment: "production",
          remoteDeploymentId: request.targetDeploymentId,
          summary: `Rollback to deployment '${request.targetDeploymentId}' at domain '${aliasResult.alias}' failed health verification: ${verifyError instanceof Error ? verifyError.message : String(verifyError)}`
        },
        context.stateStoreOptions
      );

      throw verifyError;
    }

    saveDeploymentRecord(
      context.canonicalProjectRoot,
      {
        schemaVersion: "1.0",
        provider: "vercel",
        environment: "production",
        remoteDeploymentId: request.targetDeploymentId,
        deploymentUrl: restoredUrl,
        state: "READY",
        intentId: `rollback-${request.targetDeploymentId}`,
        requestFingerprint: `rollback-fingerprint-${request.targetDeploymentId}`,
        deployedAt: new Date().toISOString(),
        verificationResult: {
          status: "healthy",
          httpStatusCode: 200,
          verifiedAt: new Date().toISOString()
        }
      },
      context.stateStoreOptions
    );

    recordDeploymentAuditEvent(
      context.canonicalProjectRoot,
      {
        eventId: `audit-${crypto.randomUUID()}`,
        eventType: "ROLLBACK_SUCCESS",
        timestamp: new Date().toISOString(),
        provider: "vercel",
        environment: "production",
        remoteDeploymentId: request.targetDeploymentId,
        summary: `Successfully rolled back to deployment '${request.targetDeploymentId}' at domain ${aliasResult.alias}`
      },
      context.stateStoreOptions
    );

    return {
      targetDeploymentId: request.targetDeploymentId,
      restoredDomain: aliasResult.alias,
      aliasUid: aliasResult.uid,
      status: "READY",
      durationMs: Date.now() - startTime
    };
  }

  /**
   * Queries status and metadata for a specific deployment.
   */
  public async status(deploymentId: string, context: ProviderContext): Promise<StatusResult> {
    if (context.dryRun) {
      return {
        remoteDeploymentId: deploymentId,
        status: "READY",
        deploymentUrl: "https://my-app.vercel.app"
      };
    }

    const client = this.createClient(context);
    const result = await client.getDeployment(deploymentId, { signal: context.signal });
    return {
      remoteDeploymentId: deploymentId,
      status: mapVercelReadyStateToStatus(result.readyState),
      deploymentUrl: result.url.startsWith("http") ? result.url : `https://${result.url}`,
      readyState: result.readyState,
      error: result.errorMessage
    };
  }

  public createClient(context?: Partial<ProviderContext>): VercelRestClient {
    const env = context?.environment || process.env;
    const token = env["VERCEL_TOKEN"];
    const orgId = env["VERCEL_ORG_ID"];
    const projectId = env["VERCEL_PROJECT_ID"];

    if (!token || token.trim().length === 0) {
      if (env["VERCEL_OIDC_TOKEN"] && env["VERCEL_OIDC_TOKEN"].trim().length > 0) {
        throw new ProviderError(
          "PROVIDER_CREDENTIALS_MISSING",
          "Found VERCEL_OIDC_TOKEN in environment, but Vercel REST API requires a permanent API token (VERCEL_TOKEN). VERCEL_OIDC_TOKEN is a short-lived OIDC exchange token generated for Vercel CLI and cannot be used for direct REST API calls.",
          { hasOidcToken: true, missingCredential: "VERCEL_TOKEN" },
          "Create a personal or team access token in Vercel Dashboard (Settings -> Tokens) and set the VERCEL_TOKEN environment variable.",
          "vercel"
        );
      }
      throw new ProviderError(
        "PROVIDER_CREDENTIALS_MISSING",
        "VERCEL_TOKEN is required to communicate with Vercel API.",
        { missingCredential: "VERCEL_TOKEN" },
        "Set VERCEL_TOKEN in the environment.",
        "vercel"
      );
    }

    return new VercelRestClient({
      token: token.trim(),
      teamId: orgId,
      projectId,
      transport: this.transportOverride,
      logger: context?.logger,
      customSecrets: context?.customSecrets
    });
  }

  private getProjectId(context: ProviderContext): string {
    const env = context.environment || process.env;
    const id = env["VERCEL_PROJECT_ID"];
    if (!id || id.trim().length === 0) {
      throw new ProviderError(
        "PROVIDER_CONFIG_INVALID",
        "VERCEL_PROJECT_ID is required to identify the Vercel project.",
        {},
        "Set VERCEL_PROJECT_ID in the environment.",
        "vercel"
      );
    }
    return id.trim();
  }

  private async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0 || signal?.aborted) return;
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | null = null;
      const onAbort = () => {
        if (timer) clearTimeout(timer);
        resolve();
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      timer = setTimeout(() => {
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
        resolve();
      }, ms);
    });
  }
}
