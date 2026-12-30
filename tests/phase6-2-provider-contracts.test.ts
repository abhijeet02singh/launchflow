import { describe, expect, it, beforeEach } from "vitest";
import {
  DEPLOYMENT_STATUSES,
  DEPLOYMENT_TARGETS,
  ProviderError,
  type DeployRequest,
  type DeployResult,
  type PreTriggerIntent,
  type RollbackRequest,
  type RollbackResult,
  type WebDeploymentProvider,
  type ProviderContext
} from "@launchflow/core";
import {
  WebProviderRegistry,
  getDefaultProviderRegistry,
  registerDefaultWebProvider,
  resolveWebProvider
} from "@launchflow/providers";
import { createLogger } from "@launchflow/logger";

function createMockProvider(overrides: Partial<WebDeploymentProvider> = {}): WebDeploymentProvider {
  return {
    provider: "vercel",
    displayName: "Vercel",
    capabilities: {
      supportsPreview: true,
      supportsRollback: true,
      supportsHealthCheck: true,
      supportsCancellation: true
    },
    prepare: async (_ctx: ProviderContext) => ({
      success: true,
      frameworkDetected: "nextjs",
      warnings: []
    }),
    validate: async (_ctx: ProviderContext) => ({
      valid: true,
      missingSecretNames: [],
      errorMessages: []
    }),
    deploy: async (req: DeployRequest, _ctx: ProviderContext): Promise<DeployResult> => ({
      remoteDeploymentId: "dpl_mock123",
      deploymentUrl: "https://my-app.vercel.app",
      target: req.target,
      status: "READY",
      durationMs: 1250,
      verifiedIdentity: {
        intentId: req.intentId,
        requestFingerprint: req.requestFingerprint,
        projectId: "prj_mock123",
        commitSha: req.commitSha,
        target: req.target
      }
    }),
    verify: async (url: string, _ctx: ProviderContext) => ({
      verified: true,
      finalUrl: url,
      statusCode: 200,
      durationMs: 80,
      redirectCount: 0
    }),
    cancel: async (deploymentId: string, _ctx: ProviderContext) => ({
      cancelled: true,
      remoteDeploymentId: deploymentId
    }),
    rollback: async (req: RollbackRequest, _ctx: ProviderContext): Promise<RollbackResult> => ({
      targetDeploymentId: req.targetDeploymentId,
      restoredDomain: "my-app.vercel.app",
      aliasUid: "al_mock123",
      status: "READY",
      durationMs: 400
    }),
    status: async (deploymentId: string, _ctx: ProviderContext) => ({
      remoteDeploymentId: deploymentId,
      status: "READY",
      deploymentUrl: "https://my-app.vercel.app"
    }),
    ...overrides
  };
}

describe("Phase 6.2 - Provider Contracts & Registry", () => {
  let registry: WebProviderRegistry;

  beforeEach(() => {
    registry = new WebProviderRegistry();
    getDefaultProviderRegistry().clear();
  });

  describe("WebProviderRegistry", () => {
    it("registers and retrieves a provider adapter", () => {
      const mock = createMockProvider();
      registry.register(mock);

      expect(registry.has("vercel")).toBe(true);
      expect(registry.get("vercel")).toBe(mock);
      expect(registry.resolve("vercel")).toBe(mock);
      expect(registry.listSupported()).toEqual(["vercel"]);
    });

    it("throws ProviderError when resolving an unregistered provider", () => {
      expect(() => registry.resolve("netlify")).toThrow(ProviderError);

      try {
        registry.resolve("netlify");
      } catch (err: unknown) {
        expect(err).toBeInstanceOf(ProviderError);
        const pErr = err as ProviderError;
        expect(pErr.providerErrorCode).toBe("PROVIDER_NOT_REGISTERED");
        expect(pErr.details.provider).toBe("netlify");
        expect(pErr.message).toContain("Web deployment provider 'netlify' is not registered");
      }
    });

    it("handles multiple registered providers deterministically", () => {
      const vercelMock = createMockProvider({ provider: "vercel", displayName: "Vercel" });
      const netlifyMock = createMockProvider({ provider: "netlify", displayName: "Netlify" });

      registry.register(vercelMock);
      registry.register(netlifyMock);

      expect(registry.listSupported()).toEqual(["netlify", "vercel"]);
      expect(registry.resolve("vercel").displayName).toBe("Vercel");
      expect(registry.resolve("netlify").displayName).toBe("Netlify");
    });

    it("clears registered providers cleanly", () => {
      registry.register(createMockProvider());
      expect(registry.has("vercel")).toBe(true);
      registry.clear();
      expect(registry.has("vercel")).toBe(false);
      expect(registry.listSupported()).toEqual([]);
    });

    it("operates correctly via default global registry helpers", () => {
      const mock = createMockProvider();
      registerDefaultWebProvider(mock);

      expect(resolveWebProvider("vercel")).toBe(mock);
      expect(getDefaultProviderRegistry().listSupported()).toEqual(["vercel"]);
    });
  });

  describe("Provider Contracts & Lifecycle Invariants", () => {
    it("defines valid deployment statuses and targets", () => {
      expect(DEPLOYMENT_STATUSES).toEqual([
        "QUEUED",
        "BUILDING",
        "READY",
        "FAILED",
        "CANCELLED",
        "UNKNOWN"
      ]);
      expect(DEPLOYMENT_TARGETS).toEqual(["preview", "production"]);
    });

    it("executes lifecycle methods on WebDeploymentProvider compliant adapter", async () => {
      const provider = createMockProvider();
      const logger = createLogger({ silent: true });
      const ctx: ProviderContext = {
        canonicalProjectRoot: "C:/projects/web",
        workingDirectory: "C:/projects/web",
        dryRun: false,
        logger
      };

      const prepareResult = await provider.prepare(ctx);
      expect(prepareResult.success).toBe(true);
      expect(prepareResult.frameworkDetected).toBe("nextjs");

      const validateResult = await provider.validate(ctx);
      expect(validateResult.valid).toBe(true);

      const deployRequest: DeployRequest = {
        intentId: "intent-123",
        requestFingerprint: "fingerprint-abc",
        canonicalProjectRoot: "C:/projects/web",
        targetDirectory: ".",
        targetBranch: "main",
        commitSha: "a".repeat(40),
        artifactHash: "b".repeat(64),
        target: "production"
      };

      const deployResult = await provider.deploy(deployRequest, ctx);
      expect(deployResult.remoteDeploymentId).toBe("dpl_mock123");
      expect(deployResult.status).toBe("READY");
      expect(deployResult.verifiedIdentity?.intentId).toBe("intent-123");
      expect(deployResult.verifiedIdentity?.requestFingerprint).toBe("fingerprint-abc");

      const verifyResult = await provider.verify(deployResult.deploymentUrl, ctx);
      expect(verifyResult.verified).toBe(true);
      expect(verifyResult.statusCode).toBe(200);

      const rollbackResult = await provider.rollback(
        { targetDeploymentId: "dpl_mock123", targetDomain: "my-app.vercel.app" },
        ctx
      );
      expect(rollbackResult.status).toBe("READY");
      expect(rollbackResult.targetDeploymentId).toBe("dpl_mock123");

      const cancelResult = await provider.cancel("dpl_mock123", ctx);
      expect(cancelResult.cancelled).toBe(true);
    });

    it("verifies pre-trigger intent typing", () => {
      const intent: PreTriggerIntent = {
        intentId: "intent-uuid-456",
        requestFingerprint: "req-hash-789",
        projectId: "prj_vercel_1",
        targetBranch: "main",
        commitSha: "c".repeat(40),
        targetEnvironment: "production",
        timestamp: "2026-11-06T12:00:00.000Z",
        status: "PRE_TRIGGER_INTENT"
      };

      expect(intent.status).toBe("PRE_TRIGGER_INTENT");
      expect(intent.targetEnvironment).toBe("production");
    });
  });
});

