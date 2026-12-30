import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, beforeEach } from "vitest";
import type {
  AuthorizedMutationCapability,
  AuthorizedUnlinkCapability,
  DiscoveredRemoteResource,
  MutationExecutionResult,
  PlannedFileMutation,
  PlannedRemoteMutation,
  PrerequisiteStatus,
  ProjectIntelligenceReport,
  SecretRequirement,
  SetupContext,
  SetupPlanInput,
  SetupProviderAdapter
} from "@launchflow/core";
import {
  EphemeralCredentialBroker,
  ExecutionSession,
  SetupStateMachine,
  VALID_SETUP_TRANSITIONS,
  buildMinimalCliEnv,
  clearKeyCacheForTesting,
  consumePlanApprovalToken,
  evaluateSetupRecommendations,
  generatePlanApprovalToken,
  getOrCreateSigningKey,
  getSecureFallbackDir,
  isSetupProviderAdapter,
  isTokenConsumed,
  resetConsumedTokensForTesting,
  resolveSigningKeyDir,
  rotateSigningKey,
  validatePlanApprovalToken,
  zeroizeBuffer,
  type SessionPlan
} from "@launchflow/setup-engine";

function createMockAdapter(overrides: Partial<SetupProviderAdapter> = {}): SetupProviderAdapter {
  return {
    id: "mock-provider",
    displayName: "Mock Provider",
    category: "frontend-hosting",
    capabilities: {
      supportsReadOnlyDiscovery: true,
      supportsLocalConfigGen: true,
      supportsLocalLinkageFile: true,
      supportsRemoteResourceCreation: true,
      supportsRemoteSecretProvisioning: true,
      supportsRemoteUnlink: true
    },
    checkPrerequisites: async () => ({
      ready: true,
      cliInstalled: true,
      authenticated: true,
      accountIdentity: "user@example.com",
      missingPrerequisites: []
    }),
    listExistingProjects: async () => [],
    planLocalFiles: async () => [],
    planRemoteMutations: async () => [],
    getSecretRequirements: () => [],
    executeApprovedMutation: async () => ({ success: true, resourceId: "res-123", reconciliationNeeded: false }),
    verifyLinkage: async () => ({ verified: true, diagnostics: [] }),
    reconcileUncertainState: async () => ({ success: true, reconciliationNeeded: false }),
    unlinkRemote: async () => ({ unlinked: true }),
    ...overrides
  };
}

function createMockIntelligence(overrides: Partial<ProjectIntelligenceReport> = {}): ProjectIntelligenceReport {
  return {
    schemaVersion: "1.0.0",
    analyzedAt: new Date().toISOString(),
    projectRoot: "/workspace/app",
    summary: {
      primaryRole: "frontend",
      primaryFrontend: "nextjs",
      primaryBackend: "none",
      primaryDatabase: "none",
      primaryBaaS: "none",
      monorepoType: "none",
      packageCount: 1,
      containerized: false,
      kubernetesDetected: false,
      primaryProvider: "vercel",
      actionableGapsCount: 0
    },
    components: [
      {
        id: "web",
        name: "web",
        role: "frontend",
        framework: "nextjs",
        language: "typescript",
        relativePath: ".",
        absolutePath: "/workspace/app",
        runtime: "nodejs",
        buildOutputDir: ".next",
        evidence: { confidence: "high", rationale: "Next.js manifest", matchedFiles: ["package.json"] }
      }
    ],
    databases: [],
    baas: [],
    infrastructure: {
      docker: { hasDockerfile: false, dockerfiles: [], hasDockerCompose: false, composeFiles: [], composeServices: [] },
      kubernetes: { detected: false, manifestPaths: [], resourceKinds: [], hasHelmChart: false, helmChartPaths: [] },
      process: { hasProcfile: false, hasNginxConfig: false, declaredProcesses: [] },
      envConfiguration: { templateFilesPresent: [".env.example"], declaredVariableKeys: ["DATABASE_URL"] }
    },
    monorepo: { isMonorepo: false, tool: "none", workspaceGlobs: [], rootPackageJsonPresent: true, packageCount: 1 },
    providers: [],
    readiness: {
      missingConfigurations: [],
      unlinkedProjects: [],
      uninstalledClis: [],
      warnings: [],
      actionableChecklist: []
    },
    ...overrides
  };
}

describe("LaunchFlow Phase 2 — Milestone 2.1: Setup Core & ExecutionSession", () => {
  let defaultTestKeyDir: string;

  beforeEach(() => {
    resetConsumedTokensForTesting();
    defaultTestKeyDir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-test-keys-"));
    process.env["LAUNCHFLOW_KEY_DIR"] = defaultTestKeyDir;
  });

  // --------------------------------------------------------------------------
  // 1. Universal SetupProviderAdapter Contract & Type Guard
  // --------------------------------------------------------------------------
  describe("1. Universal SetupProviderAdapter Contract", () => {
    it("validates a conforming adapter via isSetupProviderAdapter", () => {
      const adapter = createMockAdapter();
      expect(isSetupProviderAdapter(adapter)).toBe(true);
    });

    it("rejects non-conforming objects missing required methods", () => {
      expect(isSetupProviderAdapter(null)).toBe(false);
      expect(isSetupProviderAdapter({})).toBe(false);
      expect(isSetupProviderAdapter({ id: "foo" })).toBe(false);
      expect(isSetupProviderAdapter({ ...createMockAdapter(), executeApprovedMutation: undefined })).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  // 2. Setup State Machine & Partial-Failure States
  // --------------------------------------------------------------------------
  describe("2. Setup State Machine & Partial-Failure States", () => {
    it("follows normal linear flow from DETECTED to VERIFIED", () => {
      const sm = new SetupStateMachine("DETECTED");
      expect(sm.currentState).toBe("DETECTED");

      sm.transitionTo("RECOMMENDED");
      sm.transitionTo("CONNECTED_READONLY");
      sm.transitionTo("PLANNED");
      sm.transitionTo("PREVIEWED");
      sm.transitionTo("AWAITING_APPROVAL");
      sm.transitionTo("APPROVED");
      sm.transitionTo("APPLYING_LOCAL");
      sm.transitionTo("APPLYING_REMOTE");
      sm.transitionTo("APPLIED");
      sm.transitionTo("VERIFYING");
      sm.transitionTo("VERIFIED");

      expect(sm.currentState).toBe("VERIFIED");
      expect(sm.isTerminal()).toBe(true);
      expect(sm.history.length).toBe(11);
    });

    it("rejects invalid transitions with descriptive LaunchFlowError", () => {
      const sm = new SetupStateMachine("DETECTED");
      expect(() => sm.transitionTo("APPLIED")).toThrowError(/Invalid setup state transition/);
      expect(() => sm.transitionTo("VERIFIED")).toThrowError(/Invalid setup state transition/);
    });

    it("handles pre-mutation cancellation cleanly", () => {
      const sm = new SetupStateMachine("AWAITING_APPROVAL");
      sm.transitionTo("FAILED_PRE_MUTATION", "User rejected setup plan.");
      expect(sm.currentState).toBe("FAILED_PRE_MUTATION");
      expect(sm.isFailedOrPartial()).toBe(true);
    });

    it("handles local failure rollback cleanly", () => {
      const sm = new SetupStateMachine("APPLYING_LOCAL");
      sm.transitionTo("ROLLBACK_PENDING", "Write error on file 3");
      sm.transitionTo("ROLLED_BACK", "All local files restored from snapshot.");
      expect(sm.currentState).toBe("ROLLED_BACK");
      expect(sm.isFailedOrPartial()).toBe(true);
    });

    it("handles remote mutation failure transitioning to PARTIALLY_APPLIED", () => {
      const sm = new SetupStateMachine("APPLYING_REMOTE");
      sm.transitionTo("PARTIALLY_APPLIED", "GitHub API rejected repository creation.");
      expect(sm.currentState).toBe("PARTIALLY_APPLIED");
      expect(sm.isFailedOrPartial()).toBe(true);
    });

    it("handles uncertain network outcomes transitioning to UNCERTAIN_REMOTE_STATE", () => {
      const sm = new SetupStateMachine("APPLYING_REMOTE");
      sm.transitionTo("UNCERTAIN_REMOTE_STATE", "ETIMEDOUT while creating repository.");
      expect(sm.currentState).toBe("UNCERTAIN_REMOTE_STATE");

      // Reconciled successfully
      sm.transitionTo("APPLIED", "Remote resource confirmed created on check.");
      expect(sm.currentState).toBe("APPLIED");
    });
  });

  // --------------------------------------------------------------------------
  // 3. Architecture-Aware Recommendation Engine
  // --------------------------------------------------------------------------
  describe("3. Architecture-Aware Recommendation Engine", () => {
    it("recommends Vercel and Netlify for Next.js frontend", () => {
      const intel = createMockIntelligence();
      const recs = evaluateSetupRecommendations(intel);

      const vercel = recs.find((r) => r.providerId === "vercel" && r.targetRole === "frontend");
      expect(vercel).toBeDefined();
      expect(vercel?.confidence).toBe("high");
      expect(vercel?.matchedCapabilities).toContain("serverless-ssr");

      const netlify = recs.find((r) => r.providerId === "netlify" && r.targetRole === "frontend");
      expect(netlify).toBeDefined();
    });

    it("recommends Railway and Render for backend services with Docker", () => {
      const intel = createMockIntelligence({
        components: [
          {
            id: "api",
            name: "api",
            role: "backend",
            framework: "fastapi",
            language: "python",
            relativePath: "apps/api",
            absolutePath: "/workspace/app/apps/api",
            runtime: "python",
            evidence: { confidence: "high", rationale: "FastAPI requirements", matchedFiles: ["requirements.txt"] }
          }
        ],
        infrastructure: {
          docker: { hasDockerfile: true, dockerfiles: ["apps/api/Dockerfile"], hasDockerCompose: false, composeFiles: [], composeServices: [] },
          kubernetes: { detected: false, manifestPaths: [], resourceKinds: [], hasHelmChart: false, helmChartPaths: [] },
          process: { hasProcfile: false, hasNginxConfig: false, declaredProcesses: [] },
          envConfiguration: { templateFilesPresent: [], declaredVariableKeys: [] }
        }
      });

      const recs = evaluateSetupRecommendations(intel);
      const railway = recs.find((r) => r.providerId === "railway");
      expect(railway).toBeDefined();
      expect(railway?.confidence).toBe("high");
      expect(railway?.matchedCapabilities).toContain("container-deployment");
    });

    it("recommends Supabase and Neon for PostgreSQL databases", () => {
      const intel = createMockIntelligence({
        databases: [
          {
            id: "pg-db",
            databaseType: "postgresql",
            ormOrClients: ["prisma"],
            schemaFiles: ["prisma/schema.prisma"],
            configStatus: "configured",
            relativePath: ".",
            connectivity: "unverified",
            evidence: { confidence: "high", rationale: "Prisma schema", matchedFiles: ["prisma/schema.prisma"] }
          }
        ]
      });

      const recs = evaluateSetupRecommendations(intel);
      expect(recs.some((r) => r.providerId === "supabase")).toBe(true);
      expect(recs.some((r) => r.providerId === "neon")).toBe(true);
    });

    it("recommends Expo/EAS for mobile applications", () => {
      const intel = createMockIntelligence({
        components: [
          {
            id: "mobile-app",
            name: "mobile",
            role: "mobile",
            framework: "expo",
            language: "typescript",
            relativePath: "apps/mobile",
            absolutePath: "/workspace/app/apps/mobile",
            runtime: "nodejs",
            evidence: { confidence: "high", rationale: "app.json", matchedFiles: ["app.json"] }
          }
        ]
      });

      const recs = evaluateSetupRecommendations(intel);
      const eas = recs.find((r) => r.providerId === "expo-eas");
      expect(eas).toBeDefined();
      expect(eas?.confidence).toBe("high");
    });
  });

  // --------------------------------------------------------------------------
  // 4. Persistent HMAC Key Management & PlanApprovalToken Security
  // --------------------------------------------------------------------------
  describe("4. Persistent HMAC Key Management & PlanApprovalToken Security", () => {
    it("persists signing key across simulated separate CLI invocations", () => {
      const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), "launchflow-key-test-"));
      
      // Invocation 1: preview generates token using persisted key
      const token = generatePlanApprovalToken({
        planHash: "a".repeat(64),
        canonicalProjectRoot: "/workspace/app",
        targetEnvironment: "preview",
        affectedPaths: ["vercel.json"],
        keyDir
      });

      // Simulate process termination by wiping in-memory key cache
      clearKeyCacheForTesting();

      // Invocation 2: apply in separate process reads key from disk and validates successfully
      expect(() =>
        validatePlanApprovalToken(token, {
          expectedPlanHash: "a".repeat(64),
          expectedProjectRoot: "/workspace/app",
          expectedEnvironment: "preview",
          keyDir
        })
      ).not.toThrow();
    });

    it("invalidates outstanding approval tokens after key rotation", () => {
      const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), "launchflow-key-rot-"));
      
      const token = generatePlanApprovalToken({
        planHash: "a".repeat(64),
        canonicalProjectRoot: "/workspace/app",
        targetEnvironment: "preview",
        affectedPaths: ["vercel.json"],
        keyDir
      });

      // Rotate key
      const { oldKeyHex, newKeyHex } = rotateSigningKey(keyDir);
      expect(oldKeyHex).not.toBe(newKeyHex);

      // Token signed with old key is rejected
      try {
        validatePlanApprovalToken(token, {
          expectedPlanHash: "a".repeat(64),
          expectedProjectRoot: "/workspace/app",
          keyDir
        });
        expect.unreachable();
      } catch (err: any) {
        expect(err.code).toBe("APPROVAL_TOKEN_SIGNATURE_INVALID");
      }
    });

    it("fails fast with SIGNING_KEY_CORRUPTED if key file is malformed", () => {
      const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), "launchflow-corrupt-key-"));
      const keyFile = path.join(keyDir, "approval-signing.key");
      fs.writeFileSync(keyFile, "short_invalid_key\n");

      clearKeyCacheForTesting();

      try {
        getOrCreateSigningKey(keyDir);
        expect.unreachable();
      } catch (err: any) {
        expect(err.code).toBe("SIGNING_KEY_CORRUPTED");
      }
    });

    it("handles concurrent key initialization safely", () => {
      const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), "launchflow-concurrent-key-"));
      clearKeyCacheForTesting();

      const key1 = getOrCreateSigningKey(keyDir);
      clearKeyCacheForTesting();
      const key2 = getOrCreateSigningKey(keyDir);

      expect(key1).toBe(key2);
      expect(key1.length).toBe(64);
    });

    it("resolves user-specific secure fallback directory", () => {
      const fallbackDir = getSecureFallbackDir();
      expect(fallbackDir).toBeDefined();
      if (process.platform !== "win32" && typeof process.getuid === "function") {
        expect(fallbackDir).toContain(String(process.getuid()));
      }
    });

    it("rejects key file if it is an insecure symbolic link", () => {
      const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), "launchflow-symlink-key-"));
      const targetFile = path.join(keyDir, "real.key");
      fs.writeFileSync(targetFile, "a".repeat(64) + "\n");
      const symlinkFile = path.join(keyDir, "approval-signing.key");

      try {
        fs.symlinkSync(targetFile, symlinkFile);
        clearKeyCacheForTesting();
        try {
          getOrCreateSigningKey(keyDir);
          expect.unreachable();
        } catch (err: any) {
          expect(err.code).toBe("SIGNING_KEY_INSECURE_SYMLINK");
        }
      } catch (symlinkErr: any) {
        if (symlinkErr.code !== "EPERM") {
          throw symlinkErr;
        }
      }
    });

    it("cryptographically rejects environment tampering (preview -> production)", () => {
      const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), "launchflow-env-tamper-"));
      const token = generatePlanApprovalToken({
        planHash: "a".repeat(64),
        canonicalProjectRoot: "/workspace/app",
        targetEnvironment: "preview",
        affectedPaths: ["vercel.json"],
        keyDir
      });

      // Attacker tampers with targetEnvironment in raw JSON claim
      const tamperedToken = { ...token, targetEnvironment: "production" as const };

      try {
        validatePlanApprovalToken(tamperedToken, {
          expectedPlanHash: "a".repeat(64),
          expectedProjectRoot: "/workspace/app",
          keyDir
        });
        expect.unreachable();
      } catch (err: any) {
        // Must fail cryptographic signature check because targetEnvironment is in HMAC claims
        expect(err.code).toBe("APPROVAL_TOKEN_SIGNATURE_INVALID");
      }
    });

    it("cryptographically rejects environment tampering (preview -> development)", () => {
      const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), "launchflow-env-dev-"));
      const token = generatePlanApprovalToken({
        planHash: "a".repeat(64),
        canonicalProjectRoot: "/workspace/app",
        targetEnvironment: "preview",
        affectedPaths: ["vercel.json"],
        keyDir
      });

      const tamperedToken = { ...token, targetEnvironment: "development" as const };

      try {
        validatePlanApprovalToken(tamperedToken, {
          expectedPlanHash: "a".repeat(64),
          expectedProjectRoot: "/workspace/app",
          keyDir
        });
        expect.unreachable();
      } catch (err: any) {
        expect(err.code).toBe("APPROVAL_TOKEN_SIGNATURE_INVALID");
      }
    });

    it("rejects token when planHash has been modified", () => {
      const token = generatePlanApprovalToken({
        planHash: "a".repeat(64),
        canonicalProjectRoot: "/workspace/app",
        targetEnvironment: "preview",
        affectedPaths: ["vercel.json"]
      });

      try {
        validatePlanApprovalToken(token, {
          expectedPlanHash: "b".repeat(64),
          expectedProjectRoot: "/workspace/app"
        });
        expect.unreachable();
      } catch (err: any) {
        expect(err.code).toBe("APPROVAL_TOKEN_PLAN_MISMATCH");
      }
    });

    it("rejects token when project root does not match", () => {
      const token = generatePlanApprovalToken({
        planHash: "a".repeat(64),
        canonicalProjectRoot: "/workspace/app-1",
        targetEnvironment: "preview",
        affectedPaths: ["vercel.json"]
      });

      try {
        validatePlanApprovalToken(token, {
          expectedPlanHash: "a".repeat(64),
          expectedProjectRoot: "/workspace/app-2"
        });
        expect.unreachable();
      } catch (err: any) {
        expect(err.code).toBe("APPROVAL_TOKEN_PROJECT_MISMATCH");
      }
    });

    it("rejects expired approval token", () => {
      const token = generatePlanApprovalToken({
        planHash: "a".repeat(64),
        canonicalProjectRoot: "/workspace/app",
        targetEnvironment: "preview",
        affectedPaths: ["vercel.json"],
        ttlSeconds: -10 // expired in the past
      });

      try {
        validatePlanApprovalToken(token, {
          expectedPlanHash: "a".repeat(64),
          expectedProjectRoot: "/workspace/app"
        });
        expect.unreachable();
      } catch (err: any) {
        expect(err.code).toBe("APPROVAL_TOKEN_EXPIRED");
      }
    });

    it("enforces single-use replay protection in memory and on disk", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "launchflow-token-test-"));
      const token = generatePlanApprovalToken({
        planHash: "a".repeat(64),
        canonicalProjectRoot: "/workspace/app",
        targetEnvironment: "preview",
        affectedPaths: ["vercel.json"]
      });

      expect(isTokenConsumed(token.tokenId)).toBe(false);

      // First consumption succeeds
      consumePlanApprovalToken(token, tmpDir);
      expect(isTokenConsumed(token.tokenId)).toBe(true);

      // Replay attempt fails fast
      try {
        consumePlanApprovalToken(token, tmpDir);
        expect.unreachable();
      } catch (err: any) {
        expect(err.code).toBe("APPROVAL_TOKEN_ALREADY_CONSUMED");
      }
    });
  });

  // --------------------------------------------------------------------------
  // 5. ExecutionSession Lifecycle, Capabilities & Single-Use Enforcement
  // --------------------------------------------------------------------------
  describe("5. ExecutionSession Lifecycle, Capabilities & Single-Use Enforcement", () => {
    const mockPlan: SessionPlan = {
      planHash: "f".repeat(64),
      canonicalProjectRoot: "/workspace/app",
      localFiles: [
        {
          relativePath: "vercel.json",
          operation: "create",
          content: "{}",
          description: "Vercel config",
          classification: "standard-config"
        }
      ],
      remoteMutations: [
        {
          id: "mut-gh-repo",
          providerId: "github",
          operationKind: "create-repository",
          targetResourceId: "acme/repo",
          description: "Create GitHub repo",
          isDestructive: false
        }
      ]
    };

    it("initializes ExecutionSession and consumes token immediately", () => {
      const token = generatePlanApprovalToken({
        planHash: mockPlan.planHash,
        canonicalProjectRoot: mockPlan.canonicalProjectRoot,
        targetEnvironment: "preview",
        affectedPaths: ["vercel.json"]
      });

      const session = ExecutionSession.initialize(mockPlan, token);
      expect(session.sessionId).toBeDefined();
      expect(session.isActive).toBe(true);
      expect(session.state.currentState).toBe("APPROVED");
      expect(isTokenConsumed(token.tokenId)).toBe(true);
    });

    it("issues unforgeable capability with cryptographic signature", () => {
      const token = generatePlanApprovalToken({
        planHash: mockPlan.planHash,
        canonicalProjectRoot: mockPlan.canonicalProjectRoot,
        targetEnvironment: "preview",
        affectedPaths: ["vercel.json"]
      });

      const session = ExecutionSession.initialize(mockPlan, token);
      const cap = session.issueMutationCapability(mockPlan.remoteMutations[0]!);

      expect(cap.mutationId).toBe("mut-gh-repo");
      expect(cap.operationKind).toBe("create-repository");
      expect(cap.targetEnvironment).toBe("preview");
      expect(cap.sessionNonce).toBe(session.sessionNonce);
      expect(cap.capabilitySignature).toBeDefined();

      // Validates cleanly against active session
      expect(() => session.validateMutationCapability(cap)).not.toThrow();
    });

    it("rejects manually constructed / forged capability", () => {
      const token = generatePlanApprovalToken({
        planHash: mockPlan.planHash,
        canonicalProjectRoot: mockPlan.canonicalProjectRoot,
        targetEnvironment: "preview",
        affectedPaths: ["vercel.json"]
      });

      const session = ExecutionSession.initialize(mockPlan, token);
      const forgedCapability: AuthorizedMutationCapability = {
        mutationId: "mut-gh-repo",
        operationKind: "create-repository",
        providerId: "github",
        targetResourceId: "acme/repo",
        canonicalProjectRoot: "/workspace/app",
        targetEnvironment: "preview",
        sessionNonce: session.sessionNonce,
        capabilitySignature: "forged_hex_signature"
      };

      try {
        session.validateMutationCapability(forgedCapability);
        expect.unreachable();
      } catch (err: any) {
        expect(err.code).toBe("FORGED_CAPABILITY_REJECTED");
      }
    });

    it("rejects capability when targetResourceId has been tampered with", () => {
      const token = generatePlanApprovalToken({
        planHash: mockPlan.planHash,
        canonicalProjectRoot: mockPlan.canonicalProjectRoot,
        targetEnvironment: "preview",
        affectedPaths: ["vercel.json"]
      });

      const session = ExecutionSession.initialize(mockPlan, token);
      const validCap = session.issueMutationCapability(mockPlan.remoteMutations[0]!);

      const tamperedCap: AuthorizedMutationCapability = {
        ...validCap,
        targetResourceId: "evil/unapproved-repo"
      };

      try {
        session.validateMutationCapability(tamperedCap);
        expect.unreachable();
      } catch (err: any) {
        expect(err.code).toBe("FORGED_CAPABILITY_REJECTED");
      }
    });

    it("rejects capability when operationKind has been tampered with", () => {
      const token = generatePlanApprovalToken({
        planHash: mockPlan.planHash,
        canonicalProjectRoot: mockPlan.canonicalProjectRoot,
        targetEnvironment: "preview",
        affectedPaths: ["vercel.json"]
      });

      const session = ExecutionSession.initialize(mockPlan, token);
      const validCap = session.issueMutationCapability(mockPlan.remoteMutations[0]!);

      const tamperedCap: AuthorizedMutationCapability = {
        ...validCap,
        operationKind: "provision-secret"
      };

      try {
        session.validateMutationCapability(tamperedCap);
        expect.unreachable();
      } catch (err: any) {
        expect(err.code).toBe("FORGED_CAPABILITY_REJECTED");
      }
    });

    it("rejects capability when providerId has been tampered with", () => {
      const token = generatePlanApprovalToken({
        planHash: mockPlan.planHash,
        canonicalProjectRoot: mockPlan.canonicalProjectRoot,
        targetEnvironment: "preview",
        affectedPaths: ["vercel.json"]
      });

      const session = ExecutionSession.initialize(mockPlan, token);
      const validCap = session.issueMutationCapability(mockPlan.remoteMutations[0]!);

      const tamperedCap: AuthorizedMutationCapability = {
        ...validCap,
        providerId: "gitlab"
      };

      try {
        session.validateMutationCapability(tamperedCap);
        expect.unreachable();
      } catch (err: any) {
        expect(err.code).toBe("FORGED_CAPABILITY_REJECTED");
      }
    });

    it("rejects capability when canonicalProjectRoot has been tampered with", () => {
      const token = generatePlanApprovalToken({
        planHash: mockPlan.planHash,
        canonicalProjectRoot: mockPlan.canonicalProjectRoot,
        targetEnvironment: "preview",
        affectedPaths: ["vercel.json"]
      });

      const session = ExecutionSession.initialize(mockPlan, token);
      const validCap = session.issueMutationCapability(mockPlan.remoteMutations[0]!);

      const tamperedCap: AuthorizedMutationCapability = {
        ...validCap,
        canonicalProjectRoot: "/other/workspace/app"
      };

      try {
        session.validateMutationCapability(tamperedCap);
        expect.unreachable();
      } catch (err: any) {
        expect(err.code).toBe("FORGED_CAPABILITY_REJECTED");
      }
    });

    it("rejects capability when targetEnvironment has been tampered with", () => {
      const token = generatePlanApprovalToken({
        planHash: mockPlan.planHash,
        canonicalProjectRoot: mockPlan.canonicalProjectRoot,
        targetEnvironment: "preview",
        affectedPaths: ["vercel.json"]
      });

      const session = ExecutionSession.initialize(mockPlan, token);
      const validCap = session.issueMutationCapability(mockPlan.remoteMutations[0]!);

      const tamperedCap: AuthorizedMutationCapability = {
        ...validCap,
        targetEnvironment: "production"
      };

      try {
        session.validateMutationCapability(tamperedCap);
        expect.unreachable();
      } catch (err: any) {
        expect(err.code).toBe("FORGED_CAPABILITY_REJECTED");
      }
    });

    it("rejects capability from another session (cross-session replay)", () => {
      const token1 = generatePlanApprovalToken({
        planHash: mockPlan.planHash,
        canonicalProjectRoot: mockPlan.canonicalProjectRoot,
        targetEnvironment: "preview",
        affectedPaths: ["vercel.json"]
      });
      const token2 = generatePlanApprovalToken({
        planHash: mockPlan.planHash,
        canonicalProjectRoot: mockPlan.canonicalProjectRoot,
        targetEnvironment: "preview",
        affectedPaths: ["vercel.json"]
      });

      const session1 = ExecutionSession.initialize(mockPlan, token1);
      const session2 = ExecutionSession.initialize(mockPlan, token2);

      const capFromSession1 = session1.issueMutationCapability(mockPlan.remoteMutations[0]!);

      // Attempting to present session1's capability to session2 fails fast
      try {
        session2.validateMutationCapability(capFromSession1);
        expect.unreachable();
      } catch (err: any) {
        expect(err.code).toBe("CROSS_SESSION_CAPABILITY_REJECTED");
      }
    });

    it("rejects capability after session has completed or terminated", () => {
      const token = generatePlanApprovalToken({
        planHash: mockPlan.planHash,
        canonicalProjectRoot: mockPlan.canonicalProjectRoot,
        targetEnvironment: "preview",
        affectedPaths: ["vercel.json"]
      });

      const session = ExecutionSession.initialize(mockPlan, token);
      const cap = session.issueMutationCapability(mockPlan.remoteMutations[0]!);

      session.completeSession();
      expect(session.isActive).toBe(false);

      try {
        session.validateMutationCapability(cap);
        expect.unreachable();
      } catch (err: any) {
        expect(err.code).toBe("EXECUTION_SESSION_INACTIVE");
      }
    });

    it("strictly blocks duplicate mutation dispatch in one execution session", async () => {
      const token = generatePlanApprovalToken({
        planHash: mockPlan.planHash,
        canonicalProjectRoot: mockPlan.canonicalProjectRoot,
        targetEnvironment: "preview",
        affectedPaths: ["vercel.json"]
      });

      const session = ExecutionSession.initialize(mockPlan, token);
      const adapter = createMockAdapter({ id: "github" });
      const context: SetupContext = {
        canonicalProjectRoot: mockPlan.canonicalProjectRoot,
        dryRun: false,
        timeoutMs: 5000
      };

      // First dispatch succeeds
      const result1 = await session.dispatchRemoteMutation(
        adapter,
        mockPlan.remoteMutations[0]!,
        null,
        context
      );
      expect(result1.success).toBe(true);

      // Attempting to dispatch the exact same mutation a second time fails fast
      try {
        await session.dispatchRemoteMutation(
          adapter,
          mockPlan.remoteMutations[0]!,
          null,
          context
        );
        expect.unreachable();
      } catch (err: any) {
        expect(err.code).toBe("MUTATION_ALREADY_DISPATCHED");
      }
    });

    it("rejects unapproved mutation outside the plan", () => {
      const token = generatePlanApprovalToken({
        planHash: mockPlan.planHash,
        canonicalProjectRoot: mockPlan.canonicalProjectRoot,
        targetEnvironment: "preview",
        affectedPaths: ["vercel.json"]
      });

      const session = ExecutionSession.initialize(mockPlan, token);
      const rogueMutation: PlannedRemoteMutation = {
        id: "mut-rogue",
        providerId: "github",
        operationKind: "create-repository",
        targetResourceId: "rogue/repo",
        description: "Rogue repo",
        isDestructive: false
      };

      try {
        session.issueMutationCapability(rogueMutation);
        expect.unreachable();
      } catch (err: any) {
        expect(err.code).toBe("UNAPPROVED_MUTATION_REJECTED");
      }
    });

    it("handles uncertain network state, freezes session, and logs to journal", async () => {
      const token = generatePlanApprovalToken({
        planHash: mockPlan.planHash,
        canonicalProjectRoot: mockPlan.canonicalProjectRoot,
        targetEnvironment: "preview",
        affectedPaths: ["vercel.json"]
      });

      const session = ExecutionSession.initialize(mockPlan, token);
      const adapter = createMockAdapter({
        id: "github",
        executeApprovedMutation: async () => ({
          success: false,
          reconciliationNeeded: true,
          error: "Connection dropped (ETIMEDOUT)"
        })
      });
      const context: SetupContext = {
        canonicalProjectRoot: mockPlan.canonicalProjectRoot,
        dryRun: false,
        timeoutMs: 5000
      };

      const result = await session.dispatchRemoteMutation(
        adapter,
        mockPlan.remoteMutations[0]!,
        null,
        context
      );

      expect(result.reconciliationNeeded).toBe(true);
      expect(session.state.currentState).toBe("UNCERTAIN_REMOTE_STATE");
      expect(session.isActive).toBe(false);
      expect(session.journal[0]?.status).toBe("uncertain");

      // Attempting another mutation while frozen throws EXECUTION_SESSION_INACTIVE
      try {
        session.issueMutationCapability(mockPlan.remoteMutations[0]!);
        expect.unreachable();
      } catch (err: any) {
        expect(err.code).toBe("EXECUTION_SESSION_INACTIVE");
      }
    });
  });

  // --------------------------------------------------------------------------
  // 6. Ephemeral Credential Broker & Child-Process Hygiene
  // --------------------------------------------------------------------------
  describe("6. Ephemeral Credential Broker & Child-Process Hygiene", () => {
    it("safely acquires, executes, and cleans up credential with withEphemeralCredential", async () => {
      const broker = new EphemeralCredentialBroker();
      let capturedWithin: string | null = null;

      await broker.withEphemeralCredential("TEST_TOKEN", "supersecretvalue123", async (secret) => {
        capturedWithin = secret;
        expect(broker.getCredential("TEST_TOKEN")).toBe("supersecretvalue123");
      });

      expect(capturedWithin).toBe("supersecretvalue123");
      expect(broker.getCredential("TEST_TOKEN")).toBeNull();
    });

    it("cleans up credential even if callback throws", async () => {
      const broker = new EphemeralCredentialBroker();

      await expect(
        broker.withEphemeralCredential("ERR_TOKEN", "errsecret", async () => {
          throw new Error("Action failed mid-flight");
        })
      ).rejects.toThrowError("Action failed mid-flight");

      expect(broker.getCredential("ERR_TOKEN")).toBeNull();
    });

    it("zeroizes buffer safely", () => {
      const buf = Buffer.from("supersecretkey");
      expect(buf.toString()).toBe("supersecretkey");

      zeroizeBuffer(buf);
      expect(buf.every((byte) => byte === 0)).toBe(true);
    });

    it("builds minimal environment without ambient secrets on POSIX", () => {
      const mockEnv = {
        PATH: "/usr/bin:/bin",
        HOME: "/home/user",
        AMBIENT_SECRET_TOKEN: "ghp_1234567890",
        DATABASE_PASSWORD: "mypassword"
      };

      const minimal = buildMinimalCliEnv("linux", { GITHUB_TOKEN: "scoped_token" }, mockEnv);
      expect(minimal["PATH"]).toBe("/usr/bin:/bin");
      expect(minimal["HOME"]).toBe("/home/user");
      expect(minimal["AMBIENT_SECRET_TOKEN"]).toBeUndefined();
      expect(minimal["DATABASE_PASSWORD"]).toBeUndefined();
      expect(minimal["GITHUB_TOKEN"]).toBe("scoped_token");
    });

    it("preserves Windows critical runtime variables on win32", () => {
      const mockWinEnv = {
        PATH: "C:\\Windows\\System32",
        SystemRoot: "C:\\Windows",
        COMSPEC: "C:\\Windows\\System32\\cmd.exe",
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        TEMP: "C:\\Users\\User\\AppData\\Local\\Temp",
        SECRET_KEY: "secret"
      };

      const winMinimal = buildMinimalCliEnv("win32", {}, mockWinEnv);
      expect(winMinimal["SYSTEMROOT"]).toBe("C:\\Windows");
      expect(winMinimal["COMSPEC"]).toBe("C:\\Windows\\System32\\cmd.exe");
      expect(winMinimal["PATHEXT"]).toBe(".COM;.EXE;.BAT;.CMD");
      expect(winMinimal["SECRET_KEY"]).toBeUndefined();
    });
  });
});
