import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ProviderError,
  type DeployApprovalToken,
  type PreTriggerIntent,
  type RollbackApprovalToken
} from "@launchflow/core";
import {
  parseAndValidateLaunchFlowYaml,
  validateLaunchFlowYamlConfig
} from "@launchflow/config";
import { resolveWorkspaceStateDir } from "@launchflow/snapshot-manager";
import {
  resolveCheckpointsBaseDir,
  resolveJournalsBaseDir,
  resolveLocksBaseDir,
  resolvePipelineLockDir
} from "@launchflow/workflow-engine";
import {
  clearActivePreTriggerIntent,
  getActivePreTriggerIntent,
  getLatestDeploymentRecord,
  isBlockedIpv4,
  isBlockedIpv6,
  issueDeployApprovalToken,
  issueRollbackApprovalToken,
  listDeploymentAuditEvents,
  MockHttpTransport,
  registerDefaultWebProvider,
  saveActivePreTriggerIntent,
  validateHostname,
  validateIpAddress,
  VercelDeploymentProvider,
  verifyDeploymentApprovalToken
} from "@launchflow/providers";
import { runCli } from "../apps/cli/src/index.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

describe("Phase 6.2 — Milestone 5: Vercel Hardening & Release-Readiness Audit", () => {
  let tempDir: string;
  let mockTransport: MockHttpTransport;
  let provider: VercelDeploymentProvider;

  const mockToken = "mock_secret_pat_987654321_abcdef";
  const mockProjectId = "prj_hardening_123";
  const mockOrgId = "team_hardening_123";

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-hardening-"));
    mockTransport = new MockHttpTransport();

    provider = new VercelDeploymentProvider({
      transport: mockTransport,
      dnsLookup: async () => [{ address: "76.76.21.21", family: 4 }],
      pollingIntervalMs: 5
    });

    provider.verify = async (url: string) => ({
      verified: true,
      finalUrl: url,
      statusCode: 200,
      durationMs: 20,
      redirectCount: 0
    });

    registerDefaultWebProvider(provider);

    process.env["VERCEL_TOKEN"] = mockToken;
    process.env["VERCEL_PROJECT_ID"] = mockProjectId;
    process.env["VERCEL_ORG_ID"] = mockOrgId;
    process.env["LAUNCHFLOW_STATE_DIR"] = tempDir;

    fs.writeFileSync(
      path.join(tempDir, "package.json"),
      JSON.stringify({ name: "hardening-app", version: "1.0.0" }, null, 2)
    );

    fs.writeFileSync(
      path.join(tempDir, "launchflow.yml"),
      `
name: hardening-app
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
   * 1. Production Approval Audit
   * ------------------------------------------------------------------------ */
  describe("Production Approval Security", () => {
    it("strictly blocks `launchflow run web --production` when no approval token is provided (zero API requests)", async () => {
      const outcome = await runCli(["run", "web", "--production"], { cwd: tempDir });

      expect(outcome.exitCode).toBe(1);
      expect(outcome.stderr).toContain("DEPLOYMENT_APPROVAL_REQUIRED");
      expect(outcome.stderr).toContain("Production deployment requires an explicit cryptographically signed DeployApprovalToken");
      expect(mockTransport.getRecordedRequests()).toHaveLength(0);
    });

    it("strictly blocks `launchflow run web --production --approve-deploy` without signed approval token (zero API requests)", async () => {
      const outcome = await runCli(["run", "web", "--production", "--approve-deploy"], {
        cwd: tempDir
      });

      expect(outcome.exitCode).toBe(1);
      expect(outcome.stderr).toContain("DEPLOYMENT_APPROVAL_REQUIRED");
      expect(outcome.stderr).toContain("cannot bypass production approval");
      expect(mockTransport.getRecordedRequests()).toHaveLength(0);
    });

    it("rejects preview approval token when passed to a production run", async () => {
      const previewToken = issueDeployApprovalToken(
        {
          workspaceId: path.basename(tempDir).toLowerCase(),
          canonicalProjectRoot: tempDir,
          canonicalWorkingDir: tempDir,
          provider: "vercel",
          environment: "preview",
          configHash: "0".repeat(64),
          planHash: "0".repeat(64),
          targetBranch: "main",
          commitSha: "0".repeat(40),
          artifactHash: "0".repeat(64)
        },
        { stateRootDir: tempDir }
      );

      const outcome = await runCli(
        ["run", "web", "--production", "--approval-token", JSON.stringify(previewToken)],
        { cwd: tempDir }
      );

      expect(outcome.exitCode).toBe(1);
      expect(outcome.stderr).toContain("DEPLOYMENT_APPROVAL_INVALIDATED");
      expect(outcome.stderr).toContain("Preview approval tokens cannot be used for production deployments");
    });

    it("rejects production approval token when passed to a preview run", async () => {
      const prodToken = issueDeployApprovalToken(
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

      const outcome = await runCli(
        ["run", "web", "--approval-token", JSON.stringify(prodToken)],
        { cwd: tempDir }
      );

      expect(outcome.exitCode).toBe(1);
      expect(outcome.stderr).toContain("DEPLOYMENT_APPROVAL_INVALIDATED");
      expect(outcome.stderr).toContain("DeployApprovalToken environment mismatch");
    });

    it("rejects deploy approval token with mismatched target branch", () => {
      const token = issueDeployApprovalToken(
        {
          workspaceId: path.basename(tempDir).toLowerCase(),
          canonicalProjectRoot: tempDir,
          canonicalWorkingDir: tempDir,
          provider: "vercel",
          environment: "production",
          configHash: "0".repeat(64),
          planHash: "0".repeat(64),
          targetBranch: "staging",
          commitSha: "0".repeat(40),
          artifactHash: "0".repeat(64)
        },
        { stateRootDir: tempDir }
      );

      expect(() =>
        verifyDeploymentApprovalToken(
          token,
          {
            workspaceId: path.basename(tempDir).toLowerCase(),
            canonicalProjectRoot: tempDir,
            provider: "vercel",
            expectedOperation: "deploy",
            expectedEnvironment: "production",
            targetBranch: "main"
          },
          { stateRootDir: tempDir }
        )
      ).toThrow(ProviderError);
    });
  });

  /* --------------------------------------------------------------------------
   * 2. Rollback Safety Audit
   * ------------------------------------------------------------------------ */
  describe("Rollback Safety & State Preservation", () => {
    it("refuses rollback to a deployment whose remote status is not READY", async () => {
      mockTransport.onGet("/v13/deployments/dpl_building_99", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "dpl_building_99",
          url: "app.vercel.app",
          readyState: "BUILDING",
          target: "production"
        })
      }));

      await expect(
        provider.rollback(
          { targetDeploymentId: "dpl_building_99" },
          {
            canonicalProjectRoot: tempDir,
            workingDirectory: tempDir,
            dryRun: false,
            logger: undefined,
            environment: process.env
          }
        )
      ).rejects.toThrow("Cannot rollback to deployment 'dpl_building_99' because its status is 'BUILDING'");
    });

    it("rejects rollback target domains with invalid RFC labels or trailing hyphens", async () => {
      mockTransport.onGet("/v13/deployments/dpl_ok", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "dpl_ok",
          url: "app.vercel.app",
          readyState: "READY",
          target: "production"
        })
      }));

      await expect(
        provider.rollback(
          { targetDeploymentId: "dpl_ok", targetDomain: "invalid-label-.vercel.app" },
          {
            canonicalProjectRoot: tempDir,
            workingDirectory: tempDir,
            dryRun: false,
            logger: undefined,
            environment: process.env
          }
        )
      ).rejects.toThrow(ProviderError);
    });

    it("preserves FAILED deployment state and records ROLLBACK_FAILED if post-rollback health check fails", async () => {
      mockTransport.onGet("/v13/deployments/dpl_unhealthy", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "dpl_unhealthy",
          url: "unhealthy.vercel.app",
          readyState: "READY",
          target: "production"
        })
      }));

      mockTransport.onPost("/v2/deployments/dpl_unhealthy/aliases", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          uid: "alias_unhealthy",
          alias: "unhealthy.vercel.app",
          created: "2026-11-06T12:00:00Z"
        })
      }));

      // Simulate health check failure
      provider.verify = async () => {
        throw new ProviderError(
          "HEALTH_CHECK_FAILED",
          "HTTP 502 Bad Gateway during health check",
          { statusCode: 502 },
          undefined,
          "vercel"
        );
      };

      await expect(
        provider.rollback(
          { targetDeploymentId: "dpl_unhealthy" },
          {
            canonicalProjectRoot: tempDir,
            workingDirectory: tempDir,
            dryRun: false,
            logger: undefined,
            environment: process.env
          }
        )
      ).rejects.toThrow("HTTP 502 Bad Gateway");

      // Verify that deployment record was saved with FAILED status
      const latest = getLatestDeploymentRecord(tempDir, { stateRootDir: tempDir });
      expect(latest).toBeDefined();
      expect(latest?.state).toBe("FAILED");
      expect(latest?.remoteDeploymentId).toBe("dpl_unhealthy");
      expect(latest?.verificationResult?.status).toBe("unhealthy");

      // Verify that audit event was recorded as ROLLBACK_FAILED
      const audits = listDeploymentAuditEvents(tempDir, { stateRootDir: tempDir });
      const rollbackFailed = audits.find((a) => a.eventType === "ROLLBACK_FAILED");
      expect(rollbackFailed).toBeDefined();
      expect(rollbackFailed?.remoteDeploymentId).toBe("dpl_unhealthy");
    });
  });

  /* --------------------------------------------------------------------------
   * 3. Network & SSRF Security Audit
   * ------------------------------------------------------------------------ */
  describe("SSRF Hardening & Address Validation", () => {
    it("blocks IPv4 private, loopback, link-local, carrier-grade NAT, and cloud metadata", () => {
      expect(isBlockedIpv4("127.0.0.1")).toBe(true);
      expect(isBlockedIpv4("127.255.255.255")).toBe(true);
      expect(isBlockedIpv4("0.0.0.0")).toBe(true);
      expect(isBlockedIpv4("10.0.1.25")).toBe(true);
      expect(isBlockedIpv4("172.16.0.1")).toBe(true);
      expect(isBlockedIpv4("172.31.255.255")).toBe(true);
      expect(isBlockedIpv4("192.168.1.1")).toBe(true);
      expect(isBlockedIpv4("169.254.169.254")).toBe(true);
      expect(isBlockedIpv4("100.64.0.1")).toBe(true);
      expect(isBlockedIpv4("224.0.0.1")).toBe(true);
      expect(isBlockedIpv4("255.255.255.255")).toBe(true);

      // Public routable IP should not be blocked
      expect(isBlockedIpv4("76.76.21.21")).toBe(false);
      expect(isBlockedIpv4("8.8.8.8")).toBe(false);
    });

    it("blocks IPv6 loopback, site-local, 6to4, cloud metadata, and IPv4-mapped/compatible variations", () => {
      expect(isBlockedIpv6("::1")).toBe(true);
      expect(isBlockedIpv6("::")).toBe(true);
      expect(isBlockedIpv6("fc00::1")).toBe(true);
      expect(isBlockedIpv6("fe80::1")).toBe(true);
      expect(isBlockedIpv6("fec0::1")).toBe(true); // site-local
      expect(isBlockedIpv6("2002:7f00:0001::")).toBe(true); // 6to4
      expect(isBlockedIpv6("fd00:ec2::254")).toBe(true); // AWS metadata
      expect(isBlockedIpv6("::ffff:127.0.0.1")).toBe(true); // IPv4-mapped loopback
      expect(isBlockedIpv6("::ffff:169.254.169.254")).toBe(true); // IPv4-mapped metadata
      expect(isBlockedIpv6("::127.0.0.1")).toBe(true); // IPv4-compatible loopback

      // Public IPv6 should not be blocked
      expect(isBlockedIpv6("2607:f8b0:4005:805::200e")).toBe(false);
    });

    it("validates hostname RFC constraints and rejects metadata domains", () => {
      expect(() => validateHostname("metadata.google.internal")).toThrow("strictly blocked");
      expect(() => validateHostname("instance-data.ec2.internal")).toThrow("strictly blocked");
      expect(() => validateHostname("-bad-leading.vercel.app")).toThrow(ProviderError);
      expect(() => validateHostname("bad-trailing-.vercel.app")).toThrow(ProviderError);
      expect(() => validateHostname("valid-app.vercel.app", "vercel")).not.toThrow();
    });
  });

  /* --------------------------------------------------------------------------
   * 4. Secrets Redaction & Logging Audit
   * ------------------------------------------------------------------------ */
  describe("Secrets Redaction & Sanitization", () => {
    it("redacts VERCEL_TOKEN and Bearer headers from client errors and URLs", () => {
      const client = provider.createClient({ customSecrets: ["my_top_secret_database_password"] });
      const rawText = `Request with Authorization: Bearer ${mockToken} and password my_top_secret_database_password`;
      const sanitized = client.redact(rawText);

      expect(sanitized).not.toContain(mockToken);
      expect(sanitized).not.toContain("my_top_secret_database_password");
      expect(sanitized).toContain("[REDACTED_VERCEL_TOKEN]");
      expect(sanitized).toContain("[REDACTED_SECRET]");
    });
  });

  /* --------------------------------------------------------------------------
   * 5. Zero-Network Dry-Run Audit
   * ------------------------------------------------------------------------ */
  describe("Zero-Network Dry-Run Guarantee", () => {
    it("guarantees `launchflow run web --dry-run` performs 0 API calls, 0 health checks, and 0 remote mutations", async () => {
      let dnsLookupCalled = false;
      const zeroDnsProvider = new VercelDeploymentProvider({
        transport: mockTransport,
        dnsLookup: async () => {
          dnsLookupCalled = true;
          return [{ address: "76.76.21.21", family: 4 }];
        }
      });
      registerDefaultWebProvider(zeroDnsProvider);

      const outcome = await runCli(["run", "web", "--dry-run"], { cwd: tempDir });

      expect(outcome.exitCode).toBe(0);
      expect(outcome.stdout).toContain("[dry-run]");
      expect(mockTransport.getRecordedRequests()).toHaveLength(0);
      expect(dnsLookupCalled).toBe(false);
    });
  });

  /* --------------------------------------------------------------------------
   * 6. Credential Error Classification Audit
   * ------------------------------------------------------------------------ */
  describe("Credential & Project Error Classification", () => {
    it("distinguishes missing credentials (PROVIDER_CREDENTIALS_MISSING)", async () => {
      const result = await provider.validate({
        canonicalProjectRoot: tempDir,
        workingDirectory: tempDir,
        environment: {} // Empty environment: missing VERCEL_TOKEN, VERCEL_PROJECT_ID, VERCEL_ORG_ID
      });

      expect(result.valid).toBe(false);
      expect(result.missingSecretNames).toContain("VERCEL_TOKEN");
      expect(result.missingSecretNames).toContain("VERCEL_PROJECT_ID");
      expect(result.missingSecretNames).toContain("VERCEL_ORG_ID");
    });

    it("distinguishes rejected/invalid credentials (PROVIDER_AUTHENTICATION_FAILED on HTTP 401/403)", async () => {
      mockTransport.onGet("/v13/deployments/dpl_auth_fail", () => ({
        statusCode: 401,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          error: { code: "UNAUTHORIZED", message: "Invalid personal access token" }
        })
      }));

      const client = provider.createClient();
      await expect(client.getDeployment("dpl_auth_fail")).rejects.toThrow(ProviderError);

      try {
        await client.getDeployment("dpl_auth_fail");
      } catch (err: unknown) {
        const pErr = err as ProviderError;
        expect(pErr.providerErrorCode).toBe("PROVIDER_AUTHENTICATION_FAILED");
        expect(pErr.message).toContain("401");
        expect(pErr.message).not.toContain(mockToken);
      }
    });

    it("distinguishes non-existent/inaccessible project (PROVIDER_CONFIG_INVALID on HTTP 404)", async () => {
      mockTransport.onGet("/v13/deployments/dpl_not_found", () => ({
        statusCode: 404,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          error: { code: "NOT_FOUND", message: "Deployment does not exist" }
        })
      }));

      const client = provider.createClient();
      try {
        await client.getDeployment("dpl_not_found");
      } catch (err: unknown) {
        const pErr = err as ProviderError;
        expect(pErr.providerErrorCode).toBe("PROVIDER_CONFIG_INVALID");
        expect(pErr.message).toContain("404");
        expect(pErr.message).toContain("Vercel resource not found");
      }
    });
  });

  /* --------------------------------------------------------------------------
   * 7. LaunchFlow Configuration Schema Validation
   * ------------------------------------------------------------------------ */
  describe("LaunchFlow Configuration Schema Validation", () => {
    it("validates the genuine supported launchflow.yml configuration with test/vercel-validation branch", () => {
      const genuineYaml = `
name: launchflow-validation-app
project:
  type: web
  framework: react-vite
  packageManager: pnpm
triggers:
  ci:
    - push
    - pull_request
  web:
    branches:
      - test/vercel-validation
web:
  enabled: true
  provider: vercel
  targetDirectory: .
  build:
    command: pnpm build
    output: dist
`;
      const config = parseAndValidateLaunchFlowYaml(genuineYaml);
      expect(config.name).toBe("launchflow-validation-app");
      expect(config.project.framework).toBe("react-vite");
      expect(config.triggers.web?.branches).toEqual(["test/vercel-validation"]);
      expect(config.web?.provider).toBe("vercel");
      expect(config.web?.build.command).toBe("pnpm build");
      expect(config.web?.build.output).toBe("dist");
    });

    it("rejects invented configuration fields (e.g. version, workspace, targets) and fails fast", () => {
      const inventedYaml = `
version: "1.0"
workspace:
  name: "launchflow-validation-app"
  root: "."
targets:
  web:
    provider: "vercel"
`;
      expect(() => parseAndValidateLaunchFlowYaml(inventedYaml)).toThrowError(
        /Invalid launchflow\.yml configuration/
      );
    });

    it("rejects embedded secret values or tokens inside launchflow.yml", () => {
      const secretYaml = `
name: launchflow-validation-app
project:
  type: web
  framework: react-vite
  packageManager: pnpm
triggers:
  ci:
    - push
  web:
    branches:
      - test/vercel-validation
web:
  enabled: true
  provider: vercel
  targetDirectory: .
  build:
    command: pnpm build --token Bearer secret_pat_1234567890abcdef
    output: dist
`;
      expect(() => parseAndValidateLaunchFlowYaml(secretYaml)).toThrowError(
        /launchflow\.yml must never contain embedded secret values or tokens/
      );
    });
  });

  /* --------------------------------------------------------------------------
   * 8. State Directory, Lock, and Intent Resolution
   * ------------------------------------------------------------------------ */
  describe("Workspace State Directory & Storage Locations", () => {
    it("resolves pipeline locks, journals, and checkpoints inside projectRoot/.launchflow", () => {
      const locksDir = resolveLocksBaseDir(tempDir);
      const webLockDir = resolvePipelineLockDir(tempDir, "web");
      const journalsDir = resolveJournalsBaseDir(tempDir);
      const checkpointsDir = resolveCheckpointsBaseDir(tempDir);

      expect(locksDir).toBe(path.join(tempDir, ".launchflow", "locks"));
      expect(webLockDir).toBe(path.join(tempDir, ".launchflow", "locks", "pipeline-web.lock"));
      expect(journalsDir).toBe(path.join(tempDir, ".launchflow", "journals"));
      expect(checkpointsDir).toBe(path.join(tempDir, ".launchflow", "checkpoints"));
    });

    it("resolves workspace state directory (deployments, intents, audit logs) outside project root by default", () => {
      // Temporarily remove test override to check default OS state resolver behavior
      const testOverride = process.env["LAUNCHFLOW_STATE_DIR"];
      delete process.env["LAUNCHFLOW_STATE_DIR"];

      try {
        const defaultStateDir = resolveWorkspaceStateDir(tempDir);
        // By default, stateDir is outside project root to keep user workspaces clean
        expect(defaultStateDir.startsWith(tempDir)).toBe(false);

        if (process.platform === "win32" && process.env["LOCALAPPDATA"]) {
          expect(defaultStateDir.startsWith(process.env["LOCALAPPDATA"])).toBe(true);
        }
      } finally {
        if (testOverride) {
          process.env["LAUNCHFLOW_STATE_DIR"] = testOverride;
        }
      }

      // Verify that active-web-intent.json is stored under the resolved workspace state directory
      const activeStateDir = resolveWorkspaceStateDir(tempDir);
      const testIntent: PreTriggerIntent = {
        intentId: "intent-state-test-01",
        requestFingerprint: "fp-state-test-01",
        provider: "vercel",
        targetEnvironment: "preview",
        canonicalProjectRoot: tempDir,
        commitSha: "c0ffee123456",
        branch: "test/vercel-validation",
        recordedAt: new Date().toISOString(),
        status: "INTENT_PENDING"
      };

      saveActivePreTriggerIntent(tempDir, testIntent);
      const retrieved = getActivePreTriggerIntent(tempDir);
      expect(retrieved).not.toBeNull();
      expect(retrieved?.intentId).toBe("intent-state-test-01");

      const expectedIntentPath = path.join(activeStateDir, "deployments", "active-web-intent.json");
      expect(fs.existsSync(expectedIntentPath)).toBe(true);

      // Clean up intent
      clearActivePreTriggerIntent(tempDir);
      expect(getActivePreTriggerIntent(tempDir)).toBeNull();
      expect(fs.existsSync(expectedIntentPath)).toBe(false);
    });
  });
});
