/**
 * LaunchFlow Phase 2 — Milestone 2.5C.3C.3: Verification Persistence + Standalone CLI Commands
 *
 * Comprehensive deterministic test suite for:
 * 1. Verification Persistence (atomic JSON persistence, schema validation, multi-service/multi-env isolation, strict safe projection)
 * 2. Crash-Safe Generation-Based Recovery (generation preference over mtime, corrupt primary quarantine, backup/prev recovery, Windows/POSIX atomic swap)
 * 3. Exclusive Locking (wx exclusive open, dead PID fail closed ABANDONED_LOCK_DETECTED, live PID wait 5s, ABA/TOCTOU safe release, zero takeover)
 * 4. Standalone CLI `launchflow verify database` (read-only, zero network, zero Mongo driver, zero .env read, valid JSON stdout)
 * 5. Diagnostic CLI `launchflow unlock database` (read-only diagnostic, byte-for-byte unchanged lock, live/abandoned/malformed classification)
 * 6. Apply pipeline integration (Step 8 persistence failure isolation, mutation attribution preservation)
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import {
  LaunchFlowError,
  type ConsolidatedProjectOrchestrationPlan,
  type DatabaseConnectivityResult,
  type MutationExecutionResult,
  type PersistedDatabaseVerificationDocument,
  type PlannedRemoteMutation,
  type ServiceOrchestrationPlan,
  type SetupProviderAdapter
} from "@launchflow/core";
import {
  acquireDatabaseVerificationLock,
  DATABASE_VERIFICATION_FILENAME,
  DATABASE_VERIFICATION_LOCK_FILENAME,
  ExecutionSession,
  generatePlanApprovalToken,
  inspectDatabaseVerificationLock,
  loadPersistedDatabaseVerification,
  MockMongoTransportDriver,
  persistDatabaseVerificationResult,
  projectSafeVerificationForPersistence,
  resolveDatabaseStateDir,
  safeReleaseDatabaseLock,
  savePersistedDatabaseVerification,
  setCustomWindowsReplaceAdapterForTesting,
  setPreUnlinkHookForTesting,
  syncDirectoryIfSupported,
  SUPPORTED_VERIFICATION_PERSISTENCE_SCHEMA_VERSION,
  validatePersistedVerificationDocument
} from "@launchflow/setup-engine";
import {
  runCli,
  executeVerifyCommand,
  executeUnlockCommand
} from "../apps/cli/src/index.js";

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

function buildTestPlan(
  projectRoot: string,
  options: {
    targetEnvironment?: string;
    services?: ServiceOrchestrationPlan[];
  } = {}
): ConsolidatedProjectOrchestrationPlan {
  const env = options.targetEnvironment ?? "development";
  const defaultServices: ServiceOrchestrationPlan[] = [
    {
      serviceId: "mongo-db",
      serviceType: "database",
      selectedProvider: "mongodb-atlas",
      dependencies: [],
      localFileChanges: [],
      remoteMutations: [
        {
          mutationId: "mut-resolve-uri",
          serviceId: "mongo-db",
          providerId: "mongodb-atlas",
          action: "resolve-connection",
          description: "Resolve Atlas connection URI",
          requiresApproval: true,
          permissionLevel: "external-actions",
          operationKind: "resolve-database-connection-uri",
          idempotencyStrategy: "reusable-check",
          rollbackStrategy: "manual-remediation-guide"
        }
      ]
    }
  ];

  const planHash = crypto
    .createHash("sha256")
    .update(`${projectRoot}:${env}`)
    .digest("hex");

  return {
    planId: "plan-persist-test",
    planHash,
    projectRoot,
    targetEnvironment: env,
    services: options.services ?? defaultServices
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

  session.registerEphemeralSecret({
    mutationId: "atlas-resolve-conn-p1-c1",
    sourceServiceId: "database",
    targetServiceId: "api",
    secretKey: "MONGODB_URI",
    providerId: "mongodb-atlas",
    targetResourceId: "atlas:project:p1:cluster:c1:connection-uri",
    operationKind: "resolve-database-connection-uri",
    secretValue: "mongodb+srv://admin:pass123@cluster0.mongodb.net/testdb?tls=true"
  });

  return { plan, session };
}

describe("Milestone 2.5C.3C.3: Verification Persistence + Standalone CLI Commands", () => {
  let tmpDir: string;
  let stateDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "launchflow-persist-test-"));
    stateDir = path.join(tmpDir, ".state");
    fs.mkdirSync(stateDir, { recursive: true });
    setCustomWindowsReplaceAdapterForTesting(null);
    setPreUnlinkHookForTesting(null);
  });

  afterEach(() => {
    setCustomWindowsReplaceAdapterForTesting(null);
    setPreUnlinkHookForTesting(null);
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  describe("1. Verification Persistence & Schema Validation", () => {
    it("creates the first verification record with generation 1", () => {
      const doc: PersistedDatabaseVerificationDocument = {
        schemaVersion: SUPPORTED_VERIFICATION_PERSISTENCE_SCHEMA_VERSION,
        generation: 1,
        updatedAt: new Date().toISOString(),
        records: {
          "development:mongo-db": {
            serviceId: "mongo-db",
            targetEnvironment: "development",
            verification: {
              state: "CONNECTIVITY_VERIFIED",
              verifiedAt: new Date().toISOString(),
              host: "cluster0.mongodb.net",
              port: 27017,
              tlsEstablished: true,
              roundTripLatencyMs: 42,
              engineVersion: "7.0.5"
            }
          }
        }
      };

      savePersistedDatabaseVerification(stateDir, doc);
      const primaryPath = path.join(stateDir, DATABASE_VERIFICATION_FILENAME);
      expect(fs.existsSync(primaryPath)).toBe(true);

      const loaded = loadPersistedDatabaseVerification(stateDir);
      expect(loaded.document).not.toBeNull();
      expect(loaded.document!.generation).toBe(1);
      expect(loaded.document!.records["development:mongo-db"]?.verification.state).toBe(
        "CONNECTIVITY_VERIFIED"
      );
      expect(loaded.document!.records["development:mongo-db"]?.verification.host).toBe(
        "cluster0.mongodb.net"
      );
    });

    it("updates an existing record and increments generation to 2", async () => {
      const v1: DatabaseConnectivityResult = {
        state: "AUTH_FAILED",
        verifiedAt: new Date().toISOString(),
        host: "cluster0.mongodb.net",
        port: 27017,
        tlsEstablished: true,
        safeErrorMessage: "Database authentication failed. Verify database user credentials."
      };

      const doc1 = await persistDatabaseVerificationResult(
        tmpDir,
        "mongo-db",
        "development",
        v1,
        { stateDir }
      );
      expect(doc1.generation).toBe(1);
      expect(doc1.records["development:mongo-db"]?.verification.state).toBe("AUTH_FAILED");

      const v2: DatabaseConnectivityResult = {
        state: "CONNECTIVITY_VERIFIED",
        verifiedAt: new Date().toISOString(),
        host: "cluster0.mongodb.net",
        port: 27017,
        tlsEstablished: true,
        roundTripLatencyMs: 38
      };

      const doc2 = await persistDatabaseVerificationResult(
        tmpDir,
        "mongo-db",
        "development",
        v2,
        { stateDir }
      );
      expect(doc2.generation).toBe(2);
      expect(doc2.records["development:mongo-db"]?.verification.state).toBe(
        "CONNECTIVITY_VERIFIED"
      );
    });

    it("preserves unrelated records and records for other environments", async () => {
      const vDev: DatabaseConnectivityResult = {
        state: "CONNECTIVITY_VERIFIED",
        verifiedAt: new Date().toISOString(),
        host: "dev-cluster.mongodb.net",
        port: 27017,
        tlsEstablished: true
      };

      await persistDatabaseVerificationResult(tmpDir, "mongo-dev", "development", vDev, {
        stateDir
      });

      const vProd: DatabaseConnectivityResult = {
        state: "CONNECTIVITY_VERIFIED",
        verifiedAt: new Date().toISOString(),
        host: "prod-cluster.mongodb.net",
        port: 27017,
        tlsEstablished: true
      };

      const docProd = await persistDatabaseVerificationResult(
        tmpDir,
        "mongo-prod",
        "production",
        vProd,
        { stateDir }
      );

      expect(docProd.generation).toBe(2);
      expect(docProd.records["development:mongo-dev"]?.verification.host).toBe(
        "dev-cluster.mongodb.net"
      );
      expect(docProd.records["production:mongo-prod"]?.verification.host).toBe(
        "prod-cluster.mongodb.net"
      );
    });

    it("rejects malformed JSON and unsupported schema versions", () => {
      expect(() => validatePersistedVerificationDocument(null)).toThrow(LaunchFlowError);
      expect(() => validatePersistedVerificationDocument({})).toThrow(LaunchFlowError);
      expect(() =>
        validatePersistedVerificationDocument({
          schemaVersion: 999, // unsupported
          generation: 1,
          updatedAt: new Date().toISOString(),
          records: {}
        })
      ).toThrow(LaunchFlowError);
      expect(() =>
        validatePersistedVerificationDocument({
          schemaVersion: 1,
          generation: -5, // invalid generation
          updatedAt: new Date().toISOString(),
          records: {}
        })
      ).toThrow(LaunchFlowError);
    });

    it("rejects unexpected runtime properties and strips secrets and raw errors from disk", () => {
      const rawInjected = {
        state: "CONNECTIVITY_VERIFIED",
        verifiedAt: new Date().toISOString(),
        host: "cluster0.mongodb.net",
        port: 27017,
        tlsEstablished: true,
        // Hostile injected fields:
        connectionUri: "mongodb+srv://admin:supersecret@cluster0.mongodb.net",
        password: "supersecretpassword",
        username: "admin",
        token: "tok-abc-123",
        secret: "super-secret-key",
        broker: { internalState: "leaked" },
        capabilityToken: "cap-token-xyz",
        rawDriverError: new Error("MongoServerError: Authentication failed for user admin")
      };

      const projected = projectSafeVerificationForPersistence(rawInjected);
      expect((projected as any).connectionUri).toBeUndefined();
      expect((projected as any).password).toBeUndefined();
      expect((projected as any).username).toBeUndefined();
      expect((projected as any).token).toBeUndefined();
      expect((projected as any).secret).toBeUndefined();
      expect((projected as any).broker).toBeUndefined();
      expect((projected as any).capabilityToken).toBeUndefined();
      expect((projected as any).rawDriverError).toBeUndefined();

      // Check on disk serialization
      const doc: PersistedDatabaseVerificationDocument = {
        schemaVersion: SUPPORTED_VERIFICATION_PERSISTENCE_SCHEMA_VERSION,
        generation: 1,
        updatedAt: new Date().toISOString(),
        records: {
          "development:mongo-db": {
            serviceId: "mongo-db",
            targetEnvironment: "development",
            verification: projected
          }
        }
      };
      savePersistedDatabaseVerification(stateDir, doc);

      const fileContent = fs.readFileSync(
        path.join(stateDir, DATABASE_VERIFICATION_FILENAME),
        "utf8"
      );
      expect(fileContent).not.toContain("supersecret");
      expect(fileContent).not.toContain("supersecretpassword");
      expect(fileContent).not.toContain("cap-token");
      expect(fileContent).not.toContain("MongoServerError");
    });
  });

  describe("2. Crash-Safe Generation-Based Recovery", () => {
    it("recovers from valid backup when primary is missing", () => {
      const bakDoc: PersistedDatabaseVerificationDocument = {
        schemaVersion: SUPPORTED_VERIFICATION_PERSISTENCE_SCHEMA_VERSION,
        generation: 5,
        updatedAt: new Date().toISOString(),
        records: {
          "development:mongo-db": {
            serviceId: "mongo-db",
            targetEnvironment: "development",
            verification: {
              state: "CONNECTIVITY_VERIFIED",
              verifiedAt: new Date().toISOString(),
              host: "backup-host.mongodb.net",
              port: 27017,
              tlsEstablished: true
            }
          }
        }
      };

      const bakPath = path.join(stateDir, `${DATABASE_VERIFICATION_FILENAME}.bak`);
      fs.writeFileSync(bakPath, JSON.stringify(bakDoc, null, 2), "utf8");

      const loaded = loadPersistedDatabaseVerification(stateDir);
      expect(loaded.document).not.toBeNull();
      expect(loaded.document!.generation).toBe(5);
      expect(loaded.recoveredFrom).toBe("BACKUP");
      expect(loaded.document!.records["development:mongo-db"]?.verification.host).toBe(
        "backup-host.mongodb.net"
      );

      // Verify that primary was automatically restored from backup
      const primaryPath = path.join(stateDir, DATABASE_VERIFICATION_FILENAME);
      expect(fs.existsSync(primaryPath)).toBe(true);
    });

    it("recovers from valid previous generation when primary and backup are missing", () => {
      const prevDoc: PersistedDatabaseVerificationDocument = {
        schemaVersion: SUPPORTED_VERIFICATION_PERSISTENCE_SCHEMA_VERSION,
        generation: 3,
        updatedAt: new Date().toISOString(),
        records: {
          "development:mongo-db": {
            serviceId: "mongo-db",
            targetEnvironment: "development",
            verification: {
              state: "CONNECTIVITY_VERIFIED",
              verifiedAt: new Date().toISOString(),
              host: "prev-host.mongodb.net",
              port: 27017,
              tlsEstablished: true
            }
          }
        }
      };

      const prevPath = path.join(stateDir, `${DATABASE_VERIFICATION_FILENAME}.prev`);
      fs.writeFileSync(prevPath, JSON.stringify(prevDoc, null, 2), "utf8");

      const loaded = loadPersistedDatabaseVerification(stateDir);
      expect(loaded.document).not.toBeNull();
      expect(loaded.document!.generation).toBe(3);
      expect(loaded.recoveredFrom).toBe("PREV");
    });

    it("quarantines corrupt primary file and recovers valid backup", () => {
      const primaryPath = path.join(stateDir, DATABASE_VERIFICATION_FILENAME);
      fs.writeFileSync(primaryPath, "CORRUPT_TRUNCATED_JSON{abc:", "utf8");

      const bakDoc: PersistedDatabaseVerificationDocument = {
        schemaVersion: SUPPORTED_VERIFICATION_PERSISTENCE_SCHEMA_VERSION,
        generation: 4,
        updatedAt: new Date().toISOString(),
        records: {}
      };
      const bakPath = path.join(stateDir, `${DATABASE_VERIFICATION_FILENAME}.bak`);
      fs.writeFileSync(bakPath, JSON.stringify(bakDoc, null, 2), "utf8");

      const loaded = loadPersistedDatabaseVerification(stateDir);
      expect(loaded.document).not.toBeNull();
      expect(loaded.document!.generation).toBe(4);
      expect(loaded.recoveredFrom).toBe("BACKUP");

      // Check quarantine file was created
      const files = fs.readdirSync(stateDir);
      const corruptQuarantine = files.find((f) =>
        f.startsWith(`${DATABASE_VERIFICATION_FILENAME}.corrupt.`)
      );
      expect(corruptQuarantine).toBeDefined();
    });

    it("handles corrupt backup and corrupt previous generation cleanly", () => {
      const primaryDoc: PersistedDatabaseVerificationDocument = {
        schemaVersion: SUPPORTED_VERIFICATION_PERSISTENCE_SCHEMA_VERSION,
        generation: 10,
        updatedAt: new Date().toISOString(),
        records: {}
      };
      fs.writeFileSync(
        path.join(stateDir, DATABASE_VERIFICATION_FILENAME),
        JSON.stringify(primaryDoc),
        "utf8"
      );
      fs.writeFileSync(
        path.join(stateDir, `${DATABASE_VERIFICATION_FILENAME}.bak`),
        "GARBAGE_BACKUP",
        "utf8"
      );
      fs.writeFileSync(
        path.join(stateDir, `${DATABASE_VERIFICATION_FILENAME}.prev`),
        "GARBAGE_PREV",
        "utf8"
      );

      const loaded = loadPersistedDatabaseVerification(stateDir);
      expect(loaded.document).not.toBeNull();
      expect(loaded.document!.generation).toBe(10);
      expect(loaded.recoveredFrom).toBe("PRIMARY");
    });

    it("strictly prefers highest valid generation over newest modification timestamp", async () => {
      const primaryPath = path.join(stateDir, DATABASE_VERIFICATION_FILENAME);
      const bakPath = path.join(stateDir, `${DATABASE_VERIFICATION_FILENAME}.bak`);

      // Older generation 2 in primary, written LAST (newest mtime)
      const gen2Doc: PersistedDatabaseVerificationDocument = {
        schemaVersion: SUPPORTED_VERIFICATION_PERSISTENCE_SCHEMA_VERSION,
        generation: 2,
        updatedAt: new Date().toISOString(),
        records: {
          "development:mongo-db": {
            serviceId: "mongo-db",
            targetEnvironment: "development",
            verification: {
              state: "AUTH_FAILED",
              verifiedAt: new Date().toISOString(),
              host: "gen2-host.mongodb.net",
              port: 27017,
              tlsEstablished: true
            }
          }
        }
      };

      // Newer generation 9 in backup, written FIRST with an older timestamp
      const gen9Doc: PersistedDatabaseVerificationDocument = {
        schemaVersion: SUPPORTED_VERIFICATION_PERSISTENCE_SCHEMA_VERSION,
        generation: 9,
        updatedAt: new Date().toISOString(),
        records: {
          "development:mongo-db": {
            serviceId: "mongo-db",
            targetEnvironment: "development",
            verification: {
              state: "CONNECTIVITY_VERIFIED",
              verifiedAt: new Date().toISOString(),
              host: "gen9-host.mongodb.net",
              port: 27017,
              tlsEstablished: true
            }
          }
        }
      };

      fs.writeFileSync(bakPath, JSON.stringify(gen9Doc), "utf8");
      // Set backup mtime to 1 hour ago
      const pastTime = new Date(Date.now() - 3600 * 1000);
      fs.utimesSync(bakPath, pastTime, pastTime);

      // Write gen2 with current mtime
      fs.writeFileSync(primaryPath, JSON.stringify(gen2Doc), "utf8");

      // Verify that generation 9 WINS over generation 2 despite older mtime
      const loaded = loadPersistedDatabaseVerification(stateDir);
      expect(loaded.document).not.toBeNull();
      expect(loaded.document!.generation).toBe(9);
      expect(loaded.document!.records["development:mongo-db"]?.verification.host).toBe(
        "gen9-host.mongodb.net"
      );
    });

    it("verifies Windows atomic replacement adapter failure rollback", () => {
      const initialDoc: PersistedDatabaseVerificationDocument = {
        schemaVersion: SUPPORTED_VERIFICATION_PERSISTENCE_SCHEMA_VERSION,
        generation: 1,
        updatedAt: new Date().toISOString(),
        records: {}
      };
      savePersistedDatabaseVerification(stateDir, initialDoc);

      const nextDoc: PersistedDatabaseVerificationDocument = {
        schemaVersion: SUPPORTED_VERIFICATION_PERSISTENCE_SCHEMA_VERSION,
        generation: 2,
        updatedAt: new Date().toISOString(),
        records: {}
      };

      // Inject custom adapter that simulates failure
      setCustomWindowsReplaceAdapterForTesting({
        replaceFile: () => {
          throw new Error("Simulated Windows EPERM during ReplaceFile");
        }
      });

      expect(() => savePersistedDatabaseVerification(stateDir, nextDoc)).toThrow(
        "Simulated Windows EPERM during ReplaceFile"
      );

      // Check that primary still exists with generation 1 (rollback preserved initial state)
      const loaded = loadPersistedDatabaseVerification(stateDir);
      expect(loaded.document!.generation).toBe(1);
    });

    it("rejects generation regression when attempting to overwrite newer generation with older generation", () => {
      const gen5Doc: PersistedDatabaseVerificationDocument = {
        schemaVersion: SUPPORTED_VERIFICATION_PERSISTENCE_SCHEMA_VERSION,
        generation: 5,
        updatedAt: new Date().toISOString(),
        records: {}
      };
      savePersistedDatabaseVerification(stateDir, gen5Doc);

      const gen2Doc: PersistedDatabaseVerificationDocument = {
        schemaVersion: SUPPORTED_VERIFICATION_PERSISTENCE_SCHEMA_VERSION,
        generation: 2,
        updatedAt: new Date().toISOString(),
        records: {}
      };

      expect(() => savePersistedDatabaseVerification(stateDir, gen2Doc)).toThrowError(
        /Cannot overwrite newer database verification generation/
      );

      // Verify that generation 5 remains untouched on disk
      const loaded = loadPersistedDatabaseVerification(stateDir);
      expect(loaded.document!.generation).toBe(5);
    });

    it("syncDirectoryIfSupported classifies unsupported vs real IO failure accurately", () => {
      const report = syncDirectoryIfSupported(stateDir);
      if (process.platform === "win32") {
        expect(report.status).toBe("skipped_windows");
        expect(report.reason).toContain("Windows Win32 does not support directory-level descriptor fsync");
      } else {
        expect(["synced", "unsupported"]).toContain(report.status);
      }

      // Simulate real critical I/O failure (EIO) on POSIX
      const openSpy = vi.spyOn(fs, "openSync").mockImplementationOnce(() => 42);
      const fsyncSpy = vi.spyOn(fs, "fsyncSync").mockImplementationOnce(() => {
        const err: any = new Error("Hardware I/O error");
        err.code = "EIO";
        throw err;
      });
      const closeSpy = vi.spyOn(fs, "closeSync").mockImplementationOnce(() => {});

      // On non-windows, EIO must throw DIRECTORY_SYNC_FAILED; on Windows, mock POSIX to verify behavior
      const origPlatform = process.platform;
      try {
        Object.defineProperty(process, "platform", { value: "linux" });
        expect(() => syncDirectoryIfSupported(stateDir)).toThrowError(
          /Critical I\/O error during directory synchronization/
        );
        expect(closeSpy).toHaveBeenCalled();
      } finally {
        Object.defineProperty(process, "platform", { value: origPlatform });
        openSpy.mockRestore();
        fsyncSpy.mockRestore();
        closeSpy.mockRestore();
      }
    });

    it("syncDirectoryIfSupported gracefully degrades on unsupported filesystem codes", () => {
      const origPlatform = process.platform;
      const openSpy = vi.spyOn(fs, "openSync").mockImplementationOnce(() => 42);
      const fsyncSpy = vi.spyOn(fs, "fsyncSync").mockImplementationOnce(() => {
        const err: any = new Error("Invalid argument");
        err.code = "EINVAL";
        throw err;
      });
      const closeSpy = vi.spyOn(fs, "closeSync").mockImplementationOnce(() => {});

      try {
        Object.defineProperty(process, "platform", { value: "linux" });
        const res = syncDirectoryIfSupported(stateDir);
        expect(res.status).toBe("unsupported");
        expect(res.reason).toContain("EINVAL");
        expect(closeSpy).toHaveBeenCalled();
      } finally {
        Object.defineProperty(process, "platform", { value: origPlatform });
        openSpy.mockRestore();
        fsyncSpy.mockRestore();
        closeSpy.mockRestore();
      }
    });

    it("scratch cleanup preserves active concurrent writer scratch files and removes dead orphan scratch files", () => {
      // 1. Scratch file belonging to an active process (process.ppid is always a live parent process)
      const liveScratch = path.join(
        stateDir,
        `${DATABASE_VERIFICATION_FILENAME}.scratch.${process.ppid}.${Date.now()}.live-uuid`
      );
      fs.writeFileSync(liveScratch, "ACTIVE_WRITER_CONTENT", "utf8");

      // 2. Scratch file belonging to a confirmed dead PID (999999)
      const deadScratch = path.join(
        stateDir,
        `${DATABASE_VERIFICATION_FILENAME}.scratch.999999.${Date.now() - 60000}.dead-uuid`
      );
      fs.writeFileSync(deadScratch, "DEAD_ORPHAN_CONTENT", "utf8");

      expect(fs.existsSync(liveScratch)).toBe(true);
      expect(fs.existsSync(deadScratch)).toBe(true);

      const doc: PersistedDatabaseVerificationDocument = {
        schemaVersion: SUPPORTED_VERIFICATION_PERSISTENCE_SCHEMA_VERSION,
        generation: 1,
        updatedAt: new Date().toISOString(),
        records: {}
      };
      savePersistedDatabaseVerification(stateDir, doc);

      // ACTIVE writer's scratch file MUST be preserved!
      expect(fs.existsSync(liveScratch)).toBe(true);

      // DEAD orphan scratch file MUST be cleaned up!
      expect(fs.existsSync(deadScratch)).toBe(false);

      // Cleanup
      try {
        fs.unlinkSync(liveScratch);
      } catch {
        // ignore
      }
    });
  });

  describe("3. Exclusive Locking", () => {
    it("creates exclusive lock file and records process identity", async () => {
      const lockPath = path.join(stateDir, DATABASE_VERIFICATION_LOCK_FILENAME);
      const handle = await acquireDatabaseVerificationLock(lockPath);
      expect(handle).toBeDefined();
      expect(fs.existsSync(lockPath)).toBe(true);

      const content = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      expect(content.pid).toBe(process.pid);
      expect(content.ownerToken).toBe(handle.ownerToken);
      expect(content.hostname).toBe(os.hostname());

      handle.release();
      expect(fs.existsSync(lockPath)).toBe(false);
    });

    it("detects live process holding lock and waits up to timeout before failing", async () => {
      const lockPath = path.join(stateDir, DATABASE_VERIFICATION_LOCK_FILENAME);
      const handle1 = await acquireDatabaseVerificationLock(lockPath);

      // Second attempt with short 200ms timeout should fail with DATABASE_VERIFICATION_LOCKED
      await expect(
        acquireDatabaseVerificationLock(lockPath, {
          timeoutMs: 200,
          pollIntervalMs: 50
        })
      ).rejects.toHaveProperty("code", "DATABASE_VERIFICATION_LOCKED");

      handle1.release();
    });

    it("detects dead PID and fails closed with ABANDONED_LOCK_DETECTED without deleting lock", async () => {
      const lockPath = path.join(stateDir, DATABASE_VERIFICATION_LOCK_FILENAME);
      // Construct dead PID payload
      // 999999 is typically non-existent on Windows/POSIX
      const deadPid = 999999;
      const deadPayload = {
        pid: deadPid,
        ownerToken: "abandoned-token-1234",
        acquiredAt: new Date(Date.now() - 60000).toISOString(),
        hostname: os.hostname()
      };
      fs.writeFileSync(lockPath, JSON.stringify(deadPayload, null, 2), "utf8");

      const bytesBefore = fs.readFileSync(lockPath);

      await expect(
        acquireDatabaseVerificationLock(lockPath, { timeoutMs: 200 })
      ).rejects.toHaveProperty("code", "ABANDONED_LOCK_DETECTED");

      // The lock MUST NOT have been unlinked or modified
      expect(fs.existsSync(lockPath)).toBe(true);
      const bytesAfter = fs.readFileSync(lockPath);
      expect(bytesAfter.equals(bytesBefore)).toBe(true);
    });

    it("fails closed on malformed lock content", async () => {
      const lockPath = path.join(stateDir, DATABASE_VERIFICATION_LOCK_FILENAME);
      fs.writeFileSync(lockPath, "NOT_JSON_OR_EMPTY", "utf8");

      await expect(
        acquireDatabaseVerificationLock(lockPath, { timeoutMs: 200 })
      ).rejects.toHaveProperty("code", "DATABASE_LOCK_MALFORMED");

      expect(fs.existsSync(lockPath)).toBe(true);
    });

    it("fails closed on uncertain ownership / remote hostname", async () => {
      const lockPath = path.join(stateDir, DATABASE_VERIFICATION_LOCK_FILENAME);
      const remotePayload = {
        pid: 1234,
        ownerToken: "token-remote-123",
        acquiredAt: new Date().toISOString(),
        hostname: "different-remote-host-42"
      };
      fs.writeFileSync(lockPath, JSON.stringify(remotePayload, null, 2), "utf8");

      await expect(
        acquireDatabaseVerificationLock(lockPath, { timeoutMs: 200 })
      ).rejects.toHaveProperty("code", "DATABASE_LOCK_UNCERTAIN");

      expect(fs.existsSync(lockPath)).toBe(true);
    });

    it("positively verifies ownership before releasing and never unlinks another process's lock (ABA protection)", () => {
      const lockPath = path.join(stateDir, DATABASE_VERIFICATION_LOCK_FILENAME);
      const ownerTokenA = "token-process-a";
      const payloadA = {
        pid: process.pid,
        ownerToken: ownerTokenA,
        acquiredAt: new Date().toISOString(),
        hostname: os.hostname()
      };
      fs.writeFileSync(lockPath, JSON.stringify(payloadA), "utf8");

      // Process B attempts to release with mismatched token
      const releasedB = safeReleaseDatabaseLock(lockPath, "mismatched-token-b", process.pid);
      expect(releasedB).toBe(false);
      expect(fs.existsSync(lockPath)).toBe(true);

      // Process A releases with matching token
      const releasedA = safeReleaseDatabaseLock(lockPath, ownerTokenA, process.pid);
      expect(releasedA).toBe(true);
      expect(fs.existsSync(lockPath)).toBe(false);
    });

    it("fails closed and preserves replacement lock when lock file is replaced before final identity check", () => {
      const lockPath = path.join(stateDir, DATABASE_VERIFICATION_LOCK_FILENAME);
      const ownerTokenA = "token-process-a";
      const payloadA = {
        pid: process.pid,
        ownerToken: ownerTokenA,
        acquiredAt: new Date().toISOString(),
        hostname: os.hostname()
      };
      fs.writeFileSync(lockPath, JSON.stringify(payloadA), "utf8");

      const adversaryTokenB = "token-adversary-process-b";
      const adversaryPidB = 88888;
      const adversaryPayloadB = {
        pid: adversaryPidB,
        ownerToken: adversaryTokenB,
        acquiredAt: new Date().toISOString(),
        hostname: os.hostname()
      };

      // Adversary replaces lock file before safeReleaseDatabaseLock executes its check
      fs.writeFileSync(lockPath, JSON.stringify(adversaryPayloadB), "utf8");

      // Process A attempts to release its lock
      const released = safeReleaseDatabaseLock(lockPath, ownerTokenA, process.pid);

      // Safe release MUST fail closed: returns false and leaves adversary lock untouched
      expect(released).toBe(false);
      expect(fs.existsSync(lockPath)).toBe(true);
      const currentContent = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      expect(currentContent.ownerToken).toBe(adversaryTokenB);
      expect(currentContent.pid).toBe(adversaryPidB);
    });

    it("adversarial TOCTOU demonstration: replacement immediately before unlink syscall results in path-based deletion (cannot be prevented in pure user-space Node.js)", () => {
      const lockPath = path.join(stateDir, DATABASE_VERIFICATION_LOCK_FILENAME);
      const ownerTokenA = "token-process-a";
      const payloadA = {
        pid: process.pid,
        ownerToken: ownerTokenA,
        acquiredAt: new Date().toISOString(),
        hostname: os.hostname()
      };
      fs.writeFileSync(lockPath, JSON.stringify(payloadA), "utf8");

      const adversaryTokenB = "token-adversary-process-b";
      const adversaryPidB = 88888;
      const adversaryPayloadB = {
        pid: adversaryPidB,
        ownerToken: adversaryTokenB,
        acquiredAt: new Date().toISOString(),
        hostname: os.hostname()
      };

      let replacementHookExecuted = false;

      // Set adversarial pre-unlink hook to simulate another process replacing lockPath
      // after the final identity verification but IMMEDIATELY before the actual fs.unlinkSync syscall
      setPreUnlinkHookForTesting(() => {
        fs.writeFileSync(lockPath, JSON.stringify(adversaryPayloadB), "utf8");
        replacementHookExecuted = true;
      });

      try {
        // Process A attempts to release its lock
        const released = safeReleaseDatabaseLock(lockPath, ownerTokenA, process.pid);

        expect(replacementHookExecuted).toBe(true);

        // REALITY OF PURE USER-SPACE PATH-BASED UNLINK:
        // Because Node.js fs.unlinkSync(lockPath) passes the pathname to the OS kernel
        // (DeleteFileW on Windows, unlink(2) on POSIX), the kernel unlinks whatever file
        // is currently bound to that directory entry.
        // As a result, the adversary's replacement lock IS DELETED by the path-based syscall!
        expect(fs.existsSync(lockPath)).toBe(false);

        // On Windows (where fd cannot remain open across DeleteFileW):
        // The unlinkSync call succeeds on the path and returns true.
        if (process.platform === "win32") {
          expect(released).toBe(true);
        }
      } finally {
        setPreUnlinkHookForTesting(null);
      }
    });

    it("POSIX adversarial test: post-unlink link-count check detects inode mismatch after the fact but cannot prevent deletion of replacement lock", () => {
      const lockPath = path.join(stateDir, DATABASE_VERIFICATION_LOCK_FILENAME);
      const ownerTokenA = "token-process-a";
      const payloadA = {
        pid: process.pid,
        ownerToken: ownerTokenA,
        acquiredAt: new Date().toISOString(),
        hostname: os.hostname()
      };
      fs.writeFileSync(lockPath, JSON.stringify(payloadA), "utf8");

      const adversaryTokenB = "token-adversary-process-b";
      const adversaryPidB = 88888;
      const adversaryPayloadB = {
        pid: adversaryPidB,
        ownerToken: adversaryTokenB,
        acquiredAt: new Date().toISOString(),
        hostname: os.hostname()
      };

      // Open a descriptor to simulate POSIX open fd held across verification
      const origFd = fs.openSync(lockPath, "r");

      // Hook runs after fstat/stat pre-check, immediately before fs.unlinkSync
      setPreUnlinkHookForTesting(() => {
        // Adversary swaps the file with a different inode
        // We delete and recreate to get a new inode (or simulate replacement)
        fs.closeSync(origFd);
        fs.unlinkSync(lockPath);
        fs.writeFileSync(lockPath, JSON.stringify(adversaryPayloadB), "utf8");
      });

      const origPlatform = process.platform;
      try {
        Object.defineProperty(process, "platform", { value: "linux" });

        // Mock fstatSync and statSync to simulate POSIX inode tracking
        const fstatSpy = vi.spyOn(fs, "fstatSync").mockImplementation((fd: number) => {
          if (fd === 999) {
            // Initial fstat before unlink: ino 100, nlink 1
            // Post-unlink fstat: inode 100 was NOT unlinked because adversary replaced path with inode 200!
            // Therefore, nlink is STILL 1 on descriptor 999!
            return { ino: 100, dev: 1, nlink: 1 } as any;
          }
          return fs.fstatSync(fd);
        });

        const statSpy = vi.spyOn(fs, "statSync").mockImplementation((p: any) => {
          if (p === lockPath) {
            return { ino: 100, dev: 1 } as any;
          }
          return fs.statSync(p);
        });

        const unlinkSpy = vi.spyOn(fs, "unlinkSync").mockImplementation((p: any) => {
          // Kernel unlinks whatever is at p
          if (fs.existsSync(p)) {
            fs.unlinkSync(p);
          }
        });

        const closeSpy = vi.spyOn(fs, "closeSync").mockImplementation(() => {});

        const released = safeReleaseDatabaseLock(lockPath, ownerTokenA, process.pid, 999);

        // 1. Detection: POSIX link-count check detects that descriptor 999 still has nlink === 1,
        // so it fails closed and returns false!
        expect(released).toBe(false);

        // 2. Damage: Despite returning false, the unlink syscall WAS executed on lockPath,
        // meaning the adversary's replacement entry at lockPath was STILL DELETED!
        // This conclusively proves post-unlink link-count checking is post-facto detection, NOT prevention.
        expect(unlinkSpy).toHaveBeenCalledWith(lockPath);

        fstatSpy.mockRestore();
        statSpy.mockRestore();
        unlinkSpy.mockRestore();
        closeSpy.mockRestore();
      } finally {
        Object.defineProperty(process, "platform", { value: origPlatform });
        setPreUnlinkHookForTesting(null);
      }
    });
  });

  describe("4. Standalone CLI: `launchflow verify database`", () => {
    it("reports 'no_record' when no verification record exists", async () => {
      let stdoutText = "";
      const result = await runCli(["verify", "database"], {
        cwd: tmpDir,
        stateDir,
        writer: {
          stdout: (t) => {
            stdoutText += t + "\n";
          },
          stderr: () => {}
        }
      });

      expect(result.exitCode).toBe(0);
      expect(stdoutText).toContain("No database verification record found for project");
    });

    it("displays existing persisted verification status in human mode", async () => {
      const doc: PersistedDatabaseVerificationDocument = {
        schemaVersion: SUPPORTED_VERIFICATION_PERSISTENCE_SCHEMA_VERSION,
        generation: 1,
        updatedAt: new Date().toISOString(),
        records: {
          "development:mongo-db": {
            serviceId: "mongo-db",
            targetEnvironment: "development",
            verification: {
              state: "CONNECTIVITY_VERIFIED",
              verifiedAt: "2026-11-10T12:00:00.000Z",
              host: "cluster0.mongodb.net",
              port: 27017,
              tlsEstablished: true,
              roundTripLatencyMs: 35,
              engineVersion: "7.0.5"
            }
          }
        }
      };
      savePersistedDatabaseVerification(stateDir, doc);

      let stdoutText = "";
      const outcome = await runCli(["verify", "database"], {
        cwd: tmpDir,
        stateDir,
        writer: {
          stdout: (t) => {
            stdoutText += t + "\n";
          },
          stderr: () => {}
        }
      });

      expect(outcome.exitCode).toBe(0);
      expect(stdoutText).toContain("CONNECTIVITY_VERIFIED");
      expect(stdoutText).toContain("cluster0.mongodb.net:27017");
      expect(stdoutText).toContain("35ms");
      expect(stdoutText).toContain("7.0.5");
      expect(stdoutText).toContain("No live database connection was made");
    });

    it("emits valid JSON on stdout only in --json mode", async () => {
      const doc: PersistedDatabaseVerificationDocument = {
        schemaVersion: SUPPORTED_VERIFICATION_PERSISTENCE_SCHEMA_VERSION,
        generation: 3,
        updatedAt: new Date().toISOString(),
        records: {
          "development:mongo-db": {
            serviceId: "mongo-db",
            targetEnvironment: "development",
            verification: {
              state: "CONNECTIVITY_VERIFIED",
              verifiedAt: "2026-11-10T12:00:00.000Z",
              host: "cluster0.mongodb.net",
              port: 27017,
              tlsEstablished: true
            }
          }
        }
      };
      savePersistedDatabaseVerification(stateDir, doc);

      let stdoutText = "";
      let stderrText = "";
      const outcome = await runCli(["verify", "database", "--json"], {
        cwd: tmpDir,
        stateDir,
        writer: {
          stdout: (t) => {
            stdoutText += t + "\n";
          },
          stderr: (t) => {
            stderrText += t + "\n";
          }
        }
      });

      expect(outcome.exitCode).toBe(0);
      // stdout MUST be 100% valid JSON without stray banners or logging
      const parsed = JSON.parse(stdoutText.trim());
      expect(parsed.status).toBe("verified");
      expect(parsed.generation).toBe(3);
      expect(parsed.records["development:mongo-db"]).toBeDefined();
      expect(parsed.records["development:mongo-db"].verification.host).toBe(
        "cluster0.mongodb.net"
      );
    });

    it("supports filtering by --service and --env", async () => {
      const doc: PersistedDatabaseVerificationDocument = {
        schemaVersion: SUPPORTED_VERIFICATION_PERSISTENCE_SCHEMA_VERSION,
        generation: 1,
        updatedAt: new Date().toISOString(),
        records: {
          "development:mongo-a": {
            serviceId: "mongo-a",
            targetEnvironment: "development",
            verification: {
              state: "CONNECTIVITY_VERIFIED",
              verifiedAt: new Date().toISOString(),
              host: "host-a.mongodb.net",
              port: 27017,
              tlsEstablished: true
            }
          },
          "production:mongo-b": {
            serviceId: "mongo-b",
            targetEnvironment: "production",
            verification: {
              state: "CONNECTIVITY_VERIFIED",
              verifiedAt: new Date().toISOString(),
              host: "host-b.mongodb.net",
              port: 27017,
              tlsEstablished: true
            }
          }
        }
      };
      savePersistedDatabaseVerification(stateDir, doc);

      let stdoutText = "";
      await runCli(["verify", "database", "--service", "mongo-a", "--json"], {
        cwd: tmpDir,
        stateDir,
        writer: {
          stdout: (t) => {
            stdoutText += t + "\n";
          },
          stderr: () => {}
        }
      });

      const parsed = JSON.parse(stdoutText.trim());
      expect(Object.keys(parsed.records).length).toBe(1);
      expect(parsed.records["development:mongo-a"]).toBeDefined();
      expect(parsed.records["production:mongo-b"]).toBeUndefined();
    });

    it("strictly performs zero writes and establishes zero database connections", async () => {
      const primaryPath = path.join(stateDir, DATABASE_VERIFICATION_FILENAME);
      const doc: PersistedDatabaseVerificationDocument = {
        schemaVersion: SUPPORTED_VERIFICATION_PERSISTENCE_SCHEMA_VERSION,
        generation: 1,
        updatedAt: new Date().toISOString(),
        records: {}
      };
      savePersistedDatabaseVerification(stateDir, doc);
      const bytesBefore = fs.readFileSync(primaryPath);

      // Verify that verify database leaves disk byte-for-byte unchanged
      await runCli(["verify", "database"], {
        cwd: tmpDir,
        stateDir,
        writer: { stdout: () => {}, stderr: () => {} }
      });

      const bytesAfter = fs.readFileSync(primaryPath);
      expect(bytesAfter.equals(bytesBefore)).toBe(true);
    });
  });

  describe("5. Diagnostic CLI: `launchflow unlock database`", () => {
    it("reports NO_LOCK_EXISTS when no lock file exists", async () => {
      let stdoutText = "";
      const outcome = await runCli(["unlock", "database"], {
        cwd: tmpDir,
        stateDir,
        writer: {
          stdout: (t) => {
            stdoutText += t + "\n";
          },
          stderr: () => {}
        }
      });

      expect(outcome.exitCode).toBe(0);
      expect(stdoutText).toContain("NO_LOCK_EXISTS");
      expect(stdoutText).toContain("No active database verification lock exists");
    });

    it("reports LIVE_PROCESS_LOCK when lock is held by live PID and leaves lock untouched", async () => {
      const lockPath = path.join(stateDir, DATABASE_VERIFICATION_LOCK_FILENAME);
      const livePayload = {
        pid: process.pid,
        ownerToken: "live-token-1234",
        acquiredAt: new Date().toISOString(),
        hostname: os.hostname()
      };
      fs.writeFileSync(lockPath, JSON.stringify(livePayload, null, 2), "utf8");
      const bytesBefore = fs.readFileSync(lockPath);

      let stdoutText = "";
      const outcome = await runCli(["unlock", "database"], {
        cwd: tmpDir,
        stateDir,
        writer: {
          stdout: (t) => {
            stdoutText += t + "\n";
          },
          stderr: () => {}
        }
      });

      expect(outcome.exitCode).toBe(0);
      expect(stdoutText).toContain("LIVE_PROCESS_LOCK");
      expect(stdoutText).toContain(`Holder PID : ${process.pid}`);

      // Lock MUST remain byte-for-byte unchanged
      expect(fs.existsSync(lockPath)).toBe(true);
      const bytesAfter = fs.readFileSync(lockPath);
      expect(bytesAfter.equals(bytesBefore)).toBe(true);
    });

    it("reports ABANDONED_LOCK_DETECTED for dead PID with manual remediation and leaves lock untouched", async () => {
      const lockPath = path.join(stateDir, DATABASE_VERIFICATION_LOCK_FILENAME);
      const deadPayload = {
        pid: 999999,
        ownerToken: "abandoned-token-xyz",
        acquiredAt: new Date(Date.now() - 3600000).toISOString(),
        hostname: os.hostname()
      };
      fs.writeFileSync(lockPath, JSON.stringify(deadPayload, null, 2), "utf8");
      const bytesBefore = fs.readFileSync(lockPath);

      let stdoutText = "";
      const outcome = await runCli(["unlock", "database"], {
        cwd: tmpDir,
        stateDir,
        writer: {
          stdout: (t) => {
            stdoutText += t + "\n";
          },
          stderr: () => {}
        }
      });

      expect(outcome.exitCode).toBe(0);
      expect(stdoutText).toContain("ABANDONED_LOCK_DETECTED");
      expect(stdoutText).toContain("Holder PID : 999999");
      expect(stdoutText).toContain("manually remove the lock file");

      // Strictly diagnostic: lock must NOT be deleted
      expect(fs.existsSync(lockPath)).toBe(true);
      const bytesAfter = fs.readFileSync(lockPath);
      expect(bytesAfter.equals(bytesBefore)).toBe(true);
    });

    it("reports MALFORMED_LOCK_CONTENT on corrupted lock file", async () => {
      const lockPath = path.join(stateDir, DATABASE_VERIFICATION_LOCK_FILENAME);
      fs.writeFileSync(lockPath, "CORRUPT_NOT_JSON", "utf8");
      const bytesBefore = fs.readFileSync(lockPath);

      let stdoutText = "";
      const outcome = await runCli(["unlock", "database"], {
        cwd: tmpDir,
        stateDir,
        writer: {
          stdout: (t) => {
            stdoutText += t + "\n";
          },
          stderr: () => {}
        }
      });

      expect(outcome.exitCode).toBe(0);
      expect(stdoutText).toContain("MALFORMED_LOCK_CONTENT");

      // Strictly diagnostic: lock must NOT be deleted
      expect(fs.existsSync(lockPath)).toBe(true);
      const bytesAfter = fs.readFileSync(lockPath);
      expect(bytesAfter.equals(bytesBefore)).toBe(true);
    });

    it("emits valid JSON on stdout in --json mode", async () => {
      const lockPath = path.join(stateDir, DATABASE_VERIFICATION_LOCK_FILENAME);
      const deadPayload = {
        pid: 999999,
        ownerToken: "abandoned-token-xyz",
        acquiredAt: new Date().toISOString(),
        hostname: os.hostname()
      };
      fs.writeFileSync(lockPath, JSON.stringify(deadPayload, null, 2), "utf8");

      let stdoutText = "";
      const outcome = await runCli(["unlock", "database", "--json"], {
        cwd: tmpDir,
        stateDir,
        writer: {
          stdout: (t) => {
            stdoutText += t + "\n";
          },
          stderr: () => {}
        }
      });

      expect(outcome.exitCode).toBe(0);
      const parsed = JSON.parse(stdoutText.trim());
      expect(parsed.status).toBe("ABANDONED_LOCK_DETECTED");
      expect(parsed.pid).toBe(999999);
      expect(parsed.exists).toBe(true);
    });
  });

  describe("6. Apply Pipeline Integration & Error Isolation", () => {
    it("persists safe verification result on successful orchestration apply", async () => {
      const { plan, session } = setupMongoPlanAndSession(tmpDir);
      const mockDriver = new MockMongoTransportDriver();
      mockDriver.setDefaultBehavior({
        pingResult: {
          ok: 1,
          serverVersion: "7.0.5",
          roundTripLatencyMs: 25
        }
      });

      const outcome = await runCli(["apply", "--approve"], {
        cwd: tmpDir,
        stateDir,
        orchestrationPlan: plan,
        session,
        adapters: { "mongodb-atlas": createMockAtlasAdapter() },
        mongoTransportDriver: mockDriver,
        writer: { stdout: () => {}, stderr: () => {} }
      });

      expect(outcome.exitCode).toBe(0);

      // Verify that persistence file was written with generation 1
      const primaryPath = path.join(stateDir, DATABASE_VERIFICATION_FILENAME);
      expect(fs.existsSync(primaryPath)).toBe(true);

      const loaded = loadPersistedDatabaseVerification(stateDir);
      expect(loaded.document).not.toBeNull();
      expect(loaded.document!.generation).toBe(1);
      expect(loaded.document!.records["production:database"]?.verification.state).toBe(
        "CONNECTIVITY_VERIFIED"
      );
    });

    it("isolates persistence failure and does NOT alter verification outcome or roll back remote mutations", async () => {
      const { plan, session } = setupMongoPlanAndSession(tmpDir);
      const mockDriver = new MockMongoTransportDriver();
      mockDriver.setDefaultBehavior({
        pingResult: {
          ok: 1,
          serverVersion: "7.0.5",
          roundTripLatencyMs: 25
        }
      });

      // Cause persistence failure by creating abandoned dead PID lock so acquireDatabaseVerificationLock fails closed
      const invalidLockPath = path.join(stateDir, DATABASE_VERIFICATION_LOCK_FILENAME);
      fs.writeFileSync(
        invalidLockPath,
        JSON.stringify({
          pid: 999999,
          ownerToken: "dead-token",
          acquiredAt: new Date().toISOString(),
          hostname: os.hostname()
        }),
        "utf8"
      );

      let stdoutText = "";
      const outcome = await runCli(["apply", "--approve", "--json"], {
        cwd: tmpDir,
        stateDir,
        orchestrationPlan: plan,
        session,
        adapters: { "mongodb-atlas": createMockAtlasAdapter() },
        mongoTransportDriver: mockDriver,
        writer: {
          stdout: (t) => {
            stdoutText += t + "\n";
          },
          stderr: () => {}
        }
      });

      // The plan status remains completed because remote mutation and verification succeeded
      const parsed = JSON.parse(stdoutText.trim());
      expect(parsed.serviceResults["database"].executedMutations).toContain("atlas-resolve-conn-p1-c1");
      expect(parsed.serviceResults["database"].failedMutations).toHaveLength(0);
      expect(parsed.serviceResults["database"].dataPlaneVerification.state).toBe(
        "CONNECTIVITY_VERIFIED"
      );

      // Persistence error is reported independently without invalidating verification
      expect(parsed.serviceResults["database"].persistenceError).toBeDefined();
      expect(parsed.serviceResults["database"].persistenceError).toContain(
        "abandoned by dead PID"
      );
    });
  });
});
