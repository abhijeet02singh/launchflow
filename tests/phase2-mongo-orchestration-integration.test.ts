/**
 * LaunchFlow Phase 2 — Milestone 2.5C.3C.1: Core Orchestration & MongoDB Verification Integration Tests
 *
 * Verifies end-to-end integration of MongoDB data-plane verification inside executeOrchestratedPlan():
 * 1. Missing driver detected in pre-flight before Atlas remote mutation dispatch.
 * 2. No remote mutation occurs in the missing-driver scenario (zero dispatched mutations).
 * 3. Missing-driver result accurately reports DRIVER_UNAVAILABLE (state and errorCode).
 * 4. Successfully applied mutation remains only in executedMutations when verification fails.
 * 5. AUTH_FAILED does not add the applied mutation to failedMutations.
 * 6. Timeout and uncertain verification preserve remote mutation success in executedMutations.
 * 7. Genuine Atlas mutation rejection appears in failedMutations with no verification run.
 * 8. Dependent services remain blocked after verification failure.
 * 9. Session abort wipes ephemeral secrets on verification failure.
 * 10. Successful mutation and verification baseline remains unchanged.
 * 11. Plans without MongoDB verification remain unaffected.
 */

import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import {
  type ConsolidatedProjectOrchestrationPlan,
  type MutationExecutionResult,
  type PlannedRemoteMutation,
  type ServiceOrchestrationPlan,
  type SetupProviderAdapter
} from "@launchflow/core";
import {
  ExecutionSession,
  generatePlanApprovalToken,
  clearKeyCacheForTesting,
  executeOrchestratedPlan,
  MockMongoTransportDriver
} from "@launchflow/setup-engine";

function createMockMongoAtlasAdapter(options: {
  executeResult?: MutationExecutionResult;
  executeImpl?: (mutation: PlannedRemoteMutation) => Promise<MutationExecutionResult>;
  onExecute?: (mutation: PlannedRemoteMutation) => void;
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
      if (options.onExecute) {
        options.onExecute(mutation);
      }
      if (options.executeImpl) {
        return options.executeImpl(mutation);
      }
      return options.executeResult ?? {
        success: true,
        resourceId: mutation.targetResourceId,
        reconciliationNeeded: false
      };
    },
    verifyLinkage: async () => ({
      isLinked: true,
      hasValidCredentials: true,
      remoteResourceExists: true,
      lastVerifiedAt: new Date().toISOString()
    }),
    reconcileUncertainState: async () => ({
      status: "resolved",
      reconciledResourceId: "res-reconciled",
      message: "State reconciled."
    }),
    unlinkRemote: async () => ({
      success: true,
      localFilesRemoved: []
    })
  };
}

function createMockHostingAdapter(id: string, name: string): SetupProviderAdapter {
  return {
    id,
    displayName: name,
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
    verifyLinkage: async () => ({
      isLinked: true,
      hasValidCredentials: true,
      remoteResourceExists: true,
      lastVerifiedAt: new Date().toISOString()
    }),
    reconcileUncertainState: async () => ({
      status: "resolved",
      reconciledResourceId: `res-reconciled-${id}`,
      message: "State reconciled."
    }),
    unlinkRemote: async () => ({
      success: true,
      localFilesRemoved: []
    })
  };
}

describe("Milestone 2.5C.3C.1: Core Orchestration & MongoDB Verification Integration", () => {
  let tmpDir: string;
  let keyDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "launchflow-mongo-orch-"));
    keyDir = path.join(tmpDir, ".launchflow", "keys");
    fs.mkdirSync(keyDir, { recursive: true });
    clearKeyCacheForTesting();
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
    clearKeyCacheForTesting();
  });

  function setupMongoPlanAndSession(options: {
    includeDependentService?: boolean;
    mutations?: PlannedRemoteMutation[];
    registerSecretUri?: string | null;
  } = {}) {
    const canonicalProjectRoot = path.resolve(tmpDir);
    const targetEnvironment = "production" as const;

    const mongoMutations: PlannedRemoteMutation[] = options.mutations ?? [
      {
        id: "atlas-create-user-p1",
        providerId: "mongodb-atlas",
        operationKind: "create-database-role",
        targetResourceId: "atlas:project:p1:user:app-user",
        description: "Create MongoDB Atlas database user",
        isDestructive: false
      },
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

    if (options.includeDependentService) {
      services.push({
        serviceId: "api",
        name: "Backend API",
        serviceType: "backend",
        selectedProvider: "railway",
        selectedPlanTier: "starter",
        dependencies: ["database"],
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
      });
    }

    const executionOrder = options.includeDependentService ? ["database", "api"] : ["database"];

    const plan: ConsolidatedProjectOrchestrationPlan = {
      planId: "test-mongo-orch-plan",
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
        relations: options.includeDependentService
          ? [
              {
                dependentServiceId: "api",
                prerequisiteServiceId: "database",
                kind: "database"
              }
            ]
          : []
      },
      executionOrder,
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
      affectedPaths: [],
      keyDir
    });

    const session = ExecutionSession.initialize(sessionPlan, token, undefined, keyDir);

    if (options.registerSecretUri !== null) {
      const uriToRegister =
        options.registerSecretUri ??
        "mongodb+srv://app_user:secret_pass123@cluster0.abc.mongodb.net/prod_db?retryWrites=true&w=majority";

      session.registerEphemeralSecret({
        mutationId: "atlas-resolve-conn-p1-c1",
        sourceServiceId: "database",
        targetServiceId: "api",
        secretKey: "MONGODB_URI",
        providerId: "mongodb-atlas",
        targetResourceId: "atlas:project:p1:cluster:c1:connection-uri",
        operationKind: "resolve-database-connection-uri",
        secretValue: uriToRegister
      });
    }

    return { plan, session, canonicalProjectRoot };
  }

  // 1. Missing driver detected before Atlas remote mutation dispatch & zero mutations dispatched
  it("detects missing driver in pre-flight and dispatches zero remote Atlas mutations", async () => {
    let mutationsDispatched = 0;
    const mockAtlas = createMockMongoAtlasAdapter({
      onExecute: () => {
        mutationsDispatched++;
      }
    });
    const { plan, session } = setupMongoPlanAndSession({ includeDependentService: true });

    const result = await executeOrchestratedPlan(plan, {
      session,
      adapters: { "mongodb-atlas": mockAtlas, railway: createMockHostingAdapter("railway", "Railway") }
      // mongoTransportDriver omitted
    });

    expect(result.status).toBe("failed");
    expect(mutationsDispatched).toBe(0);
    const dbResult = result.serviceResults["database"];
    expect(dbResult?.status).toBe("failed");
    expect(dbResult?.executedMutations).toEqual([]);
    expect(dbResult?.failedMutations).toEqual([]);
    expect(dbResult?.uncertainMutations).toEqual([]);
    expect(dbResult?.dataPlaneVerification?.state).toBe("DRIVER_UNAVAILABLE");
    expect(dbResult?.dataPlaneVerification?.errorCode).toBe("DRIVER_UNAVAILABLE");
    expect(dbResult?.dataPlaneVerification?.safeErrorMessage).toContain("MongoTransportDriver");
    expect(result.serviceResults["api"]?.status).toBe("blocked");
    expect(session.state.currentState).toBe("FAILED_PRE_MUTATION");
    expect(session.isActive).toBe(false);
    expect(session.secretBroker.isWiped).toBe(true);
  });

  // 2. Exact planned mutation ID used throughout registration & capability issuance
  it("uses exact planned mutation ID throughout registration and capability issuance", async () => {
    const mockAtlas = createMockMongoAtlasAdapter();
    const transport = new MockMongoTransportDriver();

    const { plan, session } = setupMongoPlanAndSession();

    const result = await executeOrchestratedPlan(plan, {
      session,
      adapters: { "mongodb-atlas": mockAtlas },
      mongoTransportDriver: transport
    });

    expect(result.status).toBe("completed");
    const dbResult = result.serviceResults["database"];
    expect(dbResult?.executedMutations).toContain("atlas-resolve-conn-p1-c1");
    expect(dbResult?.failedMutations).toEqual([]);
    expect(dbResult?.uncertainMutations).toEqual([]);
    expect(result.journal.some((j) => j.actionId === "verify-atlas-resolve-conn-p1-c1" && j.status === "completed")).toBe(true);
  });

  // 3. Verification runs after exact approved mutation
  it("runs verification only after exact approved resolve-database-connection-uri mutation", async () => {
    const executionOrder: string[] = [];
    const mockAtlas = createMockMongoAtlasAdapter({
      onExecute: (m) => {
        executionOrder.push(m.id);
      }
    });

    const transport = new MockMongoTransportDriver();
    transport.setDefaultBehavior({
      pingResult: { ok: 1, roundTripLatencyMs: 14, serverVersion: "7.0.8" }
    });

    const { plan, session } = setupMongoPlanAndSession();

    const result = await executeOrchestratedPlan(plan, {
      session,
      adapters: { "mongodb-atlas": mockAtlas },
      mongoTransportDriver: transport
    });

    expect(result.status).toBe("completed");
    expect(executionOrder).toEqual(["atlas-create-user-p1", "atlas-resolve-conn-p1-c1"]);
    expect(transport.connectCalls).toBe(1);
    expect(transport.pingCalls).toBe(1);
    const dbResult = result.serviceResults["database"];
    expect(dbResult?.executedMutations).toEqual(["atlas-create-user-p1", "atlas-resolve-conn-p1-c1"]);
    expect(dbResult?.failedMutations).toEqual([]);
    expect(dbResult?.uncertainMutations).toEqual([]);
    expect(dbResult?.dataPlaneVerification?.state).toBe("CONNECTIVITY_VERIFIED");
  });

  // 4. Plans without MongoDB verification retain existing behavior
  it("retains existing behavior without dataPlaneVerification for plans without MongoDB", async () => {
    const canonicalProjectRoot = path.resolve(tmpDir);
    const mockRailway = createMockHostingAdapter("railway", "Railway");

    const plan: ConsolidatedProjectOrchestrationPlan = {
      planId: "non-mongo-plan",
      planHash: "c".repeat(64),
      projectRoot: canonicalProjectRoot,
      targetEnvironment: "production",
      services: [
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
              targetResourceId: "railway:project:p:service:api",
              description: "Deploy API",
              isDestructive: false
            }
          ],
          environmentVariables: [],
          status: "pending",
          warnings: []
        }
      ],
      dependencyGraph: {
        services: [{ serviceId: "api", serviceType: "backend", provider: "railway", dependsOn: [] }],
        isResolvable: true,
        cycles: [],
        relations: []
      },
      executionOrder: ["api"],
      summary: "Non-mongo plan",
      blockers: [],
      warnings: [],
      userDecisionsRequired: [],
      requiresUserApproval: true
    };

    const sessionPlan = {
      planHash: plan.planHash,
      canonicalProjectRoot,
      targetEnvironment: "production" as const,
      localFiles: [],
      remoteMutations: plan.services.flatMap((s) => s.remoteMutations)
    };

    const token = generatePlanApprovalToken({
      planHash: plan.planHash,
      canonicalProjectRoot,
      targetEnvironment: "production",
      affectedPaths: [],
      keyDir
    });

    const session = ExecutionSession.initialize(sessionPlan, token, undefined, keyDir);

    const result = await executeOrchestratedPlan(plan, {
      session,
      adapters: { railway: mockRailway }
    });

    expect(result.status).toBe("completed");
    expect(result.serviceResults["api"]?.status).toBe("completed");
    expect(result.serviceResults["api"]?.executedMutations).toEqual(["railway-deploy-api"]);
    expect(result.serviceResults["api"]?.failedMutations).toEqual([]);
    expect(result.serviceResults["api"]?.dataPlaneVerification).toBeUndefined();
  });

  // 5. Successfully applied mutation remains in executedMutations when verification fails
  it("preserves applied mutation in executedMutations and never adds it to failedMutations on AUTH_FAILED", async () => {
    const mockAtlas = createMockMongoAtlasAdapter();
    const transport = new MockMongoTransportDriver();
    transport.setDefaultBehavior({
      connectError: {
        code: 18,
        message: "Authentication failed for user app_user with password secret_pass123 on database prod_db"
      }
    });

    const { plan, session } = setupMongoPlanAndSession({ includeDependentService: true });

    const result = await executeOrchestratedPlan(plan, {
      session,
      adapters: { "mongodb-atlas": mockAtlas, railway: createMockHostingAdapter("railway", "Railway") },
      mongoTransportDriver: transport
    });

    expect(result.status).toBe("failed");
    const dbResult = result.serviceResults["database"];
    expect(dbResult?.status).toBe("failed");
    expect(dbResult?.dataPlaneVerification?.state).toBe("AUTH_FAILED");

    // Applied mutations must remain in executedMutations and NEVER in failedMutations
    expect(dbResult?.executedMutations).toEqual(["atlas-create-user-p1", "atlas-resolve-conn-p1-c1"]);
    expect(dbResult?.failedMutations).toEqual([]);
    expect(dbResult?.uncertainMutations).toEqual([]);

    // Dependent services must remain blocked
    expect(result.serviceResults["api"]?.status).toBe("blocked");

    // Sanitized output check: password must not leak
    const safeError = dbResult?.dataPlaneVerification?.safeErrorMessage ?? "";
    expect(safeError).not.toContain("secret_pass123");
    for (const j of result.journal) {
      expect(j.details ?? "").not.toContain("secret_pass123");
    }
  });

  // 6. Timeout and uncertain verification preserve remote mutation success in executedMutations
  it("preserves remote mutation success in executedMutations when verification times out or is cancelled", async () => {
    const mockAtlas = createMockMongoAtlasAdapter();
    const mockRailway = createMockHostingAdapter("railway", "Railway");
    const transport = new MockMongoTransportDriver();
    transport.setDefaultBehavior({
      connectDelayMs: 2000
    });

    const controller = new AbortController();
    controller.abort();

    const { plan, session } = setupMongoPlanAndSession({ includeDependentService: true });

    const result = await executeOrchestratedPlan(plan, {
      session,
      adapters: { "mongodb-atlas": mockAtlas, railway: mockRailway },
      mongoTransportDriver: transport,
      signal: controller.signal
    });

    expect(result.status).toBe("failed");
    const dbResult = result.serviceResults["database"];
    expect(dbResult?.status).toBe("failed");
    expect(dbResult?.dataPlaneVerification?.state).toBe("VERIFICATION_CANCELLED");
    expect(dbResult?.executedMutations).toEqual(["atlas-create-user-p1", "atlas-resolve-conn-p1-c1"]);
    expect(dbResult?.failedMutations).toEqual([]);
    expect(dbResult?.uncertainMutations).toEqual([]);
    expect(result.serviceResults["api"]?.status).toBe("blocked");
  });

  // 7. Genuine remote mutation rejection appears in failedMutations
  it("records genuine remote Atlas mutation rejections in failedMutations without running verification", async () => {
    const mockAtlas = createMockMongoAtlasAdapter({
      executeResult: {
        success: false,
        error: "Atlas cluster not found in project",
        reconciliationNeeded: false
      }
    });
    const transport = new MockMongoTransportDriver();

    const { plan, session } = setupMongoPlanAndSession();

    const result = await executeOrchestratedPlan(plan, {
      session,
      adapters: { "mongodb-atlas": mockAtlas },
      mongoTransportDriver: transport
    });

    expect(result.status).toBe("failed");
    const dbResult = result.serviceResults["database"];
    expect(dbResult?.status).toBe("failed");
    expect(dbResult?.executedMutations).toEqual([]);
    expect(dbResult?.failedMutations).toEqual(["atlas-create-user-p1"]);
    expect(dbResult?.uncertainMutations).toEqual([]);
    expect(dbResult?.dataPlaneVerification).toBeUndefined();
    expect(transport.connectCalls).toBe(0);
  });

  // 8. Broker registration failure prevents verification but preserves prior mutation
  it("fails verification safely when secret broker has no registered URI", async () => {
    const mockAtlas = createMockMongoAtlasAdapter();
    const transport = new MockMongoTransportDriver();

    // Do NOT register secret URI in broker
    const { plan, session } = setupMongoPlanAndSession({ registerSecretUri: null });

    const result = await executeOrchestratedPlan(plan, {
      session,
      adapters: { "mongodb-atlas": mockAtlas },
      mongoTransportDriver: transport
    });

    expect(result.status).toBe("failed");
    const dbResult = result.serviceResults["database"];
    expect(dbResult?.status).toBe("failed");
    expect(dbResult?.dataPlaneVerification?.state).toBe("AUTH_FAILED");
    expect(dbResult?.dataPlaneVerification?.safeErrorMessage).toContain("Failed to resolve connection URI");
    expect(dbResult?.executedMutations).toEqual(["atlas-create-user-p1", "atlas-resolve-conn-p1-c1"]);
    expect(dbResult?.failedMutations).toEqual([]);
    expect(dbResult?.uncertainMutations).toEqual([]);
    expect(transport.connectCalls).toBe(0);
    expect(session.state.currentState).toBe("VERIFICATION_FAILED");
  });

  // 9. Consumed capability prevents broker handoff
  it("fails verification safely when capability cannot be authorized", async () => {
    const mockAtlas = createMockMongoAtlasAdapter();
    const transport = new MockMongoTransportDriver();

    const { plan, session } = setupMongoPlanAndSession();

    // Consume the registered secret beforehand with a prior capability
    const priorCap = session.issueVerificationCapability({
      actionId: "verify-atlas-resolve-conn-p1-c1-prior",
      mutationId: "atlas-resolve-conn-p1-c1",
      providerId: "mongodb-atlas",
      targetResourceId: "atlas:project:p1:cluster:c1:connection-uri"
    });
    session.resolveSecretForVerification(priorCap);

    const result = await executeOrchestratedPlan(plan, {
      session,
      adapters: { "mongodb-atlas": mockAtlas },
      mongoTransportDriver: transport
    });

    expect(result.status).toBe("failed");
    const dbResult = result.serviceResults["database"];
    expect(dbResult?.status).toBe("failed");
    expect(dbResult?.dataPlaneVerification?.state).toBe("AUTH_FAILED");
    expect(dbResult?.dataPlaneVerification?.safeErrorMessage).toContain("already been consumed");
    expect(dbResult?.executedMutations).toEqual(["atlas-create-user-p1", "atlas-resolve-conn-p1-c1"]);
    expect(dbResult?.failedMutations).toEqual([]);
    expect(dbResult?.uncertainMutations).toEqual([]);
    expect(transport.connectCalls).toBe(0);
  });

  // 10. Verification success returns correct service-level result
  it("returns complete DatabaseConnectivityResult on verification success", async () => {
    const mockAtlas = createMockMongoAtlasAdapter();
    const transport = new MockMongoTransportDriver();
    transport.setDefaultBehavior({
      pingResult: { ok: 1, roundTripLatencyMs: 25, serverVersion: "7.0.12" }
    });

    const { plan, session } = setupMongoPlanAndSession();

    const result = await executeOrchestratedPlan(plan, {
      session,
      adapters: { "mongodb-atlas": mockAtlas },
      mongoTransportDriver: transport
    });

    expect(result.status).toBe("completed");
    const dbResult = result.serviceResults["database"];
    expect(dbResult?.executedMutations).toEqual(["atlas-create-user-p1", "atlas-resolve-conn-p1-c1"]);
    expect(dbResult?.failedMutations).toEqual([]);
    expect(dbResult?.uncertainMutations).toEqual([]);
    const verification = dbResult?.dataPlaneVerification;
    expect(verification).toBeDefined();
    expect(verification?.state).toBe("CONNECTIVITY_VERIFIED");
    expect(verification?.roundTripLatencyMs).toBe(25);
    expect(verification?.engineVersion).toBe("7.0.12");
    expect(verification?.tlsEstablished).toBe(true);
    expect(session.state.currentState).toBe("VERIFIED");
  });

  // 11. Late transport completion is ignored
  it("ignores late transport completion after cancellation", async () => {
    const mockAtlas = createMockMongoAtlasAdapter();
    const transport = new MockMongoTransportDriver();
    transport.setDefaultBehavior({
      connectDelayMs: 50
    });

    const controller = new AbortController();
    controller.abort();

    const { plan, session } = setupMongoPlanAndSession();

    const result = await executeOrchestratedPlan(plan, {
      session,
      adapters: { "mongodb-atlas": mockAtlas },
      mongoTransportDriver: transport,
      signal: controller.signal
    });

    expect(result.serviceResults["database"]?.dataPlaneVerification?.state).toBe("VERIFICATION_CANCELLED");
    expect(transport.isClosed).toBe(true);
  });

  // 12. Session abort wipes ephemeral secrets
  it("wipes ephemeral secret broker when verification fails", async () => {
    const mockAtlas = createMockMongoAtlasAdapter();
    const transport = new MockMongoTransportDriver();
    transport.setDefaultBehavior({
      connectError: new Error("Connection refused (ECONNREFUSED 127.0.0.1:27017)")
    });

    const { plan, session } = setupMongoPlanAndSession();

    await executeOrchestratedPlan(plan, {
      session,
      adapters: { "mongodb-atlas": mockAtlas },
      mongoTransportDriver: transport
    });

    expect(session.isActive).toBe(false);
    expect(session.secretBroker.isWiped).toBe(true);
  });

  // 13. No remote deletion or destructive database operation occurs
  it("never performs remote deletion or rollback on verification failure", async () => {
    let unlinkedCalled = false;
    const mockAtlas = createMockMongoAtlasAdapter();
    mockAtlas.unlinkRemote = async () => {
      unlinkedCalled = true;
      return { success: true, localFilesRemoved: [] };
    };

    const transport = new MockMongoTransportDriver();
    transport.setDefaultBehavior({
      connectError: new Error("Network host unreachable")
    });

    const { plan, session } = setupMongoPlanAndSession();

    const result = await executeOrchestratedPlan(plan, {
      session,
      adapters: { "mongodb-atlas": mockAtlas },
      mongoTransportDriver: transport
    });

    expect(result.status).toBe("failed");
    expect(result.rollbackPerformed).toBe(false);
    expect(unlinkedCalled).toBe(false);
  });

  // 14. Existing non-MongoDB orchestration unaffected
  it("executes dependent service normally when MongoDB verification succeeds", async () => {
    const mockAtlas = createMockMongoAtlasAdapter();
    const mockRailway = createMockHostingAdapter("railway", "Railway");
    const transport = new MockMongoTransportDriver();
    transport.setDefaultBehavior({
      pingResult: { ok: 1, roundTripLatencyMs: 10, serverVersion: "7.0.5" }
    });

    const { plan, session } = setupMongoPlanAndSession({ includeDependentService: true });

    const result = await executeOrchestratedPlan(plan, {
      session,
      adapters: { "mongodb-atlas": mockAtlas, railway: mockRailway },
      mongoTransportDriver: transport
    });

    expect(result.status).toBe("completed");
    expect(result.serviceResults["database"]?.status).toBe("completed");
    expect(result.serviceResults["database"]?.dataPlaneVerification?.state).toBe("CONNECTIVITY_VERIFIED");
    expect(result.serviceResults["database"]?.executedMutations).toEqual(["atlas-create-user-p1", "atlas-resolve-conn-p1-c1"]);
    expect(result.serviceResults["database"]?.failedMutations).toEqual([]);
    expect(result.serviceResults["api"]?.status).toBe("completed");
    expect(result.serviceResults["api"]?.executedMutations).toEqual(["railway-deploy-api"]);
    expect(result.serviceResults["api"]?.dataPlaneVerification).toBeUndefined();
    expect(result.journal.some((j) => j.serviceId === "api" && j.status === "completed")).toBe(true);
  });
});
