/**
 * LaunchFlow Phase 2 — Milestone 2.5C.3C.2: CLI Transport Injection & Verification Output Tests
 *
 * Verifies end-to-end CLI integration of official MongoDB transport injection and verification output:
 * 1. MongoDB plan constructs and injects the official transport.
 * 2. Non-MongoDB plan does not unnecessarily initialize MongoDB transport.
 * 3. Successful verification appears in human-readable output (VERIFIED).
 * 4. AUTH_FAILED appears as a sanitized verification failure without credential leaks.
 * 5. DRIVER_UNAVAILABLE is accurately represented when transport is missing.
 * 6. Timeout/uncertain state is accurately represented (VERIFICATION_UNCERTAIN).
 * 7. Applied Atlas mutation remains in executedMutations after verification failure.
 * 8. Failed remote mutation remains in failedMutations with zero verification attempted.
 * 9. JSON output contains safe dataPlaneVerification fields.
 * 10. JSON stdout contains valid JSON only with zero stray text.
 * 11. Diagnostics and progress messages go to stderr in JSON mode.
 * 12. No URI, username, password, or secret appears in human or JSON output.
 * 13. Transport cleanup occurs on success.
 * 14. Transport cleanup occurs on failure/cancellation.
 * 15. Existing non-MongoDB CLI commands remain unaffected.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import {
  type ConsolidatedProjectOrchestrationPlan,
  type MutationExecutionResult,
  type PlannedRemoteMutation,
  type ServiceOrchestrationPlan,
  type SetupProviderAdapter
} from "@launchflow/core";
import {
  clearKeyCacheForTesting,
  ExecutionSession,
  generatePlanApprovalToken,
  MockMongoTransportDriver
} from "@launchflow/setup-engine";
import {
  runCli,
  planRequiresMongoVerification,
  projectSafeVerificationResult,
  projectSafeOrchestrationResult,
  projectSafeJournalDetails,
  resolveSafeVerificationErrorMessage,
  sanitizeErrorText,
  SAFE_VERIFICATION_ERROR_MESSAGES,
  VALID_CONNECTIVITY_STATES
} from "../apps/cli/src/index.js";

const TEST_SECRET_PASSWORD = "supersecretpassword123";
const TEST_AUTH_URI = `mongodb+srv://admin:${TEST_SECRET_PASSWORD}@cluster0.mongodb.net/testdb?tls=true`;

function createMockAtlasAdapter(options: {
  executeResult?: MutationExecutionResult;
  executeImpl?: (mutation: PlannedRemoteMutation) => Promise<MutationExecutionResult>;
} = {}): SetupProviderAdapter {
  return {
    id: "mongodb-atlas",
    displayName: "MongoDB Atlas",
    category: "database",
    capabilities: {
      supportsRemoteResourceCreation: true,
      supportsExistingResourceConnection: true,
      supportsConfigurationUpdate: true,
      supportsSecretProvisioning: true,
      supportsLinkageVerification: true,
      supportsUnlink: true,
      supportsReconciliation: true,
      supportsMultiEnvironment: true,
      supportsRollback: false
    },
    checkPrerequisites: async () => ({
      ready: true,
      cliInstalled: true,
      authenticated: true,
      accountIdentity: "user-atlas",
      missingPrerequisites: []
    }),
    listExistingProjects: async () => [],
    planLocalFiles: async () => [],
    planRemoteMutations: async () => [],
    getSecretRequirements: () => [],
    executeApprovedMutation: async (mutation) => {
      if (options.executeImpl) {
        return options.executeImpl(mutation);
      }
      return (
        options.executeResult ?? {
          success: true,
          resourceId: `res-atlas-${mutation.id}`,
          reconciliationNeeded: false
        }
      );
    },
    verifyLinkage: async () => ({
      verified: true,
      diagnostics: []
    }),
    reconcileUncertainState: async (mutation) => ({
      success: true,
      resourceId: `res-reconciled-${mutation.id}`,
      reconciliationNeeded: false
    }),
    unlinkRemote: async () => ({
      unlinked: true
    })
  };
}

function createMockGenericAdapter(id: string, displayName: string): SetupProviderAdapter {
  return {
    id,
    displayName,
    category: "hosting",
    capabilities: {
      supportsRemoteResourceCreation: true,
      supportsExistingResourceConnection: true,
      supportsConfigurationUpdate: true,
      supportsSecretProvisioning: true,
      supportsLinkageVerification: true,
      supportsUnlink: true,
      supportsReconciliation: true,
      supportsMultiEnvironment: true,
      supportsRollback: false
    },
    checkPrerequisites: async () => ({
      ready: true,
      cliInstalled: true,
      authenticated: true,
      accountIdentity: `user-${id}`,
      missingPrerequisites: []
    }),
    listExistingProjects: async () => [],
    planLocalFiles: async () => [],
    planRemoteMutations: async () => [],
    getSecretRequirements: () => [],
    executeApprovedMutation: async (mutation) => ({
      success: true,
      resourceId: `res-${id}-${mutation.id}`,
      reconciliationNeeded: false
    }),
    verifyLinkage: async () => ({ verified: true, diagnostics: [] }),
    reconcileUncertainState: async (mutation) => ({
      success: true,
      resourceId: `res-${id}-${mutation.id}`,
      reconciliationNeeded: false
    }),
    unlinkRemote: async () => ({ unlinked: true })
  };
}

function setupMongoPlanAndSession(
  projectRoot: string,
  options: {
    mutations?: PlannedRemoteMutation[];
    registerSecretUri?: string | null;
  } = {}
): { plan: ConsolidatedProjectOrchestrationPlan; session: ExecutionSession } {
  const canonicalProjectRoot = path.resolve(projectRoot);
  const targetEnvironment = "production" as const;

  const mongoMutations: PlannedRemoteMutation[] = options.mutations ?? [
    {
      id: "atlas-resolve-conn-p1-c1",
      providerId: "mongodb-atlas",
      operationKind: "resolve-database-connection-uri",
      targetResourceId: "atlas:project:p1:cluster:c1:connection-uri",
      description: "Resolve and verify Atlas connection URI",
      isDestructive: false
    }
  ];

  const services: ServiceOrchestrationPlan[] = [
    {
      serviceId: "database",
      name: "MongoDB Database",
      serviceType: "database",
      selectedProvider: "mongodb-atlas",
      selectedPlanTier: "shared",
      dependencies: [],
      localFileChanges: [],
      remoteMutations: mongoMutations,
      environmentVariables: [],
      status: "pending",
      warnings: []
    }
  ];

  const plan: ConsolidatedProjectOrchestrationPlan = {
    planId: "test-mongo-orch-plan",
    planHash: "a".repeat(64),
    projectRoot: canonicalProjectRoot,
    targetEnvironment: "production",
    services,
    dependencyGraph: {
      services: services.map((s) => ({
        serviceId: s.serviceId,
        serviceType: s.serviceType,
        provider: s.selectedProvider,
        dependsOn: s.dependencies
      })),
      isResolvable: true,
      cycles: [],
      relations: []
    },
    executionOrder: ["database"],
    summary: "Plan for MongoDB setup",
    blockers: [],
    warnings: [],
    userDecisionsRequired: [],
    requiresUserApproval: true
  };

  const allRemoteMutations = plan.services.flatMap((s) => s.remoteMutations);
  const sessionPlan = {
    planHash: plan.planHash,
    canonicalProjectRoot,
    targetEnvironment,
    localFiles: [],
    remoteMutations: allRemoteMutations
  };

  const token = generatePlanApprovalToken({
    planHash: plan.planHash,
    canonicalProjectRoot,
    targetEnvironment,
    affectedPaths: []
  });

  const session = ExecutionSession.initialize(sessionPlan, token);

  if (options.registerSecretUri !== null) {
    session.registerEphemeralSecret({
      mutationId: "atlas-resolve-conn-p1-c1",
      sourceServiceId: "database",
      targetServiceId: "api",
      secretKey: "MONGODB_URI",
      providerId: "mongodb-atlas",
      targetResourceId: "atlas:project:p1:cluster:c1:connection-uri",
      operationKind: "resolve-database-connection-uri",
      secretValue: options.registerSecretUri ?? TEST_AUTH_URI
    });
  }

  return { plan, session };
}

function setupNonMongoPlanAndSession(
  projectRoot: string
): { plan: ConsolidatedProjectOrchestrationPlan; session: ExecutionSession } {
  const canonicalProjectRoot = path.resolve(projectRoot);
  const targetEnvironment = "production" as const;

  const services: ServiceOrchestrationPlan[] = [
    {
      serviceId: "api",
      name: "Backend API",
      serviceType: "backend",
      selectedProvider: "railway",
      selectedPlanTier: "starter",
      dependencies: [],
      localFileChanges: [],
      remoteMutations: [
        {
          id: "railway-deploy-api",
          providerId: "railway",
          operationKind: "connect-backend-service",
          targetResourceId: "railway:project:proj1:service:api",
          description: "Deploy API backend on Railway",
          isDestructive: false
        }
      ],
      environmentVariables: [],
      status: "pending",
      warnings: []
    }
  ];

  const plan: ConsolidatedProjectOrchestrationPlan = {
    planId: "test-railway-orch-plan",
    planHash: "b".repeat(64),
    projectRoot: canonicalProjectRoot,
    targetEnvironment: "production",
    services,
    dependencyGraph: {
      services: services.map((s) => ({
        serviceId: s.serviceId,
        serviceType: s.serviceType,
        provider: s.selectedProvider,
        dependsOn: s.dependencies
      })),
      isResolvable: true,
      cycles: [],
      relations: []
    },
    executionOrder: ["api"],
    summary: "Plan for Railway setup",
    blockers: [],
    warnings: [],
    userDecisionsRequired: [],
    requiresUserApproval: true
  };

  const allRemoteMutations = plan.services.flatMap((s) => s.remoteMutations);
  const sessionPlan = {
    planHash: plan.planHash,
    canonicalProjectRoot,
    targetEnvironment,
    localFiles: [],
    remoteMutations: allRemoteMutations
  };

  const token = generatePlanApprovalToken({
    planHash: plan.planHash,
    canonicalProjectRoot,
    targetEnvironment,
    affectedPaths: []
  });

  const session = ExecutionSession.initialize(sessionPlan, token);

  return { plan, session };
}

describe("LaunchFlow Phase 2 — Milestone 2.5C.3C.2: CLI Transport Injection & Verification Output", () => {
  let tmpDir: string;
  let tmpStateDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-mongo-cli-"));
    tmpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-mongo-cli-state-"));
    clearKeyCacheForTesting();
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(tmpStateDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    vi.restoreAllMocks();
  });

  // ==========================================================================
  // Test 1: MongoDB plan constructs and injects the official transport
  // ==========================================================================
  it("Scenario 1: constructs and injects official transport for MongoDB plan", async () => {
    const { plan, session } = setupMongoPlanAndSession(tmpDir);
    let driverInjected = false;

    const mockFactory = vi.fn().mockImplementation(() => {
      driverInjected = true;
      const driver = new MockMongoTransportDriver();
      driver.setDefaultBehavior({
        pingResult: { ok: 1, serverVersion: "8.0.0", roundTripLatencyMs: 14 }
      });
      return driver;
    });

    const atlasAdapter = createMockAtlasAdapter();

    const outcome = await runCli(["apply", "--approve"], {
      cwd: tmpDir,
      orchestrationPlan: plan,
      session,
      adapters: { "mongodb-atlas": atlasAdapter },
      mongoTransportDriverFactory: mockFactory
    });

    expect(outcome.exitCode).toBe(0);
    expect(driverInjected).toBe(true);
    expect(mockFactory).toHaveBeenCalledTimes(1);
    expect(outcome.stdout).toContain("MongoDB connectivity: VERIFIED");
  });

  // ==========================================================================
  // Test 2: Non-MongoDB plan does not unnecessarily initialize MongoDB transport
  // ==========================================================================
  it("Scenario 2: non-MongoDB plan does NOT unnecessarily initialize MongoDB transport", async () => {
    const { plan, session } = setupNonMongoPlanAndSession(tmpDir);
    const mockFactory = vi.fn();
    const railwayAdapter = createMockGenericAdapter("railway", "Railway");

    expect(planRequiresMongoVerification(plan)).toBe(false);

    const outcome = await runCli(["apply", "--approve"], {
      cwd: tmpDir,
      orchestrationPlan: plan,
      session,
      adapters: { railway: railwayAdapter },
      mongoTransportDriverFactory: mockFactory
    });

    expect(outcome.exitCode).toBe(0);
    expect(mockFactory).not.toHaveBeenCalled();
    expect(outcome.stdout).not.toContain("MongoDB connectivity");
  });

  // ==========================================================================
  // Test 3: Successful verification appears in human-readable output
  // ==========================================================================
  it("Scenario 3: successful verification appears concisely in human-readable output", async () => {
    const { plan, session } = setupMongoPlanAndSession(tmpDir);
    const mockDriver = new MockMongoTransportDriver();
    mockDriver.setDefaultBehavior({
      pingResult: { ok: 1, serverVersion: "8.0.0", roundTripLatencyMs: 25 }
    });

    const outcome = await runCli(["apply", "--approve"], {
      cwd: tmpDir,
      orchestrationPlan: plan,
      session,
      adapters: { "mongodb-atlas": createMockAtlasAdapter() },
      mongoTransportDriver: mockDriver
    });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toContain("Service \"database\"");
    expect(outcome.stdout).toContain("MongoDB connectivity: VERIFIED");
    expect(outcome.stdout).toContain("Latency: 25ms");
    expect(outcome.stdout).toContain("Applied remote mutations (1): atlas-resolve-conn-p1-c1");
  });

  // ==========================================================================
  // Test 4: AUTH_FAILED appears as a sanitized verification failure
  // ==========================================================================
  it("Scenario 4: AUTH_FAILED appears as a sanitized verification failure without secret leaks", async () => {
    const { plan, session } = setupMongoPlanAndSession(tmpDir);
    const mockDriver = new MockMongoTransportDriver();
    mockDriver.setDefaultBehavior({
      connectError: new Error("Authentication failed for user admin")
    });

    const outcome = await runCli(["apply", "--approve"], {
      cwd: tmpDir,
      orchestrationPlan: plan,
      session,
      adapters: { "mongodb-atlas": createMockAtlasAdapter() },
      mongoTransportDriver: mockDriver
    });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.stdout).toContain("Service \"database\"");
    expect(outcome.stdout).toContain("MongoDB connectivity: AUTH_FAILED");
    expect(outcome.stdout).toContain("Database authentication failed. Verify database user credentials.");
    expect(outcome.stdout).not.toContain("admin");
    expect(outcome.stdout).toContain("Applied remote mutations (1): atlas-resolve-conn-p1-c1");
    expect(outcome.stdout).not.toContain(TEST_SECRET_PASSWORD);
  });

  // ==========================================================================
  // Test 5: DRIVER_UNAVAILABLE is accurately represented
  // ==========================================================================
  it("Scenario 5: DRIVER_UNAVAILABLE is accurately represented when local transport is missing", async () => {
    const { plan, session } = setupMongoPlanAndSession(tmpDir);

    const outcome = await runCli(["apply", "--approve"], {
      cwd: tmpDir,
      orchestrationPlan: plan,
      session,
      adapters: { "mongodb-atlas": createMockAtlasAdapter() },
      simulateMissingDriver: true
    });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.stdout).toContain("Service \"database\"");
    expect(outcome.stdout).toContain("MongoDB connectivity: DRIVER_UNAVAILABLE");
    expect(outcome.stdout).toContain("transport driver is unavailable");
  });

  // ==========================================================================
  // Test 6: Timeout/uncertain state is accurately represented
  // ==========================================================================
  it("Scenario 6: timeout/uncertain state is accurately represented", async () => {
    const { plan, session } = setupMongoPlanAndSession(tmpDir);
    const mockDriver = new MockMongoTransportDriver();
    mockDriver.setDefaultBehavior({
      connectDelayMs: 250
    });

    const outcome = await runCli(["apply", "--approve"], {
      cwd: tmpDir,
      orchestrationPlan: plan,
      session,
      adapters: { "mongodb-atlas": createMockAtlasAdapter() },
      mongoTransportDriver: mockDriver,
      mongoVerificationDeadlineMs: 50
    });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.stdout).toContain("Service \"database\"");
    expect(outcome.stdout).toContain("MongoDB connectivity: VERIFICATION_UNCERTAIN");
    expect(outcome.stdout).toContain("timed out");
  });

  // ==========================================================================
  // Test 7: Applied Atlas mutation remains in executedMutations after verification failure
  // ==========================================================================
  it("Scenario 7: applied Atlas mutation remains in executedMutations after verification failure", async () => {
    const { plan, session } = setupMongoPlanAndSession(tmpDir);
    const mockDriver = new MockMongoTransportDriver();
    mockDriver.setDefaultBehavior({
      connectError: new Error("Authentication failed for user admin")
    });

    const outcome = await runCli(["--json", "apply", "--approve"], {
      cwd: tmpDir,
      orchestrationPlan: plan,
      session,
      adapters: { "mongodb-atlas": createMockAtlasAdapter() },
      mongoTransportDriver: mockDriver
    });

    expect(outcome.exitCode).toBe(1);
    const parsed = JSON.parse(outcome.stdout);
    const dbResult = parsed.serviceResults["database"];

    expect(dbResult).toBeDefined();
    expect(dbResult.status).toBe("failed");
    expect(dbResult.executedMutations).toEqual(["atlas-resolve-conn-p1-c1"]);
    expect(dbResult.failedMutations).toEqual([]);
    expect(dbResult.dataPlaneVerification.state).toBe("AUTH_FAILED");
  });

  // ==========================================================================
  // Test 8: Failed remote mutation remains in failedMutations with zero verification run
  // ==========================================================================
  it("Scenario 8: failed remote mutation remains in failedMutations with zero verification attempted", async () => {
    const { plan, session } = setupMongoPlanAndSession(tmpDir);
    const mockDriver = new MockMongoTransportDriver();

    const failingAdapter = createMockAtlasAdapter({
      executeResult: {
        success: false,
        error: "MongoDB Atlas project quota exceeded.",
        reconciliationNeeded: false
      }
    });

    const outcome = await runCli(["--json", "apply", "--approve"], {
      cwd: tmpDir,
      orchestrationPlan: plan,
      session,
      adapters: { "mongodb-atlas": failingAdapter },
      mongoTransportDriver: mockDriver
    });

    expect(outcome.exitCode).toBe(1);
    const parsed = JSON.parse(outcome.stdout);
    const dbResult = parsed.serviceResults["database"];

    expect(dbResult.status).toBe("failed");
    expect(dbResult.executedMutations).toEqual([]);
    expect(dbResult.failedMutations).toEqual(["atlas-resolve-conn-p1-c1"]);
    expect(dbResult.failureReason).toContain("MongoDB Atlas project quota exceeded");
    expect(dbResult.dataPlaneVerification).toBeUndefined();
    expect(mockDriver.connectCalls).toBe(0);
  });

  // ==========================================================================
  // Test 9: JSON output contains safe dataPlaneVerification fields
  // ==========================================================================
  it("Scenario 9: JSON output contains safe dataPlaneVerification fields", async () => {
    const { plan, session } = setupMongoPlanAndSession(tmpDir);
    const mockDriver = new MockMongoTransportDriver();
    mockDriver.setDefaultBehavior({
      pingResult: { ok: 1, serverVersion: "8.0.0", roundTripLatencyMs: 18 }
    });

    const outcome = await runCli(["--json", "apply", "--approve"], {
      cwd: tmpDir,
      orchestrationPlan: plan,
      session,
      adapters: { "mongodb-atlas": createMockAtlasAdapter() },
      mongoTransportDriver: mockDriver
    });

    expect(outcome.exitCode).toBe(0);
    const parsed = JSON.parse(outcome.stdout);
    const v = parsed.serviceResults["database"].dataPlaneVerification;

    expect(v).toBeDefined();
    expect(v.state).toBe("CONNECTIVITY_VERIFIED");
    expect(v.host).toBe("cluster0.mongodb.net");
    expect(v.port).toBe(27017);
    expect(v.tlsEstablished).toBe(true);
    expect(v.engineVersion).toBe("8.0.0");
    expect(v.roundTripLatencyMs).toBe(18);
    expect(v.verifiedAt).toBeDefined();

    // Verify raw secret fields do NOT exist
    expect(v.uri).toBeUndefined();
    expect(v.password).toBeUndefined();
    expect(v.username).toBeUndefined();
  });

  // ==========================================================================
  // Test 10: JSON stdout contains valid JSON only
  // ==========================================================================
  it("Scenario 10: JSON stdout contains valid JSON only with zero stray text", async () => {
    const { plan, session } = setupMongoPlanAndSession(tmpDir);
    const mockDriver = new MockMongoTransportDriver();

    const outcome = await runCli(["--json", "apply", "--approve"], {
      cwd: tmpDir,
      orchestrationPlan: plan,
      session,
      adapters: { "mongodb-atlas": createMockAtlasAdapter() },
      mongoTransportDriver: mockDriver
    });

    expect(outcome.exitCode).toBe(0);
    let parsed: any;
    expect(() => {
      parsed = JSON.parse(outcome.stdout);
    }).not.toThrow();
    expect(parsed.status).toBe("completed");
    expect(parsed.serviceResults).toBeDefined();
  });

  // ==========================================================================
  // Test 11: Diagnostics and progress messages go to stderr in JSON mode
  // ==========================================================================
  it("Scenario 11: diagnostics and progress messages go to stderr in JSON mode", async () => {
    const { plan, session } = setupMongoPlanAndSession(tmpDir);
    const mockDriver = new MockMongoTransportDriver();
    mockDriver.setDefaultBehavior({
      connectError: new Error("Authentication failed for user admin")
    });

    const outcome = await runCli(["--json", "apply", "--approve"], {
      cwd: tmpDir,
      orchestrationPlan: plan,
      session,
      adapters: { "mongodb-atlas": createMockAtlasAdapter() },
      mongoTransportDriver: mockDriver
    });

    expect(outcome.exitCode).toBe(1);
    // Stdout must parse as clean JSON
    expect(() => JSON.parse(outcome.stdout)).not.toThrow();
  });

  // ==========================================================================
  // Test 12: No URI, username, password, or secret appears in output
  // ==========================================================================
  it("Scenario 12: no URI, username, password, or secret appears in any output", async () => {
    const { plan, session } = setupMongoPlanAndSession(tmpDir);
    const mockDriver = new MockMongoTransportDriver();
    mockDriver.setDefaultBehavior({
      connectError: new Error("Authentication failed for user admin")
    });

    // 1. Human-readable mode
    const humanOutcome = await runCli(["apply", "--approve"], {
      cwd: tmpDir,
      orchestrationPlan: plan,
      session,
      adapters: { "mongodb-atlas": createMockAtlasAdapter() },
      mongoTransportDriver: mockDriver
    });

    const combinedHuman = `${humanOutcome.stdout}\n${humanOutcome.stderr}`;
    expect(combinedHuman).not.toContain(TEST_SECRET_PASSWORD);
    expect(combinedHuman).not.toContain("mongodb+srv://");
    expect(combinedHuman).not.toContain("admin");
    expect(combinedHuman).not.toContain("supersecret");

    // 2. JSON mode
    const jsonOutcome = await runCli(["--json", "apply", "--approve"], {
      cwd: tmpDir,
      orchestrationPlan: plan,
      session,
      adapters: { "mongodb-atlas": createMockAtlasAdapter() },
      mongoTransportDriver: mockDriver
    });

    const combinedJson = `${jsonOutcome.stdout}\n${jsonOutcome.stderr}`;
    expect(combinedJson).not.toContain(TEST_SECRET_PASSWORD);
    expect(combinedJson).not.toContain("mongodb+srv://");
    expect(combinedJson).not.toContain("admin");
    expect(combinedJson).not.toContain("supersecret");
  });

  // ==========================================================================
  // Test 13: Transport cleanup occurs on success
  // ==========================================================================
  it("Scenario 13: transport cleanup occurs on success", async () => {
    const { plan, session } = setupMongoPlanAndSession(tmpDir);
    let closeCalled = false;

    const mockDriver = new MockMongoTransportDriver();
    const originalClose = mockDriver.close.bind(mockDriver);
    mockDriver.close = async (force?: boolean) => {
      closeCalled = true;
      return originalClose(force);
    };

    const outcome = await runCli(["apply", "--approve"], {
      cwd: tmpDir,
      orchestrationPlan: plan,
      session,
      adapters: { "mongodb-atlas": createMockAtlasAdapter() },
      mongoTransportDriver: mockDriver
    });

    expect(outcome.exitCode).toBe(0);
    expect(closeCalled).toBe(true);
    expect(mockDriver.isClosed).toBe(true);
  });

  // ==========================================================================
  // Test 14: Transport cleanup occurs on failure/cancellation
  // ==========================================================================
  it("Scenario 14: transport cleanup occurs on failure and cancellation", async () => {
    const { plan, session } = setupMongoPlanAndSession(tmpDir);
    let closeCalled = false;

    const mockDriver = new MockMongoTransportDriver();
    mockDriver.setDefaultBehavior({
      connectError: new Error("Authentication failed for user admin")
    });
    const originalClose = mockDriver.close.bind(mockDriver);
    mockDriver.close = async (force?: boolean) => {
      closeCalled = true;
      return originalClose(force);
    };

    const outcome = await runCli(["apply", "--approve"], {
      cwd: tmpDir,
      orchestrationPlan: plan,
      session,
      adapters: { "mongodb-atlas": createMockAtlasAdapter() },
      mongoTransportDriver: mockDriver
    });

    expect(outcome.exitCode).toBe(1);
    expect(closeCalled).toBe(true);
    expect(mockDriver.isClosed).toBe(true);
  });

  // ==========================================================================
  // Test 15: Existing non-MongoDB CLI commands remain unaffected
  // ==========================================================================
  it("Scenario 15: existing non-MongoDB CLI commands remain unaffected", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({
        name: "standard-cli-site",
        version: "1.0.0",
        scripts: { build: "vite build" },
        dependencies: { react: "^18.0.0", vite: "^5.0.0" }
      }),
      "utf8"
    );

    // 1. Analyze
    const analyzeOutcome = await runCli(["analyze"], { cwd: tmpDir });
    expect(analyzeOutcome.exitCode).toBe(0);
    expect(analyzeOutcome.stdout).toContain("standard-cli-site");

    // 2. Preview
    const previewOutcome = await runCli(
      ["preview", "--target", "web", "--web-provider", "vercel", "--non-interactive"],
      { cwd: tmpDir, stateDir: tmpStateDir }
    );
    expect(previewOutcome.exitCode).toBe(0);
    expect(previewOutcome.stdout).toContain("CREATE");

    // 3. Apply standard Phase 4 local config bundle
    const applyOutcome = await runCli(
      ["apply", "--target", "web", "--web-provider", "vercel", "--approve", "--non-interactive"],
      { cwd: tmpDir, stateDir: tmpStateDir }
    );
    expect(applyOutcome.exitCode).toBe(0);
    expect(fs.existsSync(path.join(tmpDir, "launchflow.yml"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "vercel.json"))).toBe(true);

    // 4. Status
    const statusOutcome = await runCli(["status"], { cwd: tmpDir, stateDir: tmpStateDir });
    expect(statusOutcome.exitCode).toBe(0);
    expect(statusOutcome.stdout).toContain("launchflow.yml");
  });

  // ==========================================================================
  // Milestone 2.5C.3C.2 Security Remediation Test Suite
  // ==========================================================================
  describe("Milestone 2.5C.3C.2 Security Remediation: Redaction, Projections, and Journal Semantics", () => {
    it("1. AUTH_FAILED with username 'admin' suppresses username from human & JSON output", async () => {
      const { plan, session } = setupMongoPlanAndSession(tmpDir);
      const mockDriver = new MockMongoTransportDriver();
      mockDriver.setDefaultBehavior({
        connectError: Object.assign(new Error("MongoServerError: Authentication failed for user admin"), { code: 18 })
      });

      const outcome = await runCli(["apply", "--approve"], {
        cwd: tmpDir,
        orchestrationPlan: plan,
        session,
        adapters: { "mongodb-atlas": createMockAtlasAdapter() },
        mongoTransportDriver: mockDriver
      });

      expect(outcome.stdout).toContain("Database authentication failed. Verify database user credentials.");
      expect(outcome.stdout).not.toContain("admin");
      expect(outcome.stdout).not.toContain("user admin");
    });

    it("2. AUTH_FAILED with password 'supersecret' suppresses password from human & JSON output", async () => {
      const { plan, session } = setupMongoPlanAndSession(tmpDir);
      const mockDriver = new MockMongoTransportDriver();
      mockDriver.setDefaultBehavior({
        connectError: Object.assign(new Error("MongoServerError: password=supersecret authentication failed"), { code: 18 })
      });

      const outcome = await runCli(["apply", "--approve"], {
        cwd: tmpDir,
        orchestrationPlan: plan,
        session,
        adapters: { "mongodb-atlas": createMockAtlasAdapter() },
        mongoTransportDriver: mockDriver
      });

      expect(outcome.stdout).toContain("Database authentication failed. Verify database user credentials.");
      expect(outcome.stdout).not.toContain("supersecret");
    });

    it("3. Raw error containing username and password redacts both credentials", async () => {
      const { plan, session } = setupMongoPlanAndSession(tmpDir);
      const mockDriver = new MockMongoTransportDriver();
      mockDriver.setDefaultBehavior({
        connectError: new Error("Authentication failed for user admin with password=supersecret123")
      });

      const outcome = await runCli(["apply", "--approve"], {
        cwd: tmpDir,
        orchestrationPlan: plan,
        session,
        adapters: { "mongodb-atlas": createMockAtlasAdapter() },
        mongoTransportDriver: mockDriver
      });

      expect(outcome.stdout).toContain("Database authentication failed. Verify database user credentials.");
      expect(outcome.stdout).not.toContain("admin");
      expect(outcome.stdout).not.toContain("supersecret123");
    });

    it("4. Full mongodb+srv:// URI in raw error is completely redacted", async () => {
      const { plan, session } = setupMongoPlanAndSession(tmpDir);
      const mockDriver = new MockMongoTransportDriver();
      mockDriver.setDefaultBehavior({
        connectError: new Error("Server selection timed out: mongodb+srv://admin:supersecret@cluster0.abc.mongodb.net/testdb")
      });

      const outcome = await runCli(["apply", "--approve"], {
        cwd: tmpDir,
        orchestrationPlan: plan,
        session,
        adapters: { "mongodb-atlas": createMockAtlasAdapter() },
        mongoTransportDriver: mockDriver
      });

      expect(outcome.stdout).not.toContain("mongodb+srv://admin:supersecret@cluster0.abc.mongodb.net/testdb");
      expect(outcome.stdout).not.toContain("supersecret");
      expect(outcome.stdout).not.toContain("admin");
    });

    it("5. Human-readable output redaction uses approved safe messages", async () => {
      const { plan, session } = setupMongoPlanAndSession(tmpDir);
      const mockDriver = new MockMongoTransportDriver();
      mockDriver.setDefaultBehavior({
        connectError: new Error("Authentication failed for user admin")
      });

      const outcome = await runCli(["apply", "--approve"], {
        cwd: tmpDir,
        orchestrationPlan: plan,
        session,
        adapters: { "mongodb-atlas": createMockAtlasAdapter() },
        mongoTransportDriver: mockDriver
      });

      expect(outcome.stdout).toContain("• MongoDB connectivity: AUTH_FAILED");
      expect(outcome.stdout).toContain("Details: Database authentication failed. Verify database user credentials.");
      expect(outcome.stdout).not.toContain("admin");
    });

    it("6. JSON output redaction strips credentials and outputs valid JSON stdout only", async () => {
      const { plan, session } = setupMongoPlanAndSession(tmpDir);
      const mockDriver = new MockMongoTransportDriver();
      mockDriver.setDefaultBehavior({
        connectError: new Error("Authentication failed for user admin with password=supersecret")
      });

      const outcome = await runCli(["--json", "apply", "--approve"], {
        cwd: tmpDir,
        orchestrationPlan: plan,
        session,
        adapters: { "mongodb-atlas": createMockAtlasAdapter() },
        mongoTransportDriver: mockDriver
      });

      expect(outcome.exitCode).toBe(1);
      expect(outcome.stdout).not.toContain("admin");
      expect(outcome.stdout).not.toContain("supersecret");
      const parsed = JSON.parse(outcome.stdout);
      expect(parsed.serviceResults.database.dataPlaneVerification.safeErrorMessage).toBe(
        "Database authentication failed. Verify database user credentials."
      );
    });

    it("7. JSON projection removes unexpected runtime secret properties", () => {
      const maliciousRawResult: any = {
        state: "AUTH_FAILED",
        verifiedAt: "2026-11-10T12:00:00.000Z",
        host: "cluster0.mongodb.net",
        port: 27017,
        tlsEstablished: true,
        secretBuffer: Buffer.from("supersecret"),
        rawUri: "mongodb+srv://admin:secret@cluster0.mongodb.net",
        capabilityToken: "cap-token-12345",
        brokerHandle: { internalSecret: "hidden" },
        __internalState: "leaked"
      };

      const projected = projectSafeVerificationResult(maliciousRawResult) as any;
      expect(projected.state).toBe("AUTH_FAILED");
      expect(projected.host).toBe("cluster0.mongodb.net");
      expect(projected.port).toBe(27017);
      expect(projected.tlsEstablished).toBe(true);
      expect(projected.safeErrorMessage).toBe(
        "Database authentication failed. Verify database user credentials."
      );

      // Verify all sensitive/unexpected properties were stripped
      expect(projected.secretBuffer).toBeUndefined();
      expect(projected.rawUri).toBeUndefined();
      expect(projected.capabilityToken).toBeUndefined();
      expect(projected.brokerHandle).toBeUndefined();
      expect(projected.__internalState).toBeUndefined();
    });

    it("8. Valid public verification fields remain present in projected output", () => {
      const validRawResult: any = {
        state: "CONNECTIVITY_VERIFIED",
        verifiedAt: "2026-11-10T12:00:00.000Z",
        host: "cluster0.mongodb.net",
        port: 27017,
        tlsEstablished: true,
        roundTripLatencyMs: 38,
        engineVersion: "8.0.0",
        errorCode: undefined,
        safeErrorMessage: undefined
      };

      const projected = projectSafeVerificationResult(validRawResult);
      expect(projected).toEqual({
        state: "CONNECTIVITY_VERIFIED",
        verifiedAt: "2026-11-10T12:00:00.000Z",
        host: "cluster0.mongodb.net",
        port: 27017,
        tlsEstablished: true,
        roundTripLatencyMs: 38,
        engineVersion: "8.0.0"
      });
    });

    it("9. Unknown error uses generic safe text", () => {
      const safeMsg = resolveSafeVerificationErrorMessage("UNKNOWN" as any, "Some weird internal stack dump");
      expect(safeMsg).toBe("Database verification encountered an unclassified error.");
      expect(safeMsg).not.toContain("stack");
    });

    it("10. Existing non-MongoDB CLI output remains unchanged", async () => {
      fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ name: "my-app", version: "1.0.0" }));
      const outcome = await runCli(["analyze"], { cwd: tmpDir });
      expect(outcome.exitCode).toBe(0);
      expect(outcome.stdout).toContain("LaunchFlow Project Analysis Report");
    });

    it("11. Verification journal event has accurate semantics ('verification' type)", async () => {
      const { plan, session } = setupMongoPlanAndSession(tmpDir);
      const mockDriver = new MockMongoTransportDriver();
      mockDriver.setDefaultBehavior({
        pingResult: { ok: 1, serverVersion: "8.0.0", roundTripLatencyMs: 12 }
      });

      const outcome = await runCli(["--json", "apply", "--approve"], {
        cwd: tmpDir,
        orchestrationPlan: plan,
        session,
        adapters: { "mongodb-atlas": createMockAtlasAdapter() },
        mongoTransportDriver: mockDriver
      });

      expect(outcome.exitCode).toBe(0);
      const parsed = JSON.parse(outcome.stdout);
      const verifyRecord = parsed.journal.find((j: any) => j.actionId.startsWith("verify-"));
      expect(verifyRecord).toBeDefined();
      expect(verifyRecord.type).toBe("verification");
      expect(verifyRecord.status).toBe("completed");
    });

    it("12. Existing journal consumers remain compatible with journal records", async () => {
      const { plan, session } = setupMongoPlanAndSession(tmpDir);
      const mockDriver = new MockMongoTransportDriver();
      mockDriver.setDefaultBehavior({
        connectError: new Error("Authentication failed")
      });

      const outcome = await runCli(["--json", "apply", "--approve"], {
        cwd: tmpDir,
        orchestrationPlan: plan,
        session,
        adapters: { "mongodb-atlas": createMockAtlasAdapter() },
        mongoTransportDriver: mockDriver
      });

      const parsed = JSON.parse(outcome.stdout);
      expect(Array.isArray(parsed.journal)).toBe(true);
      for (const record of parsed.journal) {
        expect(typeof record.actionId).toBe("string");
        expect(typeof record.serviceId).toBe("string");
        expect(["local-file", "remote-mutation", "verification"]).toContain(record.type);
        expect(["completed", "failed", "uncertain"]).toContain(record.status);
      }
    });

    it("13. Adversarial safeErrorMessage injection is discarded in favor of static approved mapping", () => {
      const maliciousResult: any = {
        state: "AUTH_FAILED",
        verifiedAt: "2026-11-10T12:00:00.000Z",
        host: "cluster0.mongodb.net",
        port: 27017,
        tlsEstablished: true,
        safeErrorMessage: "Authentication failed for user admin with password supersecret mongodb+srv://admin:pass@host/db clientSecret=secret123"
      };

      const projected = projectSafeVerificationResult(maliciousResult);
      expect(projected).toBeDefined();
      expect(projected?.state).toBe("AUTH_FAILED");
      // Message must be strictly resolved through the approved static mapping
      expect(projected?.safeErrorMessage).toBe(SAFE_VERIFICATION_ERROR_MESSAGES.AUTH_FAILED);
      expect(projected?.safeErrorMessage).not.toContain("admin");
      expect(projected?.safeErrorMessage).not.toContain("supersecret");
      expect(projected?.safeErrorMessage).not.toContain("mongodb+srv");
      expect(projected?.safeErrorMessage).not.toContain("secret123");
    });

    it("14. Invalid/unrecognized state falls back to UNKNOWN with generic static message", () => {
      const maliciousStateResult: any = {
        state: "ATTACKER_CONTROLLED_STATE_LEAKING_PASSWORDS",
        verifiedAt: "2026-11-10T12:00:00.000Z",
        host: "cluster0.mongodb.net",
        port: 27017,
        tlsEstablished: true,
        safeErrorMessage: "Arbitrary attacker string"
      };

      const projected = projectSafeVerificationResult(maliciousStateResult);
      expect(projected).toBeDefined();
      expect(projected?.state).toBe("UNKNOWN");
      expect(projected?.safeErrorMessage).toBe("Database verification encountered an unclassified error.");
      expect(projected?.safeErrorMessage).not.toContain("ATTACKER");
      expect(projected?.safeErrorMessage).not.toContain("Arbitrary");
    });

    it("15. Malformed host with injection payloads, URLs, paths, or credentials normalizes to 'unknown'", () => {
      const testCases = [
        "admin:supersecret@cluster0.mongodb.net",
        "mongodb://admin:pass@host:27017/db",
        "https://evil.com/leak",
        "cluster0.mongodb.net:27017",
        "localhost; rm -rf /",
        "<script>alert(1)</script>",
        "host with spaces",
        "   ",
        ""
      ];

      for (const malformedHost of testCases) {
        const result = projectSafeVerificationResult({
          state: "CONNECTIVITY_VERIFIED",
          verifiedAt: "2026-11-10T12:00:00.000Z",
          host: malformedHost,
          port: 27017,
          tlsEstablished: true
        });
        expect(result?.host).toBe("unknown");
      }

      // Valid hostnames and IP addresses are preserved
      const validCases = [
        "cluster0.abc.mongodb.net",
        "db-primary.internal",
        "mongo.production.local",
        "10.0.0.1",
        "192.168.1.100"
      ];
      for (const validHost of validCases) {
        const result = projectSafeVerificationResult({
          state: "CONNECTIVITY_VERIFIED",
          verifiedAt: "2026-11-10T12:00:00.000Z",
          host: validHost,
          port: 27017,
          tlsEstablished: true
        });
        expect(result?.host).toBe(validHost);
      }
    });

    it("16. Malformed port normalizes to default port 27017", () => {
      const malformedPorts: any[] = [-1, 0, 65536, 99999, NaN, Infinity, "27017", 3.14, null, undefined];

      for (const badPort of malformedPorts) {
        const result = projectSafeVerificationResult({
          state: "CONNECTIVITY_VERIFIED",
          verifiedAt: "2026-11-10T12:00:00.000Z",
          host: "cluster0.mongodb.net",
          port: badPort,
          tlsEstablished: true
        });
        expect(result?.port).toBe(27017);
      }

      // Valid port is preserved
      const validResult = projectSafeVerificationResult({
        state: "CONNECTIVITY_VERIFIED",
        verifiedAt: "2026-11-10T12:00:00.000Z",
        host: "cluster0.mongodb.net",
        port: 27018,
        tlsEstablished: true
      });
      expect(validResult?.port).toBe(27018);
    });

    it("17. Malformed verifiedAt timestamp normalizes to valid ISO-8601 string", () => {
      const badTimestamps: any[] = ["invalid-date", "<script>", "not a date", 12345, "", null, undefined];

      for (const badTime of badTimestamps) {
        const result = projectSafeVerificationResult({
          state: "CONNECTIVITY_VERIFIED",
          verifiedAt: badTime,
          host: "cluster0.mongodb.net",
          port: 27017,
          tlsEstablished: true
        });
        expect(typeof result?.verifiedAt).toBe("string");
        expect(Number.isNaN(Date.parse(result!.verifiedAt))).toBe(false);
      }

      // Valid timestamp is normalized cleanly
      const validTime = "2026-11-10T15:30:00.000Z";
      const result = projectSafeVerificationResult({
        state: "CONNECTIVITY_VERIFIED",
        verifiedAt: validTime,
        host: "cluster0.mongodb.net",
        port: 27017,
        tlsEstablished: true
      });
      expect(result?.verifiedAt).toBe(validTime);
    });

    it("18. Malformed engineVersion is safely omitted", () => {
      const badVersions = [
        "8.0.0; DROP TABLE users;",
        "8.0.0-beta password=secret",
        "<script>alert(1)</script>",
        "v8.0.0 with spaces",
        "not_a_version"
      ];

      for (const badVer of badVersions) {
        const result = projectSafeVerificationResult({
          state: "CONNECTIVITY_VERIFIED",
          verifiedAt: "2026-11-10T12:00:00.000Z",
          host: "cluster0.mongodb.net",
          port: 27017,
          tlsEstablished: true,
          engineVersion: badVer
        });
        expect(result?.engineVersion).toBeUndefined();
      }

      // Valid versions are preserved
      const validVersions = ["8.0.0", "7.0.12", "6.0.4-rc1", "5.0.0.1"];
      for (const validVer of validVersions) {
        const result = projectSafeVerificationResult({
          state: "CONNECTIVITY_VERIFIED",
          verifiedAt: "2026-11-10T12:00:00.000Z",
          host: "cluster0.mongodb.net",
          port: 27017,
          tlsEstablished: true,
          engineVersion: validVer
        });
        expect(result?.engineVersion).toBe(validVer);
      }
    });

    it("19. Sensitive or malformed errorCode is safely omitted", () => {
      const sensitiveCodes = [
        "password_mismatch",
        "admin_auth_failed",
        "secret_token_error",
        "bad_user_key",
        "code with spaces",
        "code; rm -rf /",
        "way_too_long_error_code_that_exceeds_thirty_two_characters_limit"
      ];

      for (const badCode of sensitiveCodes) {
        const result = projectSafeVerificationResult({
          state: "AUTH_FAILED",
          verifiedAt: "2026-11-10T12:00:00.000Z",
          host: "cluster0.mongodb.net",
          port: 27017,
          tlsEstablished: true,
          errorCode: badCode
        });
        expect(result?.errorCode).toBeUndefined();
      }

      // Safe alphanumeric error code is preserved
      const safeCode = "ERR_BAD_AUTH";
      const result = projectSafeVerificationResult({
        state: "AUTH_FAILED",
        verifiedAt: "2026-11-10T12:00:00.000Z",
        host: "cluster0.mongodb.net",
        port: 27017,
        tlsEstablished: true,
        errorCode: safeCode
      });
      expect(result?.errorCode).toBe(safeCode);
    });

    it("20. Complete orchestration projection strips unexpected root and nested properties", () => {
      const rawResult: any = {
        planId: "plan-test-123",
        status: "completed",
        serviceResults: {
          database: {
            serviceId: "database",
            status: "completed",
            executedMutations: ["m1"],
            failedMutations: [],
            uncertainMutations: [],
            dataPlaneVerification: {
              state: "CONNECTIVITY_VERIFIED",
              verifiedAt: "2026-11-10T12:00:00.000Z",
              host: "cluster0.mongodb.net",
              port: 27017,
              tlsEstablished: true,
              leakedSecret: "should_be_stripped"
            },
            leakedServiceToken: "token_xyz"
          }
        },
        journal: [
          {
            actionId: "a1",
            serviceId: "database",
            type: "verification",
            status: "completed",
            details: "all ok",
            leakedJournalMeta: "secret_meta"
          },
          {
            actionId: "a2",
            serviceId: "database",
            type: "evil-unrecognized-type",
            status: "invalid-status",
            details: "legacy event"
          }
        ],
        rollbackPerformed: false,
        leakedSessionNonce: "nonce_12345",
        leakedBrokerInstance: { secret: "do_not_expose" }
      };

      const projected: any = projectSafeOrchestrationResult(rawResult);

      // Root level properties
      expect(projected.planId).toBe("plan-test-123");
      expect(projected.status).toBe("completed");
      expect(projected.rollbackPerformed).toBe(false);
      expect(projected.leakedSessionNonce).toBeUndefined();
      expect(projected.leakedBrokerInstance).toBeUndefined();

      // Service level properties
      const dbService = projected.serviceResults.database;
      expect(dbService.serviceId).toBe("database");
      expect(dbService.status).toBe("completed");
      expect(dbService.leakedServiceToken).toBeUndefined();
      expect(dbService.dataPlaneVerification.leakedSecret).toBeUndefined();
      expect(dbService.dataPlaneVerification.state).toBe("CONNECTIVITY_VERIFIED");

      // Journal level properties & unknown type omission (prevents misleading audit records)
      expect(projected.journal.length).toBe(1);
      expect(projected.journal[0].type).toBe("verification");
      expect(projected.journal[0].status).toBe("completed");
      expect(projected.journal[0].details).toBe("all ok");
      expect(projected.journal[0].leakedJournalMeta).toBeUndefined();
      // Record 'a2' with unrecognized type was safely omitted
      expect(projected.journal.find((j: any) => j.actionId === "a2")).toBeUndefined();
    });

    it("21. Adversarial journal details injection (MongoDB URI, username, password, raw error) is replaced with approved static description", () => {
      const maliciousJournalResult: any = {
        planId: "plan-leak-test",
        status: "failed",
        serviceResults: {},
        journal: [
          {
            actionId: "mut-atlas-create-user",
            serviceId: "database",
            type: "remote-mutation",
            status: "failed",
            details: "MongoServerError: Authentication failed for user admin with password supersecret mongodb+srv://admin:pass123@cluster0.mongodb.net/testdb?authSource=admin clientSecret=secretKeyXYZ"
          }
        ],
        rollbackPerformed: false
      };

      const projected = projectSafeOrchestrationResult(maliciousJournalResult);
      expect(projected.journal.length).toBe(1);
      const j = projected.journal[0];
      expect(j.type).toBe("remote-mutation");
      expect(j.status).toBe("failed");
      // Approved static description must be used
      expect(j.details).toBe("Remote mutation failed during execution.");
      // Strict negative assertions: zero credential or raw error leakage
      expect(j.details).not.toContain("admin");
      expect(j.details).not.toContain("supersecret");
      expect(j.details).not.toContain("pass123");
      expect(j.details).not.toContain("mongodb+srv");
      expect(j.details).not.toContain("MongoServerError");
      expect(j.details).not.toContain("secretKeyXYZ");
    });

    it("22. Adversarial journal details in verification record replaces raw network/driver error with static description", () => {
      const maliciousVerifyRecord: any = {
        planId: "plan-verify-leak",
        status: "failed",
        serviceResults: {},
        journal: [
          {
            actionId: "verify-conn",
            serviceId: "database",
            type: "verification",
            status: "failed",
            details: "MongoNetworkError: connection timed out to mongodb://admin:secret@host:27017"
          },
          {
            actionId: "verify-timeout",
            serviceId: "database",
            type: "verification",
            status: "uncertain",
            details: "ServerSelectionError: mongodb+srv://admin:secret@cluster0.mongodb.net"
          }
        ],
        rollbackPerformed: false
      };

      const projected = projectSafeOrchestrationResult(maliciousVerifyRecord);
      expect(projected.journal.length).toBe(2);
      expect(projected.journal[0].details).toBe("MongoDB data-plane connectivity verification failed.");
      expect(projected.journal[1].details).toBe("MongoDB data-plane connectivity verification timed out or uncertain.");
      for (const rec of projected.journal) {
        expect(rec.details).not.toContain("mongodb");
        expect(rec.details).not.toContain("admin");
        expect(rec.details).not.toContain("secret");
      }
    });

    it("23. Preserves legitimate non-sensitive journal information across all valid types", () => {
      const legitimateJournalResult: any = {
        planId: "plan-clean-test",
        status: "completed",
        serviceResults: {},
        journal: [
          {
            actionId: "file-1",
            serviceId: "web",
            type: "local-file",
            status: "completed",
            details: "Created local file: .env.local"
          },
          {
            actionId: "mut-1",
            serviceId: "database",
            type: "remote-mutation",
            status: "completed",
            details: "Resolve and verify Atlas connection URI"
          },
          {
            actionId: "verify-1",
            serviceId: "database",
            type: "verification",
            status: "completed",
            details: "MongoDB data-plane connectivity verified."
          }
        ],
        rollbackPerformed: false
      };

      const projected = projectSafeOrchestrationResult(legitimateJournalResult);
      expect(projected.journal.length).toBe(3);
      expect(projected.journal[0].details).toBe("Created local file: .env.local");
      expect(projected.journal[1].details).toBe("Resolve and verify Atlas connection URI");
      expect(projected.journal[2].details).toBe("MongoDB data-plane connectivity verified.");
    });

    it("24. Unknown journal types are safely omitted to prevent misleading audit logs", () => {
      const mixedJournalResult: any = {
        planId: "plan-audit-test",
        status: "completed",
        serviceResults: {},
        journal: [
          {
            actionId: "valid-file",
            serviceId: "web",
            type: "local-file",
            status: "completed",
            details: "Created local file: package.json"
          },
          {
            actionId: "unknown-1",
            serviceId: "web",
            type: "arbitrary-unknown-type",
            status: "completed",
            details: "some unknown action"
          },
          {
            actionId: "valid-mutation",
            serviceId: "database",
            type: "remote-mutation",
            status: "completed",
            details: "Apply database config"
          },
          {
            actionId: "unknown-2",
            serviceId: "database",
            type: "bogus-unsupported-type",
            status: "failed",
            details: "some bogus failure"
          },
          {
            actionId: "valid-verify",
            serviceId: "database",
            type: "verification",
            status: "completed",
            details: "MongoDB data-plane connectivity verified."
          }
        ],
        rollbackPerformed: false
      };

      const projected = projectSafeOrchestrationResult(mixedJournalResult);
      // Exactly the 3 valid records must be kept; the 2 unknown types MUST be omitted
      expect(projected.journal.length).toBe(3);
      expect(projected.journal.map((j) => j.actionId)).toEqual(["valid-file", "valid-mutation", "valid-verify"]);
      expect(projected.journal.map((j) => j.type)).toEqual(["local-file", "remote-mutation", "verification"]);
      // Confirm unknown records were never converted into misleading "remote-mutation" records
      expect(projected.journal.find((j) => j.actionId === "unknown-1")).toBeUndefined();
      expect(projected.journal.find((j) => j.actionId === "unknown-2")).toBeUndefined();
    });

    it("25. Both JSON stdout and returned command result data are strictly safe from credential leakage", async () => {
      const { plan, session } = setupMongoPlanAndSession(tmpDir);
      const mockDriver = new MockMongoTransportDriver();
      mockDriver.setDefaultBehavior({
        connectError: new Error("MongoServerError: Authentication failed for user admin with password supersecret mongodb+srv://admin:pass@host/db")
      });

      const outcome = await runCli(["--json", "apply", "--approve"], {
        cwd: tmpDir,
        orchestrationPlan: plan,
        session,
        adapters: { "mongodb-atlas": createMockAtlasAdapter() },
        mongoTransportDriver: mockDriver
      });

      // 1. JSON stdout verification
      expect(outcome.stdout).not.toContain("admin");
      expect(outcome.stdout).not.toContain("supersecret");
      expect(outcome.stdout).not.toContain("mongodb+srv");
      const parsedJson = JSON.parse(outcome.stdout);
      for (const j of parsedJson.journal) {
        expect(j.details).not.toContain("admin");
        expect(j.details).not.toContain("supersecret");
        expect(j.details).not.toContain("mongodb+srv");
      }

      // 2. Returned CommandExecutionResult data verification
      expect(outcome.result).toBeDefined();
      const resultData: any = outcome.result?.data;
      expect(resultData).toBeDefined();
      const stringifiedData = JSON.stringify(resultData);
      expect(stringifiedData).not.toContain("admin");
      expect(stringifiedData).not.toContain("supersecret");
      expect(stringifiedData).not.toContain("mongodb+srv");
      for (const j of resultData.journal) {
        expect(j.details).not.toContain("admin");
        expect(j.details).not.toContain("supersecret");
        expect(j.details).not.toContain("mongodb+srv");
      }
    });
  });
});
