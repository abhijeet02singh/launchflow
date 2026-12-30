import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execSync } from "node:child_process";
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import {
  ProviderError,
  type DeployRequest,
  type PreTriggerIntent
} from "@launchflow/core";
import {
  MockHttpTransport,
  VercelDeploymentProvider,
  VercelRestClient,
  executeReconcileAbort,
  executeReconcileAttach,
  executeForceAbandon,
  reconcileVercelDeploymentIntent,
  reconcileAbortVercelDeployment,
  reconcileAttachVercelDeployment,
  resolveDeploymentsDir,
  saveActivePreTriggerIntent,
  getActivePreTriggerIntent,
  clearActivePreTriggerIntent,
  saveDeploymentRecord,
  getLatestDeploymentRecord,
  recordDeploymentAuditEvent,
  listDeploymentAuditEvents,
  isDefinitiveRejection
} from "@launchflow/providers";
import { createLogger } from "@launchflow/logger";
import { executeRunCommand, executeStatusCommand } from "../apps/cli/src/commands/lifecycle-commands.js";

describe("Phase 0 — Stabilization & Provider Hardening", () => {
  let tempDir: string;
  let customStateDir: string;
  let mockTransport: MockHttpTransport;
  const mockToken = "vcp_mock_secret_token_abcdef123456";
  const mockProjectId = "prj_mock_stabilization_123";
  const mockOrgId = "team_mock_stabilization_123";

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-p0-test-"));
    customStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-p0-custom-state-"));
    mockTransport = new MockHttpTransport();
    process.env["LAUNCHFLOW_STATE_DIR"] = customStateDir;
  });

  afterEach(() => {
    delete process.env["LAUNCHFLOW_STATE_DIR"];
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
    try {
      fs.rmSync(customStateDir, { recursive: true, force: true });
    } catch {}
  });

  function setupMockGitRepo(dir: string, originUrl = "https://github.com/my-org/my-app.git"): void {
    execSync("git init", { cwd: dir, stdio: "ignore" });
    execSync(`git remote add origin ${originUrl}`, { cwd: dir, stdio: "ignore" });
  }

  function mockProjectEndpoint(repoId = 1448691567, repoName = "my-app", org = "my-org"): void {
    mockTransport.onGet(`/v9/projects/${mockProjectId}`, () => ({
      statusCode: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: mockProjectId,
        name: repoName,
        link: {
          type: "github",
          repo: repoName,
          repoId,
          org
        }
      })
    }));
  }

  // =========================================================================
  // TASK 1: Unified Deployment State Directory
  // =========================================================================
  describe("Task 1: Unified Deployment State Directory", () => {
    it("resolves default state directory without creating it when ensureExists is false", () => {
      const resolved = resolveDeploymentsDir(tempDir, undefined, false);
      expect(resolved).toContain("deployments");
      expect(fs.existsSync(resolved)).toBe(false);
    });

    it("creates default state directory when ensureExists is true", () => {
      const resolved = resolveDeploymentsDir(tempDir, undefined, true);
      expect(fs.existsSync(resolved)).toBe(true);
    });

    it("respects custom stateRootDir and creates directory only when requested", () => {
      const stateOptions = { stateRootDir: customStateDir };
      const resolved = resolveDeploymentsDir(tempDir, stateOptions, false);
      expect(resolved.startsWith(customStateDir)).toBe(true);
      expect(fs.existsSync(resolved)).toBe(false);

      const created = resolveDeploymentsDir(tempDir, stateOptions, true);
      expect(fs.existsSync(created)).toBe(true);
    });

    it("respects useProjectLocalState and stores deployments in <project>/.launchflow/deployments", () => {
      const localOptions = { useProjectLocalState: true };
      const resolved = resolveDeploymentsDir(tempDir, localOptions, false);
      const expectedPath = path.join(tempDir, ".launchflow", "deployments");
      expect(path.resolve(resolved)).toBe(path.resolve(expectedPath));
      expect(fs.existsSync(resolved)).toBe(false);

      const created = resolveDeploymentsDir(tempDir, localOptions, true);
      expect(path.resolve(created)).toBe(path.resolve(expectedPath));
      expect(fs.existsSync(created)).toBe(true);
    });

    it("consistently saves, reads, and clears deployment state across --local-state", () => {
      const localOptions = { useProjectLocalState: true };
      const intent: PreTriggerIntent = {
        schemaVersion: "1.0",
        intentId: "intent-local-1",
        requestFingerprint: "fp-local-1",
        projectId: mockProjectId,
        targetBranch: "main",
        commitSha: "a".repeat(40),
        targetEnvironment: "preview",
        timestamp: new Date().toISOString(),
        status: "PRE_TRIGGER_INTENT"
      };

      saveActivePreTriggerIntent(tempDir, intent, localOptions);
      const active = getActivePreTriggerIntent(tempDir, localOptions);
      expect(active).not.toBeNull();
      expect(active?.intentId).toBe("intent-local-1");

      const expectedFile = path.join(tempDir, ".launchflow", "deployments", "active-web-intent.json");
      expect(fs.existsSync(expectedFile)).toBe(true);

      const userLevelActive = getActivePreTriggerIntent(tempDir, { stateRootDir: customStateDir });
      expect(userLevelActive).toBeNull();

      clearActivePreTriggerIntent(tempDir, localOptions);
      expect(getActivePreTriggerIntent(tempDir, localOptions)).toBeNull();
      expect(fs.existsSync(expectedFile)).toBe(false);
    });

    it("records and lists deployment audit events with custom stateRootDir and --local-state", () => {
      const localOptions = { useProjectLocalState: true };
      recordDeploymentAuditEvent(
        tempDir,
        {
          schemaVersion: "1.0",
          eventId: "evt-local-1",
          timestamp: new Date().toISOString(),
          eventType: "INTENT_CREATED",
          provider: "vercel",
          environment: "preview",
          intentId: "intent-audit-1"
        },
        localOptions
      );

      const events = listDeploymentAuditEvents(tempDir, localOptions);
      expect(events).toHaveLength(1);
      expect(events[0]?.eventId).toBe("evt-local-1");

      const localLog = path.join(tempDir, ".launchflow", "deployments", "audit-events.json");
      expect(fs.existsSync(localLog)).toBe(true);
    });
  });

  // =========================================================================
  // TASK 2: Safe Vercel Pre-Trigger Intent Lifecycle & Rejection Classification
  // =========================================================================
  describe("Task 2: Safe Vercel Pre-Trigger Intent Lifecycle & Rejection Classification", () => {
    it("strictly whitelists definitive rejections (400, 401, 403, 404, 422) and classifies 408, 409, 429 as uncertain", () => {
      // Definitive rejections: Vercel semantics prove NO deployment was created
      expect(isDefinitiveRejection({ details: { statusCode: 400 } })).toBe(true);
      expect(isDefinitiveRejection({ details: { statusCode: 401 } })).toBe(true);
      expect(isDefinitiveRejection({ details: { statusCode: 403 } })).toBe(true);
      expect(isDefinitiveRejection({ details: { statusCode: 404 } })).toBe(true);
      expect(isDefinitiveRejection({ details: { statusCode: 422 } })).toBe(true);

      // Uncertain rejections: Remote creation status is uncertain; intent MUST be preserved!
      expect(isDefinitiveRejection({ details: { statusCode: 408 } })).toBe(false); // Request Timeout
      expect(isDefinitiveRejection({ details: { statusCode: 409 } })).toBe(false); // Conflict (deployment may exist!)
      expect(isDefinitiveRejection({ details: { statusCode: 429 } })).toBe(false); // Too Many Requests / concurrency limit

      // Server and network errors: MUST be preserved
      expect(isDefinitiveRejection({ details: { statusCode: 500 } })).toBe(false);
      expect(isDefinitiveRejection({ details: { statusCode: 502 } })).toBe(false);
      expect(isDefinitiveRejection({ details: { statusCode: 503 } })).toBe(false);
      expect(isDefinitiveRejection(new Error("ETIMEDOUT"))).toBe(false);
      expect(isDefinitiveRejection(new Error("ECONNRESET"))).toBe(false);
    });

    it("safely resolves intent as rejected on definitive HTTP 400 rejection and writes DEPLOYMENT_REJECTED audit event", async () => {
      setupMockGitRepo(tempDir);
      mockProjectEndpoint();

      mockTransport.onPost("/v13/deployments", () => ({
        statusCode: 400,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          error: {
            code: "bad_request",
            message: "missing required property repoId"
          }
        })
      }));

      const provider = new VercelDeploymentProvider({ transport: mockTransport });
      const deployReq: DeployRequest = {
        intentId: "intent-400-test",
        requestFingerprint: "fp-400-test",
        canonicalProjectRoot: tempDir,
        targetDirectory: ".",
        targetBranch: "main",
        commitSha: "1".repeat(40),
        artifactHash: "2".repeat(64),
        target: "preview"
      };

      const stateOptions = { stateRootDir: customStateDir };

      await expect(
        provider.deploy(deployReq, {
          canonicalProjectRoot: tempDir,
          workingDirectory: ".",
          dryRun: false,
          logger: createLogger({ silent: true }),
          environment: {
            VERCEL_TOKEN: mockToken,
            VERCEL_PROJECT_ID: mockProjectId,
            VERCEL_ORG_ID: mockOrgId
          },
          stateStoreOptions: stateOptions
        })
      ).rejects.toThrow();

      // Pre-trigger intent MUST be safely cleared (definitive rejection)
      const activeIntent = getActivePreTriggerIntent(tempDir, stateOptions);
      expect(activeIntent).toBeNull();

      // DEPLOYMENT_REJECTED audit event must be recorded
      const auditEvents = listDeploymentAuditEvents(tempDir, stateOptions);
      const rejectedEvent = auditEvents.find((e) => e.eventType === "DEPLOYMENT_REJECTED");
      expect(rejectedEvent).toBeDefined();
      expect(rejectedEvent?.intentId).toBe("intent-400-test");
      expect(rejectedEvent?.details?.["statusCode"]).toBe(400);
      expect(rejectedEvent?.details?.["resolvedAs"]).toBe("REJECTED_NO_REMOTE_DEPLOYMENT");
    });

    it("safely resolves intent as rejected on definitive HTTP 401/403 rejection", async () => {
      setupMockGitRepo(tempDir);
      mockProjectEndpoint();

      mockTransport.onPost("/v13/deployments", () => ({
        statusCode: 403,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          error: {
            code: "forbidden",
            message: "Not authorized to deploy to this project"
          }
        })
      }));

      const provider = new VercelDeploymentProvider({ transport: mockTransport });
      const deployReq: DeployRequest = {
        intentId: "intent-403-test",
        requestFingerprint: "fp-403-test",
        canonicalProjectRoot: tempDir,
        targetDirectory: ".",
        targetBranch: "main",
        commitSha: "1".repeat(40),
        artifactHash: "2".repeat(64),
        target: "preview"
      };

      const stateOptions = { stateRootDir: customStateDir };

      await expect(
        provider.deploy(deployReq, {
          canonicalProjectRoot: tempDir,
          workingDirectory: ".",
          dryRun: false,
          logger: createLogger({ silent: true }),
          environment: {
            VERCEL_TOKEN: mockToken,
            VERCEL_PROJECT_ID: mockProjectId,
            VERCEL_ORG_ID: mockOrgId
          },
          stateStoreOptions: stateOptions
        })
      ).rejects.toThrow();

      expect(getActivePreTriggerIntent(tempDir, stateOptions)).toBeNull();
      const auditEvents = listDeploymentAuditEvents(tempDir, stateOptions);
      const rejectedEvent = auditEvents.find((e) => e.eventType === "DEPLOYMENT_REJECTED");
      expect(rejectedEvent).toBeDefined();
      expect(rejectedEvent?.details?.["statusCode"]).toBe(403);
    });

    it("safely resolves intent as rejected on definitive HTTP 422 unprocessable entity", async () => {
      setupMockGitRepo(tempDir);
      mockProjectEndpoint();

      mockTransport.onPost("/v13/deployments", () => ({
        statusCode: 422,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          error: {
            code: "unprocessable_entity",
            message: "Invalid git source configuration"
          }
        })
      }));

      const provider = new VercelDeploymentProvider({ transport: mockTransport });
      const deployReq: DeployRequest = {
        intentId: "intent-422-test",
        requestFingerprint: "fp-422-test",
        canonicalProjectRoot: tempDir,
        targetDirectory: ".",
        targetBranch: "main",
        commitSha: "1".repeat(40),
        artifactHash: "2".repeat(64),
        target: "preview"
      };

      const stateOptions = { stateRootDir: customStateDir };

      await expect(
        provider.deploy(deployReq, {
          canonicalProjectRoot: tempDir,
          workingDirectory: ".",
          dryRun: false,
          logger: createLogger({ silent: true }),
          environment: {
            VERCEL_TOKEN: mockToken,
            VERCEL_PROJECT_ID: mockProjectId,
            VERCEL_ORG_ID: mockOrgId
          },
          stateStoreOptions: stateOptions
        })
      ).rejects.toThrow();

      expect(getActivePreTriggerIntent(tempDir, stateOptions)).toBeNull();
      const auditEvents = listDeploymentAuditEvents(tempDir, stateOptions);
      const rejectedEvent = auditEvents.find((e) => e.eventType === "DEPLOYMENT_REJECTED");
      expect(rejectedEvent).toBeDefined();
      expect(rejectedEvent?.details?.["statusCode"]).toBe(422);
    });

    it("preserves active intent on HTTP 409 conflict because remote deployment or build may already exist", async () => {
      setupMockGitRepo(tempDir);
      mockProjectEndpoint();

      mockTransport.onPost("/v13/deployments", () => ({
        statusCode: 409,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          error: {
            code: "conflict",
            message: "A conflicting deployment already exists"
          }
        })
      }));

      const provider = new VercelDeploymentProvider({ transport: mockTransport });
      const deployReq: DeployRequest = {
        intentId: "intent-409-test",
        requestFingerprint: "fp-409-test",
        canonicalProjectRoot: tempDir,
        targetDirectory: ".",
        targetBranch: "main",
        commitSha: "1".repeat(40),
        artifactHash: "2".repeat(64),
        target: "preview"
      };

      const stateOptions = { stateRootDir: customStateDir };

      await expect(
        provider.deploy(deployReq, {
          canonicalProjectRoot: tempDir,
          workingDirectory: ".",
          dryRun: false,
          logger: createLogger({ silent: true }),
          environment: {
            VERCEL_TOKEN: mockToken,
            VERCEL_PROJECT_ID: mockProjectId,
            VERCEL_ORG_ID: mockOrgId
          },
          stateStoreOptions: stateOptions
        })
      ).rejects.toThrow();

      // Critical Invariant: Intent MUST NOT be cleared on 409!
      const activeIntent = getActivePreTriggerIntent(tempDir, stateOptions);
      expect(activeIntent).not.toBeNull();
      expect(activeIntent?.intentId).toBe("intent-409-test");
    });

    it("preserves active intent on HTTP 429 rate limit rejection because remote creation status is uncertain", async () => {
      setupMockGitRepo(tempDir);
      mockProjectEndpoint();

      mockTransport.onPost("/v13/deployments", () => ({
        statusCode: 429,
        headers: { "content-type": "application/json", "retry-after": "60" },
        body: JSON.stringify({
          error: {
            code: "rate_limited",
            message: "Too Many Requests"
          }
        })
      }));

      const provider = new VercelDeploymentProvider({ transport: mockTransport });
      const deployReq: DeployRequest = {
        intentId: "intent-429-test",
        requestFingerprint: "fp-429-test",
        canonicalProjectRoot: tempDir,
        targetDirectory: ".",
        targetBranch: "main",
        commitSha: "1".repeat(40),
        artifactHash: "2".repeat(64),
        target: "preview"
      };

      const stateOptions = { stateRootDir: customStateDir };

      await expect(
        provider.deploy(deployReq, {
          canonicalProjectRoot: tempDir,
          workingDirectory: ".",
          dryRun: false,
          logger: createLogger({ silent: true }),
          environment: {
            VERCEL_TOKEN: mockToken,
            VERCEL_PROJECT_ID: mockProjectId,
            VERCEL_ORG_ID: mockOrgId
          },
          stateStoreOptions: stateOptions
        })
      ).rejects.toThrow();

      // Critical Invariant: Intent MUST NOT be cleared on 429!
      const activeIntent = getActivePreTriggerIntent(tempDir, stateOptions);
      expect(activeIntent).not.toBeNull();
      expect(activeIntent?.intentId).toBe("intent-429-test");
    });

    it("preserves pre-trigger intent and requires reconciliation on network timeout (ETIMEDOUT)", async () => {
      setupMockGitRepo(tempDir);
      mockProjectEndpoint();

      mockTransport.onPost("/v13/deployments", () => {
        const err = new Error("ETIMEDOUT: connect timed out");
        (err as Record<string, unknown>)["code"] = "ETIMEDOUT";
        throw err;
      });

      const provider = new VercelDeploymentProvider({ transport: mockTransport });
      const deployReq: DeployRequest = {
        intentId: "intent-timeout-test",
        requestFingerprint: "fp-timeout-test",
        canonicalProjectRoot: tempDir,
        targetDirectory: ".",
        targetBranch: "main",
        commitSha: "1".repeat(40),
        artifactHash: "2".repeat(64),
        target: "preview"
      };

      const stateOptions = { stateRootDir: customStateDir };

      let caughtErr: unknown;
      try {
        await provider.deploy(deployReq, {
          canonicalProjectRoot: tempDir,
          workingDirectory: ".",
          dryRun: false,
          logger: createLogger({ silent: true }),
          environment: {
            VERCEL_TOKEN: mockToken,
            VERCEL_PROJECT_ID: mockProjectId,
            VERCEL_ORG_ID: mockOrgId
          },
          stateStoreOptions: stateOptions
        });
      } catch (err) {
        caughtErr = err;
      }

      expect(caughtErr).toBeDefined();
      expect((caughtErr as ProviderError).providerErrorCode).toBe("REMOTE_DEPLOYMENT_RECONCILIATION_REQUIRED");

      // Critical Invariant: Intent MUST NOT be cleared on timeout!
      const activeIntent = getActivePreTriggerIntent(tempDir, stateOptions);
      expect(activeIntent).not.toBeNull();
      expect(activeIntent?.intentId).toBe("intent-timeout-test");
    });

    it("preserves pre-trigger intent and requires reconciliation on connection reset (ECONNRESET)", async () => {
      setupMockGitRepo(tempDir);
      mockProjectEndpoint();

      mockTransport.onPost("/v13/deployments", () => {
        const err = new Error("ECONNRESET: connection reset by peer");
        (err as Record<string, unknown>)["code"] = "ECONNRESET";
        throw err;
      });

      const provider = new VercelDeploymentProvider({ transport: mockTransport });
      const deployReq: DeployRequest = {
        intentId: "intent-reset-test",
        requestFingerprint: "fp-reset-test",
        canonicalProjectRoot: tempDir,
        targetDirectory: ".",
        targetBranch: "main",
        commitSha: "1".repeat(40),
        artifactHash: "2".repeat(64),
        target: "preview"
      };

      const stateOptions = { stateRootDir: customStateDir };

      let caughtErr: unknown;
      try {
        await provider.deploy(deployReq, {
          canonicalProjectRoot: tempDir,
          workingDirectory: ".",
          dryRun: false,
          logger: createLogger({ silent: true }),
          environment: {
            VERCEL_TOKEN: mockToken,
            VERCEL_PROJECT_ID: mockProjectId,
            VERCEL_ORG_ID: mockOrgId
          },
          stateStoreOptions: stateOptions
        });
      } catch (err) {
        caughtErr = err;
      }

      expect(caughtErr).toBeDefined();
      expect((caughtErr as ProviderError).providerErrorCode).toBe("REMOTE_DEPLOYMENT_RECONCILIATION_REQUIRED");

      // Critical Invariant: Intent preserved
      const activeIntent = getActivePreTriggerIntent(tempDir, stateOptions);
      expect(activeIntent).not.toBeNull();
      expect(activeIntent?.intentId).toBe("intent-reset-test");
    });

    it("preserves pre-trigger intent and requires reconciliation on ambiguous server errors (HTTP 500/502/503)", async () => {
      setupMockGitRepo(tempDir);
      mockProjectEndpoint();

      mockTransport.onPost("/v13/deployments", () => ({
        statusCode: 502,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          error: {
            code: "bad_gateway",
            message: "Bad Gateway"
          }
        })
      }));

      const provider = new VercelDeploymentProvider({ transport: mockTransport });
      const deployReq: DeployRequest = {
        intentId: "intent-502-test",
        requestFingerprint: "fp-502-test",
        canonicalProjectRoot: tempDir,
        targetDirectory: ".",
        targetBranch: "main",
        commitSha: "1".repeat(40),
        artifactHash: "2".repeat(64),
        target: "preview"
      };

      const stateOptions = { stateRootDir: customStateDir };

      let caughtErr: unknown;
      try {
        await provider.deploy(deployReq, {
          canonicalProjectRoot: tempDir,
          workingDirectory: ".",
          dryRun: false,
          logger: createLogger({ silent: true }),
          environment: {
            VERCEL_TOKEN: mockToken,
            VERCEL_PROJECT_ID: mockProjectId,
            VERCEL_ORG_ID: mockOrgId
          },
          stateStoreOptions: stateOptions
        });
      } catch (err) {
        caughtErr = err;
      }

      expect(caughtErr).toBeDefined();

      // Critical Invariant: Intent preserved on 502
      const activeIntent = getActivePreTriggerIntent(tempDir, stateOptions);
      expect(activeIntent).not.toBeNull();
      expect(activeIntent?.intentId).toBe("intent-502-test");
    });

    it("preserves active intent when audit persistence fails and allows subsequent clean recovery", async () => {
      setupMockGitRepo(tempDir);
      mockProjectEndpoint();

      mockTransport.onPost("/v13/deployments", () => ({
        statusCode: 400,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          error: {
            code: "bad_request",
            message: "Invalid configuration"
          }
        })
      }));

      const provider = new VercelDeploymentProvider({ transport: mockTransport });
      const deployReq: DeployRequest = {
        intentId: "intent-audit-fail-recovery-test",
        requestFingerprint: "fp-audit-fail-recovery-test",
        canonicalProjectRoot: tempDir,
        targetDirectory: ".",
        targetBranch: "main",
        commitSha: "1".repeat(40),
        artifactHash: "2".repeat(64),
        target: "preview"
      };

      const stateOptions = { stateRootDir: customStateDir };

      // Simulate audit write failure by creating audit-events.json as an un-overwritable directory
      const deploymentsDir = resolveDeploymentsDir(tempDir, stateOptions, true);
      const auditFilePath = path.join(deploymentsDir, "audit-events.json");
      fs.mkdirSync(auditFilePath, { recursive: true });

      // Deployment attempt should reject with 400
      await expect(
        provider.deploy(deployReq, {
          canonicalProjectRoot: tempDir,
          workingDirectory: ".",
          dryRun: false,
          logger: createLogger({ silent: true }),
          environment: {
            VERCEL_TOKEN: mockToken,
            VERCEL_PROJECT_ID: mockProjectId,
            VERCEL_ORG_ID: mockOrgId
          },
          stateStoreOptions: stateOptions
        })
      ).rejects.toThrow();

      // Invariant: The system MUST NOT silently clear the intent when the audit event failed to write!
      const activeAfterFailure = getActivePreTriggerIntent(tempDir, stateOptions);
      expect(activeAfterFailure).not.toBeNull();
      expect(activeAfterFailure?.intentId).toBe("intent-audit-fail-recovery-test");

      // Now restore audit file writeability (remove blocking directory)
      fs.rmSync(auditFilePath, { recursive: true, force: true });

      // Subsequent recovery via executeReconcileAbort succeeds in recording the audit event and clearing the intent
      mockTransport.onGet(new RegExp(`/v6/deployments`), () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          deployments: [],
          pagination: { count: 0 }
        })
      }));

      const client = new VercelRestClient({
        token: mockToken,
        projectId: mockProjectId,
        transport: mockTransport
      });

      const outcome = await executeReconcileAbort(tempDir, client, stateOptions);
      expect(outcome.success).toBe(true);
      expect(outcome.action).toBe("abort");

      // Now intent is cleanly cleared and audit event is preserved
      expect(getActivePreTriggerIntent(tempDir, stateOptions)).toBeNull();
      const auditEvents = listDeploymentAuditEvents(tempDir, stateOptions);
      expect(auditEvents.some((e) => e.eventType === "RECONCILE_ABORT")).toBe(true);
    });
  });

  // =========================================================================
  // TASK 3: Reconciliation Credential Handling
  // =========================================================================
  describe("Task 3: Reconciliation Credential Handling", () => {
    it("distinguishes missing credentials from remote deployment absence", () => {
      const provider = new VercelDeploymentProvider();

      expect(() =>
        provider.createClient({ environment: {} })
      ).toThrow(/VERCEL_TOKEN is required/);

      try {
        provider.createClient({ environment: {} });
      } catch (err) {
        expect((err as ProviderError).providerErrorCode).toBe("PROVIDER_CREDENTIALS_MISSING");
      }
    });

    it("detects VERCEL_OIDC_TOKEN and provides actionable guidance that VERCEL_TOKEN is required", () => {
      const provider = new VercelDeploymentProvider();

      expect(() =>
        provider.createClient({
          environment: {
            VERCEL_OIDC_TOKEN: "oidc_token_xyz"
          }
        })
      ).toThrow(/VERCEL_OIDC_TOKEN/);

      try {
        provider.createClient({
          environment: {
            VERCEL_OIDC_TOKEN: "oidc_token_xyz"
          }
        });
      } catch (err) {
        expect((err as ProviderError).providerErrorCode).toBe("PROVIDER_CREDENTIALS_MISSING");
      }
    });

    it("executeReconcileAbort fails closed with actionable auth error when credentials are missing", async () => {
      const stateOptions = { stateRootDir: customStateDir };
      saveActivePreTriggerIntent(
        tempDir,
        {
          schemaVersion: "1.0",
          intentId: "intent-reconcile-auth",
          requestFingerprint: "fp-reconcile-auth",
          projectId: mockProjectId,
          targetBranch: "main",
          commitSha: "1".repeat(40),
          targetEnvironment: "preview",
          timestamp: new Date().toISOString(),
          status: "PRE_TRIGGER_INTENT"
        },
        stateOptions
      );

      mockTransport.onGet(new RegExp(`/v6/deployments`), () => ({
        statusCode: 401,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          error: {
            code: "unauthorized",
            message: "Invalid token"
          }
        })
      }));

      const client = new VercelRestClient({
        token: "invalid-token",
        projectId: mockProjectId,
        transport: mockTransport
      });

      let caughtErr: unknown;
      try {
        await executeReconcileAbort(tempDir, client, stateOptions);
      } catch (err) {
        caughtErr = err;
      }

      expect(caughtErr).toBeDefined();
      expect((caughtErr as ProviderError).providerErrorCode).toBe("PROVIDER_AUTHENTICATION_FAILED");

      // Critical Invariant: Intent MUST NOT be cleared when authentication failed!
      const active = getActivePreTriggerIntent(tempDir, stateOptions);
      expect(active).not.toBeNull();
      expect(active?.intentId).toBe("intent-reconcile-auth");
    });

    it("executeReconcileAbort safely aborts and clears intent when remote absence is confirmed (HTTP 404 / empty)", async () => {
      const stateOptions = { stateRootDir: customStateDir };
      saveActivePreTriggerIntent(
        tempDir,
        {
          schemaVersion: "1.0",
          intentId: "intent-reconcile-absent",
          requestFingerprint: "fp-reconcile-absent",
          projectId: mockProjectId,
          targetBranch: "main",
          commitSha: "1".repeat(40),
          targetEnvironment: "preview",
          timestamp: new Date().toISOString(),
          status: "PRE_TRIGGER_INTENT"
        },
        stateOptions
      );

      mockTransport.onGet(new RegExp(`/v6/deployments`), () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          deployments: [],
          pagination: { count: 0 }
        })
      }));

      const client = new VercelRestClient({
        token: mockToken,
        projectId: mockProjectId,
        transport: mockTransport
      });

      const outcome = await executeReconcileAbort(tempDir, client, stateOptions);
      expect(outcome.success).toBe(true);
      expect(outcome.action).toBe("abort");

      // Intent cleared
      expect(getActivePreTriggerIntent(tempDir, stateOptions)).toBeNull();

      // Audit event recorded
      const events = listDeploymentAuditEvents(tempDir, stateOptions);
      expect(events.some((e) => e.eventType === "RECONCILE_ABORT")).toBe(true);
    });

    it("reconcileAttachVercelDeployment rejects attach when commit SHA or branch mismatches", async () => {
      const stateOptions = { stateRootDir: customStateDir };
      const intent: PreTriggerIntent = {
        schemaVersion: "1.0",
        intentId: "intent-attach-mismatch",
        requestFingerprint: "fp-attach-mismatch",
        projectId: mockProjectId,
        targetBranch: "main",
        commitSha: "1".repeat(40),
        targetEnvironment: "preview",
        timestamp: new Date().toISOString(),
        status: "PRE_TRIGGER_INTENT"
      };
      saveActivePreTriggerIntent(tempDir, intent, stateOptions);

      mockTransport.onGet("/v13/deployments/dpl_mismatched_123", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "dpl_mismatched_123",
          url: "app-mismatch.vercel.app",
          name: "my-app",
          projectId: mockProjectId,
          meta: {
            launchflowIntentId: intent.intentId,
            launchflowRequestFingerprint: intent.requestFingerprint,
            githubCommitSha: "2".repeat(40), // Mismatch!
            githubCommitRef: "main"
          },
          readyState: "READY"
        })
      }));

      const client = new VercelRestClient({
        token: mockToken,
        projectId: mockProjectId,
        transport: mockTransport
      });

      await expect(
        reconcileAttachVercelDeployment("dpl_mismatched_123", intent, client)
      ).rejects.toThrow("does not match the active intent attributes");

      // Invariant: Intent is preserved
      expect(getActivePreTriggerIntent(tempDir, stateOptions)).not.toBeNull();
    });

    it("reconcileAttachVercelDeployment attaches matching remote deployment and saves record", async () => {
      const stateOptions = { stateRootDir: customStateDir };
      const intent: PreTriggerIntent = {
        schemaVersion: "1.0",
        intentId: "intent-attach-ok",
        requestFingerprint: "fp-attach-ok",
        projectId: mockProjectId,
        targetBranch: "main",
        commitSha: "1".repeat(40),
        targetEnvironment: "preview",
        timestamp: new Date().toISOString(),
        status: "PRE_TRIGGER_INTENT"
      };
      saveActivePreTriggerIntent(tempDir, intent, stateOptions);

      mockTransport.onGet("/v13/deployments/dpl_match_ok_123", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "dpl_match_ok_123",
          url: "app-ok.vercel.app",
          name: "my-app",
          projectId: mockProjectId,
          meta: {
            launchflowIntentId: intent.intentId,
            launchflowRequestFingerprint: intent.requestFingerprint,
            githubCommitSha: "1".repeat(40),
            githubCommitRef: "main"
          },
          readyState: "READY"
        })
      }));

      const client = new VercelRestClient({
        token: mockToken,
        projectId: mockProjectId,
        transport: mockTransport
      });

      const outcome = await executeReconcileAttach(
        tempDir,
        "dpl_match_ok_123",
        client,
        stateOptions
      );

      expect(outcome.success).toBe(true);
      expect(outcome.action).toBe("attach");

      // Intent cleared
      expect(getActivePreTriggerIntent(tempDir, stateOptions)).toBeNull();

      // Deployment record saved
      const latest = getLatestDeploymentRecord(tempDir, stateOptions);
      expect(latest).not.toBeNull();
      expect(latest?.remoteDeploymentId).toBe("dpl_match_ok_123");
    });

    it("executeForceAbandon requires explicit confirmDangerousAbandon flag and fails closed without it", () => {
      const stateOptions = { stateRootDir: customStateDir };
      saveActivePreTriggerIntent(
        tempDir,
        {
          schemaVersion: "1.0",
          intentId: "intent-force-abandon",
          requestFingerprint: "fp-force-abandon",
          projectId: mockProjectId,
          targetBranch: "main",
          commitSha: "1".repeat(40),
          targetEnvironment: "preview",
          timestamp: new Date().toISOString(),
          status: "PRE_TRIGGER_INTENT"
        },
        stateOptions
      );

      // Without confirmation -> throws
      expect(() =>
        executeForceAbandon(tempDir, {
          confirmDangerousAbandon: false,
          ...stateOptions
        })
      ).toThrow(/requires explicit confirmation with --confirm-dangerous-abandon/);

      // Intent preserved
      expect(getActivePreTriggerIntent(tempDir, stateOptions)).not.toBeNull();

      // With confirmation -> clears
      const outcome = executeForceAbandon(tempDir, {
        confirmDangerousAbandon: true,
        ...stateOptions
      });
      expect(outcome.success).toBe(true);
      expect(outcome.action).toBe("force-abandon");
      expect(getActivePreTriggerIntent(tempDir, stateOptions)).toBeNull();
    });
  });

  // =========================================================================
  // TASK 4: Recovery, Local State & CLI Consistency Tests
  // =========================================================================
  describe("Task 4: Recovery, Local State & CLI Consistency Tests", () => {
    it("executes reconcile-abort with --local-state operating in <project>/.launchflow/deployments", async () => {
      const localOptions = { useProjectLocalState: true };
      saveActivePreTriggerIntent(
        tempDir,
        {
          schemaVersion: "1.0",
          intentId: "intent-local-abort",
          requestFingerprint: "fp-local-abort",
          projectId: mockProjectId,
          targetBranch: "main",
          commitSha: "1".repeat(40),
          targetEnvironment: "preview",
          timestamp: new Date().toISOString(),
          status: "PRE_TRIGGER_INTENT"
        },
        localOptions
      );

      mockTransport.onGet(new RegExp(`/v6/deployments`), () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          deployments: [],
          pagination: { count: 0 }
        })
      }));

      const client = new VercelRestClient({
        token: mockToken,
        projectId: mockProjectId,
        transport: mockTransport
      });

      const outcome = await executeReconcileAbort(tempDir, client, localOptions);
      expect(outcome.success).toBe(true);

      // Intent file in .launchflow/deployments should be gone
      expect(getActivePreTriggerIntent(tempDir, localOptions)).toBeNull();
    });

    it("executes reconcile-attach with --local-state operating in <project>/.launchflow/deployments", async () => {
      const localOptions = { useProjectLocalState: true };
      const intent: PreTriggerIntent = {
        schemaVersion: "1.0",
        intentId: "intent-local-attach",
        requestFingerprint: "fp-local-attach",
        projectId: mockProjectId,
        targetBranch: "main",
        commitSha: "1".repeat(40),
        targetEnvironment: "preview",
        timestamp: new Date().toISOString(),
        status: "PRE_TRIGGER_INTENT"
      };
      saveActivePreTriggerIntent(tempDir, intent, localOptions);

      mockTransport.onGet("/v13/deployments/dpl_local_attach_123", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "dpl_local_attach_123",
          url: "app-local.vercel.app",
          name: "my-app",
          projectId: mockProjectId,
          meta: {
            launchflowIntentId: intent.intentId,
            launchflowRequestFingerprint: intent.requestFingerprint,
            githubCommitSha: "1".repeat(40),
            githubCommitRef: "main"
          },
          readyState: "READY"
        })
      }));

      const client = new VercelRestClient({
        token: mockToken,
        projectId: mockProjectId,
        transport: mockTransport
      });

      const outcome = await executeReconcileAttach(
        tempDir,
        "dpl_local_attach_123",
        client,
        localOptions
      );

      expect(outcome.success).toBe(true);
      expect(getActivePreTriggerIntent(tempDir, localOptions)).toBeNull();

      const latest = getLatestDeploymentRecord(tempDir, localOptions);
      expect(latest).not.toBeNull();
      expect(latest?.remoteDeploymentId).toBe("dpl_local_attach_123");
    });

    it("reports active intent in executeStatusCommand respecting --local-state", () => {
      const localOptions = { useProjectLocalState: true };
      saveActivePreTriggerIntent(
        tempDir,
        {
          schemaVersion: "1.0",
          intentId: "intent-status-check",
          requestFingerprint: "fp-status-check",
          projectId: mockProjectId,
          targetBranch: "main",
          commitSha: "1".repeat(40),
          targetEnvironment: "preview",
          timestamp: new Date().toISOString(),
          status: "PRE_TRIGGER_INTENT"
        },
        localOptions
      );

      const statusResult = executeStatusCommand(
        { cwd: tempDir, dryRun: false, verbose: false, json: true },
        createLogger({ silent: true }),
        localOptions
      );

      expect(statusResult.success).toBe(true);
      expect(statusResult.data?.activeIntent?.intentId).toBe("intent-status-check");
    });
  });
});
