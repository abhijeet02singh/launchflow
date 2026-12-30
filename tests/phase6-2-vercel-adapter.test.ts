import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execSync } from "node:child_process";
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import {
  ProviderError,
  type DeployApprovalToken,
  type DeployRequest,
  type PreTriggerIntent,
  type RollbackApprovalToken,
  type WorkflowExecutionPlan
} from "@launchflow/core";
import {
  MockHttpTransport,
  VercelDeploymentProvider,
  VercelRestClient,
  executePinnedHealthCheck,
  issueDeployApprovalToken,
  issueRollbackApprovalToken,
  reconcileAttachVercelDeployment,
  reconcileAbortVercelDeployment,
  reconcileVercelDeploymentIntent,
  validateHostname,
  validateIpAddress,
  verifyDeploymentApprovalToken,
  verifyDeploymentIdentity,
  consumeDeploymentApprovalToken
} from "@launchflow/providers";
import { createLogger } from "@launchflow/logger";
import { createWebExecutionPlan, executePipelinePlan } from "@launchflow/workflow-engine";

describe("Phase 6.2 - Vercel Adapter & Execution Integration", () => {
  let tempDir: string;
  let mockTransport: MockHttpTransport;
  const mockToken = "vcp_secret_token_1234567890abcdef";
  const mockProjectId = "prj_mock_project_123";
  const mockOrgId = "team_mock_123";

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-vercel-test-"));
    mockTransport = new MockHttpTransport();
    process.env["LAUNCHFLOW_STATE_DIR"] = tempDir;
  });

  afterEach(() => {
    delete process.env["LAUNCHFLOW_STATE_DIR"];
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  function createMockDns(ip: string) {
    return async () => [{ address: ip, family: 4 }];
  }

  describe("SSRF Hardening & Connection Pinning", () => {
    it("validates hostname RFC rules and strict Vercel domain suffix", () => {
      expect(() => validateHostname("my-app.vercel.app", "vercel")).not.toThrow();
      expect(() => validateHostname("my-app-123.vercel.app", "vercel")).not.toThrow();

      // Trailing hyphen in label
      expect(() => validateHostname("my-app-.vercel.app", "vercel")).toThrow(ProviderError);
      // Leading hyphen in label
      expect(() => validateHostname("-my-app.vercel.app", "vercel")).toThrow(ProviderError);
      // Nested subdomains
      expect(() => validateHostname("sub.my-app.vercel.app", "vercel")).toThrow(ProviderError);
      // Suffix bypass
      expect(() => validateHostname("vercel.app.attacker.com", "vercel")).toThrow(ProviderError);
      // Cloud metadata
      expect(() => validateHostname("metadata.google.internal")).toThrow(ProviderError);
    });

    it("blocks prohibited IPv4 and IPv6 addresses", () => {
      // Loopback
      expect(() => validateIpAddress("127.0.0.1")).toThrow("prohibited range");
      expect(() => validateIpAddress("127.0.10.5")).toThrow("prohibited range");
      // Private RFC 1918
      expect(() => validateIpAddress("10.0.0.1")).toThrow("prohibited range");
      expect(() => validateIpAddress("172.16.0.1")).toThrow("prohibited range");
      expect(() => validateIpAddress("192.168.1.1")).toThrow("prohibited range");
      // Link-Local & Cloud Metadata
      expect(() => validateIpAddress("169.254.169.254")).toThrow("prohibited range");
      // Broadcast & Multicast
      expect(() => validateIpAddress("255.255.255.255")).toThrow("prohibited range");
      expect(() => validateIpAddress("224.0.0.1")).toThrow("prohibited range");
      // CGNAT
      expect(() => validateIpAddress("100.64.0.1")).toThrow("prohibited range");
      // IPv6 Loopback & Metadata
      expect(() => validateIpAddress("::1")).toThrow("prohibited range");
      expect(() => validateIpAddress("fd00:ec2::254")).toThrow("prohibited range");
      expect(() => validateIpAddress("::ffff:127.0.0.1")).toThrow("prohibited range");

      // Public routable IP should not throw
      expect(() => validateIpAddress("76.76.21.21")).not.toThrow();
    });

    it("enforces HTTPS-only and rejects plain HTTP before network dispatch", async () => {
      await expect(
        executePinnedHealthCheck("http://my-app.vercel.app", {
          customDnsLookup: createMockDns("76.76.21.21")
        })
      ).rejects.toThrow("HTTPS");
    });
  });

  describe("Deployment Approval Tokens & Single-Use Enforcement", () => {
    it("issues and cryptographically verifies a DeployApprovalToken", () => {
      const token = issueDeployApprovalToken(
        {
          workspaceId: "ws-mock-123",
          canonicalProjectRoot: tempDir,
          canonicalWorkingDir: tempDir,
          provider: "vercel",
          environment: "production",
          configHash: "a".repeat(64),
          planHash: "b".repeat(64),
          targetBranch: "main",
          commitSha: "c".repeat(40),
          artifactHash: "d".repeat(64)
        },
        { stateRootDir: tempDir }
      );

      expect(token.signature).toBeDefined();
      expect(token.exactOperation).toBe("deploy");

      // Verification succeeds with matching context
      expect(() =>
        verifyDeploymentApprovalToken(
          token,
          {
            workspaceId: "ws-mock-123",
            canonicalProjectRoot: tempDir,
            provider: "vercel",
            expectedOperation: "deploy",
            commitSha: "c".repeat(40),
            artifactHash: "d".repeat(64)
          },
          { stateRootDir: tempDir }
        )
      ).not.toThrow();

      // Tampered token fails signature verification
      const tamperedToken: DeployApprovalToken = { ...token, targetBranch: "malicious-branch" };
      expect(() =>
        verifyDeploymentApprovalToken(
          tamperedToken,
          {
            workspaceId: "ws-mock-123",
            canonicalProjectRoot: tempDir,
            provider: "vercel",
            expectedOperation: "deploy"
          },
          { stateRootDir: tempDir }
        )
      ).toThrow("signature is invalid or tampered with");
    });

    it("atomically consumes token and prevents replay attacks with DEPLOYMENT_APPROVAL_ALREADY_CONSUMED", () => {
      const token = issueDeployApprovalToken(
        {
          workspaceId: "ws-mock-123",
          canonicalProjectRoot: tempDir,
          canonicalWorkingDir: tempDir,
          provider: "vercel",
          environment: "preview",
          configHash: "a".repeat(64),
          planHash: "b".repeat(64),
          targetBranch: "feature",
          commitSha: "c".repeat(40),
          artifactHash: "d".repeat(64)
        },
        { stateRootDir: tempDir }
      );

      // First consumption succeeds
      expect(() =>
        consumeDeploymentApprovalToken(token, tempDir, { stateRootDir: tempDir })
      ).not.toThrow();

      // Second consumption fails with EEXIST -> DEPLOYMENT_APPROVAL_ALREADY_CONSUMED
      expect(() =>
        consumeDeploymentApprovalToken(token, tempDir, { stateRootDir: tempDir })
      ).toThrow(ProviderError);

      try {
        consumeDeploymentApprovalToken(token, tempDir, { stateRootDir: tempDir });
      } catch (err: unknown) {
        expect((err as ProviderError).providerErrorCode).toBe("DEPLOYMENT_APPROVAL_ALREADY_CONSUMED");
      }
    });

    it("issues and verifies a RollbackApprovalToken with targetDeploymentId", () => {
      const rollbackToken = issueRollbackApprovalToken(
        {
          workspaceId: "ws-mock-123",
          canonicalProjectRoot: tempDir,
          canonicalWorkingDir: tempDir,
          provider: "vercel",
          environment: "production",
          configHash: "a".repeat(64),
          planHash: "b".repeat(64),
          targetDeploymentId: "dpl_target_abc"
        },
        { stateRootDir: tempDir }
      );

      expect(rollbackToken.exactOperation).toBe("rollback");
      expect(rollbackToken.targetDeploymentId).toBe("dpl_target_abc");

      expect(() =>
        verifyDeploymentApprovalToken(
          rollbackToken,
          {
            workspaceId: "ws-mock-123",
            canonicalProjectRoot: tempDir,
            provider: "vercel",
            expectedOperation: "rollback",
            targetDeploymentId: "dpl_target_abc"
          },
          { stateRootDir: tempDir }
        )
      ).not.toThrow();
    });
  });

  describe("VercelDeploymentProvider Adapter Lifecycle", () => {
    it("runs prepare() and validate() checking credentials and target directory", async () => {
      const provider = new VercelDeploymentProvider();
      const logger = createLogger({ silent: true });

      const prepareRes = await provider.prepare({
        canonicalProjectRoot: tempDir,
        workingDirectory: ".",
        dryRun: false,
        logger
      });
      expect(prepareRes.success).toBe(true);

      // Validate reports missing credentials
      const valEmpty = await provider.validate({
        canonicalProjectRoot: tempDir,
        workingDirectory: ".",
        dryRun: false,
        logger,
        environment: {}
      });
      expect(valEmpty.valid).toBe(false);
      expect(valEmpty.missingSecretNames).toContain("VERCEL_TOKEN");
      expect(valEmpty.missingSecretNames).toContain("VERCEL_PROJECT_ID");
      expect(valEmpty.missingSecretNames).toContain("VERCEL_ORG_ID");

      // Validate passes when credentials present
      const valOk = await provider.validate({
        canonicalProjectRoot: tempDir,
        workingDirectory: ".",
        dryRun: false,
        logger,
        environment: {
          VERCEL_TOKEN: mockToken,
          VERCEL_PROJECT_ID: mockProjectId,
          VERCEL_ORG_ID: mockOrgId
        }
      });
      expect(valOk.valid).toBe(true);
      expect(valOk.missingSecretNames).toHaveLength(0);
    });

    it("executes simulated deployment in dry-run mode without external API calls", async () => {
      const provider = new VercelDeploymentProvider({ transport: mockTransport });
      const logger = createLogger({ silent: true });

      const deployReq: DeployRequest = {
        intentId: "intent-test-1",
        requestFingerprint: "fingerprint-test-1",
        canonicalProjectRoot: tempDir,
        targetDirectory: ".",
        targetBranch: "feature/login",
        commitSha: "1".repeat(40),
        artifactHash: "2".repeat(64),
        target: "preview"
      };

      const result = await provider.deploy(deployReq, {
        canonicalProjectRoot: tempDir,
        workingDirectory: ".",
        dryRun: true,
        logger
      });

      expect(result.status).toBe("READY");
      expect(result.deploymentUrl).toContain("feature-login.vercel.app");
      expect(mockTransport.getRecordedRequests()).toHaveLength(0); // Zero network calls
    });

    it("executes real preview deployment, polls to READY, and verifies identity", async () => {
      let pollCount = 0;
      mockTransport.onGet(`/v9/projects/${mockProjectId}`, () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: mockProjectId,
          name: "my-app",
          link: {
            type: "github",
            repo: "my-app",
            repoId: 1448691567,
            org: "my-org"
          }
        })
      }));

      mockTransport.onPost("/v13/deployments", (req) => {
        const payload = JSON.parse(req.body || "{}");
        expect(payload.meta.launchflowIntentId).toBe("intent-prod-99");
        expect(payload.gitSource.repoId).toBe(1448691567);
        expect(payload.meta.githubRepoId).toBe("1448691567");
        return {
          statusCode: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "dpl_vercel_active_1",
            url: "my-app-active.vercel.app",
            readyState: "BUILDING",
            target: "preview"
          })
        };
      });

      mockTransport.onGet("/v13/deployments/dpl_vercel_active_1", () => {
        pollCount++;
        return {
          statusCode: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "dpl_vercel_active_1",
            url: "my-app-active.vercel.app",
            readyState: pollCount >= 2 ? "READY" : "BUILDING",
            target: "preview"
          })
        };
      });

      const provider = new VercelDeploymentProvider({
        transport: mockTransport,
        dnsLookup: createMockDns("76.76.21.21"),
        pollingIntervalMs: 10
      });
      const logger = createLogger({ silent: true });

      // Mock verify method to bypass local HTTPS network check in mocked unit test
      provider.verify = async () => ({
        verified: true,
        finalUrl: "https://my-app-active.vercel.app",
        statusCode: 200,
        durationMs: 40,
        redirectCount: 0
      });

      const deployReq: DeployRequest = {
        intentId: "intent-prod-99",
        requestFingerprint: "fingerprint-prod-99",
        canonicalProjectRoot: tempDir,
        targetDirectory: ".",
        targetBranch: "staging",
        commitSha: "3".repeat(40),
        artifactHash: "4".repeat(64),
        target: "preview"
      };

      const result = await provider.deploy(deployReq, {
        canonicalProjectRoot: tempDir,
        workingDirectory: ".",
        dryRun: false,
        logger,
        environment: {
          VERCEL_TOKEN: mockToken,
          VERCEL_PROJECT_ID: mockProjectId,
          VERCEL_ORG_ID: mockOrgId
        }
      });

      expect(result.remoteDeploymentId).toBe("dpl_vercel_active_1");
      expect(result.status).toBe("READY");
      expect(result.verifiedIdentity?.intentId).toBe("intent-prod-99");
      expect(pollCount).toBeGreaterThanOrEqual(2);
    });

    it("handles remote deployment failure by throwing PROVIDER_TERMINAL_ERROR", async () => {
      mockTransport.onGet(`/v9/projects/${mockProjectId}`, () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: mockProjectId,
          name: "my-app",
          link: {
            type: "github",
            repo: "my-app",
            repoId: 1448691567,
            org: "my-org"
          }
        })
      }));

      mockTransport.onPost("/v13/deployments", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "dpl_failing_1",
          url: "fail.vercel.app",
          readyState: "ERROR",
          errorMessage: "Build script exited with code 1"
        })
      }));

      const provider = new VercelDeploymentProvider({
        transport: mockTransport,
        pollingIntervalMs: 10
      });
      const logger = createLogger({ silent: true });

      const deployReq: DeployRequest = {
        intentId: "intent-fail-1",
        requestFingerprint: "fingerprint-fail-1",
        canonicalProjectRoot: tempDir,
        targetDirectory: ".",
        targetBranch: "main",
        commitSha: "5".repeat(40),
        artifactHash: "6".repeat(64),
        target: "production"
      };

      await expect(
        provider.deploy(deployReq, {
          canonicalProjectRoot: tempDir,
          workingDirectory: ".",
          dryRun: false,
          logger,
          environment: {
            VERCEL_TOKEN: mockToken,
            VERCEL_PROJECT_ID: mockProjectId,
            VERCEL_ORG_ID: mockOrgId
          }
        })
      ).rejects.toThrow("failed remotely with readyState: ERROR");
    });

    it("executes rollback by assigning alias to an existing verified READY deployment", async () => {
      mockTransport.onGet("/v13/deployments/dpl_target_to_restore", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "dpl_target_to_restore",
          url: "target.vercel.app",
          readyState: "READY"
        })
      }));

      mockTransport.onPost("/v2/deployments/dpl_target_to_restore/aliases", (req) => {
        const body = JSON.parse(req.body || "{}");
        expect(body.alias).toBe("production.myapp.com");
        return {
          statusCode: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            uid: "al_restored_123",
            alias: "production.myapp.com",
            deploymentId: "dpl_target_to_restore"
          })
        };
      });

      const provider = new VercelDeploymentProvider({ transport: mockTransport });
      const logger = createLogger({ silent: true });

      provider.verify = async () => ({
        verified: true,
        finalUrl: "https://production.myapp.com",
        statusCode: 200,
        durationMs: 30,
        redirectCount: 0
      });

      const rollbackRes = await provider.rollback(
        {
          targetDeploymentId: "dpl_target_to_restore",
          targetDomain: "production.myapp.com"
        },
        {
          canonicalProjectRoot: tempDir,
          workingDirectory: ".",
          dryRun: false,
          logger,
          environment: {
            VERCEL_TOKEN: mockToken,
            VERCEL_PROJECT_ID: mockProjectId,
            VERCEL_ORG_ID: mockOrgId
          }
        }
      );

      expect(rollbackRes.targetDeploymentId).toBe("dpl_target_to_restore");
      expect(rollbackRes.restoredDomain).toBe("production.myapp.com");
      expect(rollbackRes.aliasUid).toBe("al_restored_123");
    });

    it("refuses rollback when target deployment is not READY", async () => {
      mockTransport.onGet("/v13/deployments/dpl_not_ready", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "dpl_not_ready",
          url: "notready.vercel.app",
          readyState: "BUILDING"
        })
      }));

      const provider = new VercelDeploymentProvider({ transport: mockTransport });
      const logger = createLogger({ silent: true });

      await expect(
        provider.rollback(
          { targetDeploymentId: "dpl_not_ready" },
          {
            canonicalProjectRoot: tempDir,
            workingDirectory: ".",
            dryRun: false,
            logger,
            environment: {
              VERCEL_TOKEN: mockToken,
              VERCEL_PROJECT_ID: mockProjectId,
              VERCEL_ORG_ID: mockOrgId
            }
          }
        )
      ).rejects.toThrow("expected 'READY'");
    });
  });

  describe("Crash Recovery & Intent Reconciliation Protocols", () => {
    const testIntent: PreTriggerIntent = {
      intentId: "intent-reconcile-abc",
      requestFingerprint: "fingerprint-reconcile-xyz",
      projectId: mockProjectId,
      targetBranch: "main",
      commitSha: "7".repeat(40),
      targetEnvironment: "production",
      timestamp: new Date().toISOString(),
      status: "PRE_TRIGGER_INTENT"
    };

    it("reconciles intent when remote deployment matching all 5 identity checks is found", async () => {
      mockTransport.onGet("/v6/deployments", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          deployments: [
            {
              id: "dpl_reconciled_found",
              url: "reconciled.vercel.app",
              readyState: "READY",
              target: "production",
              meta: {
                launchflowIntentId: "intent-reconcile-abc",
                launchflowRequestFingerprint: "fingerprint-reconcile-xyz",
                githubCommitSha: "7".repeat(40)
              }
            }
          ]
        })
      }));

      const client = new VercelRestClient({
        token: mockToken,
        projectId: mockProjectId,
        transport: mockTransport
      });

      const res = await reconcileVercelDeploymentIntent(testIntent, client, {
        maxAttempts: 2,
        initialDelayMs: 10
      });

      expect(res.matched).toBe(true);
      expect(res.remoteDeploymentId).toBe("dpl_reconciled_found");
    });

    it("refuses to attach when candidate fails commitSha identity verification", async () => {
      mockTransport.onGet("/v6/deployments", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          deployments: [
            {
              id: "dpl_reconciled_mismatch",
              url: "mismatch.vercel.app",
              readyState: "READY",
              target: "production",
              meta: {
                launchflowIntentId: "intent-reconcile-abc",
                launchflowRequestFingerprint: "fingerprint-reconcile-xyz",
                githubCommitSha: "different-commit-sha"
              }
            }
          ]
        })
      }));

      const client = new VercelRestClient({
        token: mockToken,
        projectId: mockProjectId,
        transport: mockTransport
      });

      const res = await reconcileVercelDeploymentIntent(testIntent, client, {
        maxAttempts: 1
      });

      expect(res.matched).toBe(false);
      expect(res.reason).toContain("commitSha mismatch");
    });

    it("reconcile-attach independently validates remote deployment identity before attaching", async () => {
      mockTransport.onGet("/v13/deployments/dpl_valid_operator_id", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "dpl_valid_operator_id",
          url: "attached.vercel.app",
          readyState: "READY",
          target: "production",
          meta: {
            launchflowIntentId: "intent-reconcile-abc",
            launchflowRequestFingerprint: "fingerprint-reconcile-xyz",
            githubCommitSha: "7".repeat(40)
          }
        })
      }));

      const client = new VercelRestClient({
        token: mockToken,
        projectId: mockProjectId,
        transport: mockTransport
      });

      const attached = await reconcileAttachVercelDeployment(
        "dpl_valid_operator_id",
        testIntent,
        client
      );
      expect(attached.id).toBe("dpl_valid_operator_id");
    });

    it("reconcile-attach rejects mismatched operator deployment ID", async () => {
      mockTransport.onGet("/v13/deployments/dpl_spoofed_operator_id", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "dpl_spoofed_operator_id",
          url: "spoofed.vercel.app",
          readyState: "READY",
          meta: {
            launchflowIntentId: "other-intent"
          }
        })
      }));

      const client = new VercelRestClient({
        token: mockToken,
        projectId: mockProjectId,
        transport: mockTransport
      });

      await expect(
        reconcileAttachVercelDeployment("dpl_spoofed_operator_id", testIntent, client)
      ).rejects.toThrow(ProviderError);
    });

    it("reconcile-abort verifies zero deployments exist before allowing abort", async () => {
      mockTransport.onGet("/v6/deployments", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deployments: [] })
      }));

      const client = new VercelRestClient({
        token: mockToken,
        projectId: mockProjectId,
        transport: mockTransport
      });

      const abortRes = await reconcileAbortVercelDeployment(testIntent, client);
      expect(abortRes.canAbort).toBe(true);
    });
  });

  describe("Phase 6.3 - Vercel gitSource.repoId Integration & Repository Validation", () => {
    it("rejects deployment when Vercel project has no connected git link", async () => {
      mockTransport.onGet(`/v9/projects/${mockProjectId}`, () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: mockProjectId,
          name: "unlinked-project"
        })
      }));

      const provider = new VercelDeploymentProvider({ transport: mockTransport });
      const deployReq: DeployRequest = {
        intentId: "intent-link-missing",
        requestFingerprint: "fingerprint-link-missing",
        canonicalProjectRoot: tempDir,
        targetDirectory: ".",
        targetBranch: "test/vercel-validation",
        commitSha: "35bcc38d225b52fe07e93af634006a8944e15753",
        artifactHash: "a".repeat(64),
        target: "preview"
      };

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
          }
        })
      ).rejects.toThrow("not linked to a Git repository");
    });

    it("rejects deployment when Vercel project git link type is not github", async () => {
      mockTransport.onGet(`/v9/projects/${mockProjectId}`, () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: mockProjectId,
          name: "gitlab-project",
          link: {
            type: "gitlab",
            repo: "gitlab-repo",
            repoId: 98765
          }
        })
      }));

      const provider = new VercelDeploymentProvider({ transport: mockTransport });
      const deployReq: DeployRequest = {
        intentId: "intent-gitlab",
        requestFingerprint: "fingerprint-gitlab",
        canonicalProjectRoot: tempDir,
        targetDirectory: ".",
        targetBranch: "test/vercel-validation",
        commitSha: "35bcc38d225b52fe07e93af634006a8944e15753",
        artifactHash: "a".repeat(64),
        target: "preview"
      };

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
          }
        })
      ).rejects.toThrow("unsupported Git provider 'gitlab'");
    });

    it("rejects deployment when Vercel project git link is missing repoId", async () => {
      mockTransport.onGet(`/v9/projects/${mockProjectId}`, () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: mockProjectId,
          name: "missing-repoid",
          link: {
            type: "github",
            repo: "launchflow-vercel-sandbox",
            org: "abhijeet02singh"
          }
        })
      }));

      const provider = new VercelDeploymentProvider({ transport: mockTransport });
      const deployReq: DeployRequest = {
        intentId: "intent-missing-repoid",
        requestFingerprint: "fingerprint-missing-repoid",
        canonicalProjectRoot: tempDir,
        targetDirectory: ".",
        targetBranch: "test/vercel-validation",
        commitSha: "35bcc38d225b52fe07e93af634006a8944e15753",
        artifactHash: "a".repeat(64),
        target: "preview"
      };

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
          }
        })
      ).rejects.toThrow("missing 'repoId'");
    });

    it("rejects deployment when local git origin does not match Vercel project link", async () => {
      const gitDir = path.join(tempDir, "git-test-repo");
      fs.mkdirSync(gitDir, { recursive: true });
      execSync("git init", { cwd: gitDir, stdio: "ignore" });
      execSync("git remote add origin https://github.com/attacker/evil-repo.git", {
        cwd: gitDir,
        stdio: "ignore"
      });

      mockTransport.onGet(`/v9/projects/${mockProjectId}`, () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: mockProjectId,
          name: "launchflow-vercel-sandbox",
          link: {
            type: "github",
            repo: "launchflow-vercel-sandbox",
            repoId: 1448691567,
            org: "abhijeet02singh"
          }
        })
      }));

      const provider = new VercelDeploymentProvider({ transport: mockTransport });
      const deployReq: DeployRequest = {
        intentId: "intent-spoof",
        requestFingerprint: "fingerprint-spoof",
        canonicalProjectRoot: gitDir,
        targetDirectory: ".",
        targetBranch: "main",
        commitSha: "35bcc38d225b52fe07e93af634006a8944e15753",
        artifactHash: "a".repeat(64),
        target: "preview"
      };

      await expect(
        provider.deploy(deployReq, {
          canonicalProjectRoot: gitDir,
          workingDirectory: ".",
          dryRun: false,
          logger: createLogger({ silent: true }),
          environment: {
            VERCEL_TOKEN: mockToken,
            VERCEL_PROJECT_ID: mockProjectId,
            VERCEL_ORG_ID: mockOrgId
          }
        })
      ).rejects.toThrow("Local repository origin (attacker/evil-repo) does not match Vercel project link (abhijeet02singh/launchflow-vercel-sandbox)");
    });

    it("binds repoId into canonicalRequestFingerprint deterministically and submits gitSource.repoId", async () => {
      const expectedRepoId = 1448691567;
      const baseFingerprint = "base-request-fingerprint-123";
      const expectedCanonicalFingerprint = crypto
        .createHash("sha256")
        .update(`${baseFingerprint}:${expectedRepoId}`)
        .digest("hex");

      mockTransport.onGet(`/v9/projects/${mockProjectId}`, () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: mockProjectId,
          name: "launchflow-vercel-sandbox",
          link: {
            type: "github",
            repo: "launchflow-vercel-sandbox",
            repoId: expectedRepoId,
            org: "abhijeet02singh"
          }
        })
      }));

      let capturedPayload: any;
      mockTransport.onPost("/v13/deployments", (req) => {
        capturedPayload = JSON.parse(req.body || "{}");
        return {
          statusCode: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "dpl_repoid_success",
            url: "success.vercel.app",
            readyState: "READY",
            target: "preview",
            meta: capturedPayload.meta
          })
        };
      });

      const provider = new VercelDeploymentProvider({
        transport: mockTransport,
        dnsLookup: createMockDns("76.76.21.21"),
        pollingIntervalMs: 5
      });
      provider.verify = async (url: string) => ({
        verified: true,
        finalUrl: url,
        statusCode: 200,
        durationMs: 15,
        redirectCount: 0
      });

      const deployReq: DeployRequest = {
        intentId: "intent-canonical-fingerprint",
        requestFingerprint: baseFingerprint,
        canonicalProjectRoot: tempDir,
        targetDirectory: ".",
        targetBranch: "test/vercel-validation",
        commitSha: "35bcc38d225b52fe07e93af634006a8944e15753",
        artifactHash: "b".repeat(64),
        target: "preview"
      };

      const result = await provider.deploy(deployReq, {
        canonicalProjectRoot: tempDir,
        workingDirectory: ".",
        dryRun: false,
        logger: createLogger({ silent: true }),
        environment: {
          VERCEL_TOKEN: mockToken,
          VERCEL_PROJECT_ID: mockProjectId,
          VERCEL_ORG_ID: mockOrgId
        }
      });

      expect(result.status).toBe("READY");
      expect(result.verifiedIdentity?.repoId).toBe(expectedRepoId);
      expect(result.verifiedIdentity?.requestFingerprint).toBe(expectedCanonicalFingerprint);

      // Verify captured Vercel request payload
      expect(capturedPayload.gitSource.repoId).toBe(expectedRepoId);
      expect(capturedPayload.gitSource.type).toBe("github");
      expect(capturedPayload.gitSource.ref).toBe("test/vercel-validation");
      expect(capturedPayload.gitSource.sha).toBe("35bcc38d225b52fe07e93af634006a8944e15753");
      expect(capturedPayload.meta.githubRepoId).toBe(String(expectedRepoId));
      expect(capturedPayload.meta.launchflowRequestFingerprint).toBe(expectedCanonicalFingerprint);
    });

    it("verifyDeploymentIdentity verifies repoId matching between remote deployment meta and PreTriggerIntent", () => {
      const intentWithRepoId: PreTriggerIntent = {
        intentId: "intent-verify-repoid",
        requestFingerprint: "fingerprint-xyz",
        projectId: mockProjectId,
        targetBranch: "main",
        commitSha: "c".repeat(40),
        targetEnvironment: "preview",
        timestamp: new Date().toISOString(),
        status: "PRE_TRIGGER_INTENT",
        repoId: 1448691567
      };

      // Matching repoId
      const matchingDeployment = {
        id: "dpl_matching",
        url: "matching.vercel.app",
        readyState: "READY" as const,
        target: "preview",
        meta: {
          launchflowIntentId: "intent-verify-repoid",
          launchflowRequestFingerprint: "fingerprint-xyz",
          githubCommitSha: "c".repeat(40),
          githubRepoId: "1448691567"
        }
      };
      expect(verifyDeploymentIdentity(matchingDeployment, intentWithRepoId).verified).toBe(true);

      // Mismatched repoId
      const mismatchedDeployment = {
        ...matchingDeployment,
        meta: {
          ...matchingDeployment.meta,
          githubRepoId: "9999999999"
        }
      };
      const mismatchResult = verifyDeploymentIdentity(mismatchedDeployment, intentWithRepoId);
      expect(mismatchResult.verified).toBe(false);
      expect(mismatchResult.reason).toContain("repoId mismatch: expected '1448691567', got '9999999999'");
    });
  });

  describe("Workflow Engine Integration & Pipeline Isolation", () => {
    it("runs web pipeline plan in dry-run mode through executePipelinePlan with zero side effects", async () => {
      const plan: WorkflowExecutionPlan = createWebExecutionPlan(
        {
          provider: "vercel",
          targetDirectory: ".",
          branches: ["main"],
          packageManager: "npm",
          lintScript: null,
          typecheckScript: null,
          testScript: null,
          buildCommand: null,
          outputDirectory: null
        },
        { canonicalProjectRoot: tempDir, projectName: "test-app" }
      );

      const logger = createLogger({ silent: true });
      const report = await executePipelinePlan(plan, {
        canonicalProjectRoot: tempDir,
        workingDirectory: tempDir,
        dryRun: true,
        logger
      });

      expect(report.status).toBe("dry-run");
      const deployStep = report.stepRecords.find((s) => s.stepId === "web-deploy-vercel");
      expect(deployStep).toBeDefined();
      expect(deployStep?.status).toBe("dry-run");
      expect(deployStep?.stdoutSummary).toContain("Simulated deployment to Vercel");
    });

    it("strictly blocks external deployment in real mode when DeploymentApprovalToken is missing", async () => {
      const plan: WorkflowExecutionPlan = createWebExecutionPlan(
        {
          provider: "vercel",
          targetDirectory: ".",
          branches: ["main"],
          packageManager: "npm",
          lintScript: null,
          typecheckScript: null,
          testScript: null,
          buildCommand: null,
          outputDirectory: null
        },
        { canonicalProjectRoot: tempDir, projectName: "test-app" }
      );

      const logger = createLogger({ silent: true });
      const report = await executePipelinePlan(plan, {
        canonicalProjectRoot: tempDir,
        workingDirectory: tempDir,
        dryRun: false,
        logger
      });

      expect(report.status).toBe("failure");
      const deployStep = report.stepRecords.find((s) => s.stepId === "web-deploy-vercel");
      expect(deployStep?.status).toBe("failure");
      expect(deployStep?.error).toContain("DEPLOYMENT_APPROVAL_REQUIRED");
    });
  });
});
