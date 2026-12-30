import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ProviderError,
  type DeployApprovalToken,
  type DeployRequest,
  type PreTriggerIntent,
  type RollbackApprovalToken
} from "@launchflow/core";
import {
  clearActivePreTriggerIntent,
  getActivePreTriggerIntent,
  getLatestDeploymentRecord,
  issueDeployApprovalToken,
  issueRollbackApprovalToken,
  listDeploymentAuditEvents,
  MockHttpTransport,
  registerDefaultWebProvider,
  saveActivePreTriggerIntent,
  VercelDeploymentProvider
} from "@launchflow/providers";
import { runCli } from "../apps/cli/src/index.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

describe("Phase 6.2 — Milestone 4: Vercel CLI Integration & End-to-End Workflow", () => {
  let tempDir: string;
  let mockTransport: MockHttpTransport;
  let provider: VercelDeploymentProvider;

  const mockToken = "mock_vercel_pat_secret_999";
  const mockProjectId = "prj_mock_cli_123";
  const mockOrgId = "team_mock_cli_123";

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-vercel-cli-"));
    mockTransport = new MockHttpTransport();

    provider = new VercelDeploymentProvider({
      transport: mockTransport,
      dnsLookup: async () => [{ address: "76.76.21.21", family: 4 }],
      pollingIntervalMs: 5
    });

    // Default mock health check: healthy HTTP 200
    provider.verify = async (url: string) => ({
      verified: true,
      finalUrl: url,
      statusCode: 200,
      durationMs: 25,
      redirectCount: 0
    });

    // Default mock project metadata with connected GitHub repository link
    mockTransport.onGet(`/v9/projects/${mockProjectId}`, () => ({
      statusCode: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: mockProjectId,
        name: "test-web-app",
        link: {
          type: "github",
          repo: "test-web-app",
          repoId: 1448691567,
          org: "test-org"
        }
      })
    }));

    // Register into global provider registry
    registerDefaultWebProvider(provider);

    // Set process environment
    process.env["VERCEL_TOKEN"] = mockToken;
    process.env["VERCEL_PROJECT_ID"] = mockProjectId;
    process.env["VERCEL_ORG_ID"] = mockOrgId;
    process.env["LAUNCHFLOW_STATE_DIR"] = tempDir;

    // Create minimal valid workspace
    fs.writeFileSync(
      path.join(tempDir, "package.json"),
      JSON.stringify(
        {
          name: "test-web-app",
          version: "1.0.0"
        },
        null,
        2
      )
    );

    fs.writeFileSync(
      path.join(tempDir, "launchflow.yml"),
      `
name: test-web-app
project:
  type: web
  framework: nextjs
  packageManager: pnpm
triggers:
  ci: [push]
  web:
    branches: [main]
web:
  enabled: true
  provider: vercel
  targetDirectory: .
  build:
    command: null
    output: null
`.trim()
    );
  });

  afterEach(() => {
    delete process.env["VERCEL_TOKEN"];
    delete process.env["VERCEL_PROJECT_ID"];
    delete process.env["VERCEL_ORG_ID"];
    delete process.env["LAUNCHFLOW_STATE_DIR"];

    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  /* --------------------------------------------------------------------------
   * 1. Dry Run Execution
   * ------------------------------------------------------------------------ */
  describe("Dry Run Simulation", () => {
    it("runs `launchflow run web --dry-run` cleanly with zero external API calls", async () => {
      const outcome = await runCli(["run", "web", "--dry-run"], { cwd: tempDir });

      expect(outcome.exitCode).toBe(0);
      expect(outcome.stdout).toContain("[dry-run]");
      expect(outcome.stdout).toContain("Simulated Vercel deployment");
      expect(mockTransport.getRecordedRequests()).toHaveLength(0); // Zero network calls
    });
  });

  /* --------------------------------------------------------------------------
   * 2. Preview Deployment & Approval
   * ------------------------------------------------------------------------ */
  describe("Preview Deployment & Approval", () => {
    it("executes preview deployment with --approve-deploy flag and records status", async () => {
      mockTransport.onPost("/v13/deployments", (req) => {
        const payload = JSON.parse(req.body || "{}");
        return {
          statusCode: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "dpl_cli_preview_1",
            url: "https://test-web-app-git-main.vercel.app",
            readyState: "READY",
            target: "preview",
            meta: payload.meta
          })
        };
      });

      mockTransport.onGet("/v13/deployments/dpl_cli_preview_1", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "dpl_cli_preview_1",
          url: "https://test-web-app-git-main.vercel.app",
          readyState: "READY",
          target: "preview"
        })
      }));

      const outcome = await runCli(
        ["run", "web", "--approve-deploy", "--approve-process"],
        { cwd: tempDir }
      );

      expect(outcome.exitCode).toBe(0);
      expect(outcome.stdout).toContain("LaunchFlow Deployment Approval Granted");
      expect(outcome.stdout).toContain("Target Environment : preview");

      // Verify deployment record was saved
      const latest = getLatestDeploymentRecord(tempDir);
      expect(latest).toBeDefined();
      expect(latest?.remoteDeploymentId).toBe("dpl_cli_preview_1");
      expect(latest?.environment).toBe("preview");
      expect(latest?.state).toBe("READY");
      expect(latest?.verificationResult?.status).toBe("healthy");
    });
  });

  /* --------------------------------------------------------------------------
   * 3. Production Deployment & Approval Enforcement
   * ------------------------------------------------------------------------ */
  describe("Production Deployment & Approval Enforcement", () => {
    it("blocks production deployment when no approval token is provided", async () => {
      const outcome = await runCli(["run", "web", "--production", "--approve-process"], {
        cwd: tempDir
      });

      expect(outcome.exitCode).toBe(1);
      expect(outcome.stderr).toContain("DEPLOYMENT_APPROVAL_REQUIRED");
      expect(outcome.stderr).toContain("Production deployment requires an explicit cryptographically signed DeployApprovalToken");
      expect(mockTransport.getRecordedRequests()).toHaveLength(0);
    });

    it("executes production deployment when a signed DeployApprovalToken is provided via --approval-token", async () => {
      const token = issueDeployApprovalToken(
        {
          workspaceId: path.basename(tempDir).toLowerCase(),
          canonicalProjectRoot: tempDir,
          canonicalWorkingDir: tempDir,
          provider: "vercel",
          environment: "production",
          configHash: "0".repeat(64),
          planHash: "0".repeat(64),
          targetBranch: "main",
          commitSha: "0".repeat(40),
          artifactHash: "0".repeat(64)
        },
        { stateRootDir: tempDir }
      );

      const tokenFile = path.join(tempDir, "deploy-token.json");
      fs.writeFileSync(tokenFile, JSON.stringify(token, null, 2));

      mockTransport.onPost("/v13/deployments", (req) => {
        const payload = JSON.parse(req.body || "{}");
        return {
          statusCode: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "dpl_cli_prod_1",
            url: "https://test-web-app.vercel.app",
            readyState: "READY",
            target: "production",
            meta: payload.meta
          })
        };
      });

      mockTransport.onGet("/v13/deployments/dpl_cli_prod_1", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "dpl_cli_prod_1",
          url: "https://test-web-app.vercel.app",
          readyState: "READY",
          target: "production"
        })
      }));

      const outcome = await runCli(
        [
          "run",
          "web",
          "--production",
          "--approval-token",
          tokenFile,
          "--approve-process",
          "--state-dir",
          tempDir
        ],
        { cwd: tempDir, stateDir: tempDir }
      );

      expect(outcome.exitCode).toBe(0);

      // Verify deployment record in state dir
      const latest = getLatestDeploymentRecord(tempDir, { stateRootDir: tempDir });
      expect(latest).toBeDefined();
      expect(latest?.remoteDeploymentId).toBe("dpl_cli_prod_1");
      expect(latest?.environment).toBe("production");
      expect(latest?.state).toBe("READY");

      // Verify token was consumed and cannot be replayed
      const replayOutcome = await runCli(
        [
          "run",
          "web",
          "--production",
          "--approval-token",
          tokenFile,
          "--approve-process",
          "--state-dir",
          tempDir
        ],
        { cwd: tempDir, stateDir: tempDir }
      );

      expect(replayOutcome.exitCode).toBe(1);
      expect(replayOutcome.stderr).toContain("DEPLOYMENT_APPROVAL_ALREADY_CONSUMED");
    });

    it("rejects tampered or forged approval token", async () => {
      const token = issueDeployApprovalToken(
        {
          workspaceId: path.basename(tempDir).toLowerCase(),
          canonicalProjectRoot: tempDir,
          canonicalWorkingDir: tempDir,
          provider: "vercel",
          environment: "production",
          configHash: "0".repeat(64),
          planHash: "0".repeat(64),
          targetBranch: "main",
          commitSha: "0".repeat(40),
          artifactHash: "0".repeat(64)
        },
        { stateRootDir: tempDir }
      );

      const tamperedToken: DeployApprovalToken = {
        ...token,
        targetBranch: "malicious-branch"
      };

      const outcome = await runCli(
        [
          "run",
          "web",
          "--production",
          "--approval-token",
          JSON.stringify(tamperedToken),
          "--approve-process",
          "--state-dir",
          tempDir
        ],
        { cwd: tempDir, stateDir: tempDir }
      );

      expect(outcome.exitCode).toBe(1);
      expect(outcome.stderr).toContain("DEPLOYMENT_APPROVAL_INVALIDATED");
      expect(outcome.stderr).toContain("signature is invalid or tampered with");
    });
  });

  /* --------------------------------------------------------------------------
   * 4. Health Check Verification Failures
   * ------------------------------------------------------------------------ */
  describe("Health Check Verification", () => {
    it("handles failed health verification by recording unhealthy state and throwing HEALTH_CHECK_FAILED", async () => {
      // Simulate failed health check on deployment URL
      provider.verify = async () => ({
        verified: false,
        finalUrl: "https://test-web-app-unhealthy.vercel.app",
        statusCode: 502,
        durationMs: 30,
        redirectCount: 0,
        error: "HTTP 502 Bad Gateway"
      });

      mockTransport.onPost("/v13/deployments", (req) => {
        const payload = JSON.parse(req.body || "{}");
        return {
          statusCode: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "dpl_cli_unhealthy",
            url: "https://test-web-app-unhealthy.vercel.app",
            readyState: "READY",
            target: "preview",
            meta: payload.meta
          })
        };
      });

      mockTransport.onGet("/v13/deployments/dpl_cli_unhealthy", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "dpl_cli_unhealthy",
          url: "https://test-web-app-unhealthy.vercel.app",
          readyState: "READY",
          target: "preview"
        })
      }));

      const outcome = await runCli(
        ["run", "web", "--approve-deploy", "--approve-process"],
        { cwd: tempDir }
      );

      expect(outcome.exitCode).toBe(1);
      expect(outcome.stderr).toContain("HEALTH_CHECK_FAILED");
      expect(outcome.stderr).toContain("HTTP 502 Bad Gateway");

      const latest = getLatestDeploymentRecord(tempDir);
      expect(latest).toBeDefined();
      expect(latest?.verificationResult?.status).toBe("unhealthy");
      expect(latest?.verificationResult?.httpStatusCode).toBe(502);
    });
  });

  /* --------------------------------------------------------------------------
   * 5. Explicit Rollback
   * ------------------------------------------------------------------------ */
  describe("Explicit Rollback Commands", () => {
    it("simulates rollback in --dry-run mode without external requests", async () => {
      const outcome = await runCli(
        ["rollback", "web", "--target-deployment", "dpl_target_sim", "--dry-run"],
        { cwd: tempDir }
      );

      expect(outcome.exitCode).toBe(0);
      expect(outcome.stdout).toContain("[dry-run] Simulated rollback to deployment 'dpl_target_sim'");
      expect(mockTransport.getRecordedRequests()).toHaveLength(0);
    });

    it("requires approval token or --approve flag for rollback", async () => {
      const outcome = await runCli(
        ["rollback", "web", "--target-deployment", "dpl_target_prod"],
        { cwd: tempDir }
      );

      expect(outcome.exitCode).toBe(1);
      expect(outcome.stderr).toContain("DEPLOYMENT_APPROVAL_REQUIRED");
      expect(outcome.stderr).toContain("requires an explicit RollbackApprovalToken or --approve flag");
    });

    it("executes verified rollback with --approve flag and restores domain alias", async () => {
      mockTransport.onGet("/v13/deployments/dpl_target_prod", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "dpl_target_prod",
          url: "my-app-prev.vercel.app",
          readyState: "READY"
        })
      }));

      mockTransport.onPost("/v2/deployments/dpl_target_prod/aliases", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          uid: "alias_restored_1",
          alias: "my-app.vercel.app",
          created: "2026-11-06T12:00:00Z"
        })
      }));

      const outcome = await runCli(
        [
          "rollback",
          "web",
          "--target-deployment",
          "dpl_target_prod",
          "--approve",
          "--state-dir",
          tempDir
        ],
        { cwd: tempDir, stateDir: tempDir }
      );

      expect(outcome.exitCode).toBe(0);
      expect(outcome.stdout).toContain("Rollback succeeded: restored production alias 'my-app.vercel.app'");

      // Verify audit history event was recorded
      const audits = listDeploymentAuditEvents(tempDir, { stateRootDir: tempDir });
      const rollbackAudit = audits.find((a) => a.eventType === "ROLLBACK_SUCCESS");
      expect(rollbackAudit).toBeDefined();
      expect(rollbackAudit?.remoteDeploymentId).toBe("dpl_target_prod");
    });
  });

  /* --------------------------------------------------------------------------
   * 6. Status and History Display
   * ------------------------------------------------------------------------ */
  describe("Status and History", () => {
    it("displays deployment metadata in `launchflow status` without leaking secrets", async () => {
      // Mock active deployment in state
      mockTransport.onPost("/v13/deployments", (req) => {
        const payload = JSON.parse(req.body || "{}");
        return {
          statusCode: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "dpl_status_check",
            url: "https://status-check.vercel.app",
            readyState: "READY",
            target: "preview",
            meta: payload.meta
          })
        };
      });

      mockTransport.onGet("/v13/deployments/dpl_status_check", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "dpl_status_check",
          url: "https://status-check.vercel.app",
          readyState: "READY",
          target: "preview"
        })
      }));

      await runCli(["run", "web", "--approve-deploy", "--approve-process"], {
        cwd: tempDir
      });

      const outcome = await runCli(["status"], { cwd: tempDir });
      expect(outcome.exitCode).toBe(0);
      expect(outcome.stdout).toContain("Web Deployment     : VERCEL (preview) — state: READY");
      expect(outcome.stdout).toContain("Deployment ID    : dpl_status_check");
      expect(outcome.stdout).toContain("Deployment URL   : https://status-check.vercel.app");
      expect(outcome.stdout).toContain("Health Check     : healthy (HTTP 200)");

      // Zero secrets leaked
      expect(outcome.stdout).not.toContain(mockToken);
    });

    it("displays structured deployment JSON in `launchflow status --json`", async () => {
      const outcome = await runCli(["status", "--json"], { cwd: tempDir });
      expect(outcome.exitCode).toBe(0);
      const parsed = JSON.parse(outcome.stdout);
      expect(parsed).toHaveProperty("workspace");
      expect(parsed).toHaveProperty("deployment");
      expect(parsed).toHaveProperty("activeIntent");
    });
  });

  /* --------------------------------------------------------------------------
   * 7. Recovery & Reconciliation (Attach, Abort, Force-Abandon, Resume)
   * ------------------------------------------------------------------------ */
  describe("Recovery and Reconciliation", () => {
    const mockIntent: PreTriggerIntent = {
      intentId: "intent-recon-42",
      requestFingerprint: "fingerprint-recon-42",
      projectId: mockProjectId,
      targetBranch: "main",
      commitSha: "a".repeat(40),
      targetEnvironment: "preview",
      timestamp: new Date().toISOString(),
      status: "PRE_TRIGGER_INTENT"
    };

    it("safely attaches verified remote deployment via `--reconcile-attach`", async () => {
      // Simulate active intent persisted on disk
      saveActivePreTriggerIntent(tempDir, mockIntent, { stateRootDir: tempDir });

      // Mock Vercel response with matching 5 identity points
      mockTransport.onGet("/v13/deployments/dpl_remote_match", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "dpl_remote_match",
          url: "https://reconciled-app.vercel.app",
          readyState: "READY",
          target: "preview",
          meta: {
            launchflowIntentId: mockIntent.intentId,
            launchflowRequestFingerprint: mockIntent.requestFingerprint,
            githubCommitSha: mockIntent.commitSha
          }
        })
      }));

      const outcome = await runCli(
        ["run", "web", "--reconcile-attach", "dpl_remote_match", "--state-dir", tempDir],
        { cwd: tempDir, stateDir: tempDir }
      );

      expect(outcome.exitCode).toBe(0);
      expect(outcome.stdout).toContain("Reconciliation successful: attached verified remote deployment 'dpl_remote_match'");

      // Active intent must be cleared
      expect(getActivePreTriggerIntent(tempDir, { stateRootDir: tempDir })).toBeNull();

      // Deployment record must be updated
      const latest = getLatestDeploymentRecord(tempDir, { stateRootDir: tempDir });
      expect(latest?.remoteDeploymentId).toBe("dpl_remote_match");
      expect(latest?.state).toBe("READY");
    });

    it("rejects `--reconcile-attach` when remote identity does not match active intent", async () => {
      saveActivePreTriggerIntent(tempDir, mockIntent, { stateRootDir: tempDir });

      // Mock Vercel response with mismatched intentId
      mockTransport.onGet("/v13/deployments/dpl_mismatched", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "dpl_mismatched",
          url: "https://mismatched.vercel.app",
          readyState: "READY",
          target: "preview",
          meta: {
            launchflowIntentId: "intent-different",
            launchflowRequestFingerprint: "fingerprint-different"
          }
        })
      }));

      const outcome = await runCli(
        ["run", "web", "--reconcile-attach", "dpl_mismatched", "--state-dir", tempDir],
        { cwd: tempDir, stateDir: tempDir }
      );

      expect(outcome.exitCode).toBe(1);
      expect(outcome.stderr).toContain("REMOTE_DEPLOYMENT_IDENTITY_MISMATCH");

      // Active intent must remain retained to prevent accidental overwrite
      expect(getActivePreTriggerIntent(tempDir, { stateRootDir: tempDir })).toBeDefined();
    });

    it("safely aborts unresolved intent via `--reconcile-abort` after confirming remote absence", async () => {
      saveActivePreTriggerIntent(tempDir, mockIntent, { stateRootDir: tempDir });

      // Mock zero matching deployments on Vercel
      mockTransport.onGet("/v6/deployments", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          deployments: [],
          pagination: { count: 0, next: null, prev: null }
        })
      }));

      const outcome = await runCli(["run", "web", "--reconcile-abort", "--state-dir", tempDir], {
        cwd: tempDir,
        stateDir: tempDir
      });

      expect(outcome.exitCode).toBe(0);
      expect(outcome.stdout).toContain("Reconciliation abort successful: confirmed remote absence on Vercel");
      expect(getActivePreTriggerIntent(tempDir, { stateRootDir: tempDir })).toBeNull();
    });

    it("blocks `--reconcile-abort` when a remote deployment actually exists on Vercel", async () => {
      saveActivePreTriggerIntent(tempDir, mockIntent, { stateRootDir: tempDir });

      // Mock remote deployment found for intent
      mockTransport.onGet("/v6/deployments", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          deployments: [
            {
              id: "dpl_exists_on_remote",
              url: "exists.vercel.app",
              readyState: "READY",
              meta: { launchflowIntentId: mockIntent.intentId }
            }
          ],
          pagination: { count: 1, next: null, prev: null }
        })
      }));

      const outcome = await runCli(["run", "web", "--reconcile-abort", "--state-dir", tempDir], {
        cwd: tempDir,
        stateDir: tempDir
      });

      expect(outcome.exitCode).toBe(1);
      expect(outcome.stderr).toContain("REMOTE_DEPLOYMENT_RECONCILIATION_REQUIRED");
      expect(outcome.stderr).toContain("Remote deployment 'dpl_exists_on_remote' exists");
      expect(getActivePreTriggerIntent(tempDir, { stateRootDir: tempDir })).toBeDefined();
    });

    it("requires explicit `--confirm-dangerous-abandon` when executing `--force-abandon-intent`", async () => {
      saveActivePreTriggerIntent(tempDir, mockIntent, { stateRootDir: tempDir });

      const missingFlagOutcome = await runCli(
        ["run", "web", "--force-abandon-intent", "--state-dir", tempDir],
        { cwd: tempDir, stateDir: tempDir }
      );

      expect(missingFlagOutcome.exitCode).toBe(1);
      expect(missingFlagOutcome.stderr).toContain("Dangerous operation rejected");
      expect(missingFlagOutcome.stderr).toContain("--confirm-dangerous-abandon");
      expect(getActivePreTriggerIntent(tempDir, { stateRootDir: tempDir })).toBeDefined();

      // Now pass both flags
      const confirmedOutcome = await runCli(
        [
          "run",
          "web",
          "--force-abandon-intent",
          "--confirm-dangerous-abandon",
          "--state-dir",
          tempDir
        ],
        { cwd: tempDir, stateDir: tempDir }
      );

      expect(confirmedOutcome.exitCode).toBe(0);
      expect(confirmedOutcome.stdout + confirmedOutcome.stderr).toContain("[DANGEROUS OPERATION]");
      expect(confirmedOutcome.stdout + confirmedOutcome.stderr).toContain(
        "WARNING: A remote Vercel deployment may remain active"
      );
      expect(getActivePreTriggerIntent(tempDir, { stateRootDir: tempDir })).toBeNull();

      // Audit event must be recorded
      const audits = listDeploymentAuditEvents(tempDir, { stateRootDir: tempDir });
      expect(audits.some((a) => a.eventType === "INTENT_FORCE_ABANDONED")).toBe(true);
    });

    it("resumes safely after interrupted execution, reconciling matching deployment on resume", async () => {
      saveActivePreTriggerIntent(tempDir, mockIntent, { stateRootDir: tempDir });

      // Mock listDeployments matching the intent
      mockTransport.onGet("/v6/deployments", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          deployments: [
            {
              id: "dpl_resumed_ok",
              url: "resumed.vercel.app",
              readyState: "READY",
              target: "preview",
              meta: {
                launchflowIntentId: mockIntent.intentId,
                launchflowRequestFingerprint: mockIntent.requestFingerprint,
                githubCommitSha: mockIntent.commitSha
              }
            }
          ],
          pagination: { count: 1, next: null, prev: null }
        })
      }));

      const outcome = await runCli(
        ["run", "web", "--resume", "--approve-process", "--state-dir", tempDir],
        { cwd: tempDir, stateDir: tempDir }
      );

      expect(outcome.exitCode).toBe(0);
      expect(getActivePreTriggerIntent(tempDir, { stateRootDir: tempDir })).toBeNull();
      const latest = getLatestDeploymentRecord(tempDir, { stateRootDir: tempDir });
      expect(latest?.remoteDeploymentId).toBe("dpl_resumed_ok");
    });
  });

  /* --------------------------------------------------------------------------
   * 8. Android Pipeline Isolation
   * ------------------------------------------------------------------------ */
  describe("Android Pipeline Isolation", () => {
    it("preserves strict Android gating and does not invoke web provider during android runs", async () => {
      // Reconfigure launchflow.yml with enabled android
      fs.writeFileSync(
        path.join(tempDir, "launchflow.yml"),
        `
name: test-web-app
project:
  type: android
  framework: expo
  packageManager: pnpm
triggers:
  ci: [push]
  android:
    manual: true
android:
  enabled: true
  provider: eas
  platform: android
  targetDirectory: .
  profile: production
  artifact: apk
`.trim()
      );

      const outcome = await runCli(["run", "android", "--dry-run"], { cwd: tempDir });
      expect(outcome.exitCode).toBe(0);
      expect(outcome.stdout).toContain("Android pipeline");
      expect(mockTransport.getRecordedRequests()).toHaveLength(0);
    });
  });
});
