/**
 * LaunchFlow Phase 2 — Milestone 2.5A: Shared Database Foundation & Engine Models
 *
 * Test Suites:
 * 1. Database Engine Models & Metadata Factory (PostgreSQL, MongoDB, Redis)
 * 2. Engine vs. Provider Identity Separation
 * 3. Core Database Component Compatibility
 * 4. Safe Database Connection URI Sanitization (All schemes, encoded chars, sensitive query params)
 * 5. Malformed & Hostile URI Input Resilience
 * 6. Database Verification Result Contracts & Offline Probe Harness
 * 7. Decoupled Provider Linkage vs. Database Connectivity
 * 8. EphemeralSecretBroker Foundation (Exact binding, single-use, cross-boundary guards, auto-wiping)
 * 9. ExecutionSession Ephemeral Secret Handoff Integration & Adapter Contract Compatibility
 */

import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import {
  type AuthorizedMutationCapability,
  type DatabaseConnectivityResult,
  type DatabaseConnectivityState,
  type DatabaseEngineMetadata,
  type DatabaseOperationalState,
  type DatabaseProviderCapabilities,
  type DatabaseVerificationProbe,
  type DetectedDatabaseComponent,
  type MutationExecutionResult,
  type PlannedFileMutation,
  type PlannedRemoteMutation,
  type SetupContext,
  type SetupProviderAdapter
} from "@launchflow/core";
import {
  createDatabaseEngineMetadata,
  sanitizeDatabaseUri,
  EphemeralSecretBroker,
  MockDatabaseProbeRunner,
  ExecutionSession,
  generatePlanApprovalToken,
  clearKeyCacheForTesting
} from "@launchflow/setup-engine";

function createMockAdapter(
  id: string,
  displayName: string,
  overrides: {
    executeResult?: MutationExecutionResult;
    executeImpl?: (mutation: PlannedRemoteMutation, secret: string | null) => Promise<MutationExecutionResult>;
  } = {}
): SetupProviderAdapter {
  return {
    id,
    displayName,
    category: "database",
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
      accountIdentity: `user-${id}`,
      missingPrerequisites: []
    }),
    listExistingProjects: async () => [],
    planLocalFiles: async () => [],
    planRemoteMutations: async () => [],
    getSecretRequirements: () => [],
    executeApprovedMutation: async (mutation, capability, ephemeralSecret) => {
      if (overrides.executeImpl) {
        return overrides.executeImpl(mutation, ephemeralSecret);
      }
      return (
        overrides.executeResult ?? {
          success: true,
          resourceId: `res-${id}-${mutation.id}`,
          reconciliationNeeded: false
        }
      );
    },
    verifyLinkage: async () => ({
      verified: true,
      diagnostics: ["Linkage active and verified with provider API."]
    }),
    reconcileUncertainState: async () => ({
      success: true,
      resourceId: `res-reconciled-${id}`,
      reconciliationNeeded: false
    }),
    unlinkRemote: async () => ({
      unlinked: true,
      compensationGuide: "Removed local linkage metadata."
    })
  };
}

describe("Milestone 2.5A: Shared Database Foundation & Engine Models", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-db-foundation-"));
    clearKeyCacheForTesting();
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  // ==========================================================================
  // Suite 1: Database Engine Models & Metadata Factory
  // ==========================================================================
  describe("Suite 1: Database Engine Models & Metadata Factory", () => {
    it("creates canonical PostgreSQL engine metadata with correct defaults", () => {
      const meta = createDatabaseEngineMetadata({
        engineType: "postgresql",
        versionEvidence: "16.2",
        detectedDrivers: ["pg", "pg-promise"],
        detectedOrms: ["prisma"],
        detectedMigrationTools: ["prisma-migrate"],
        operationalState: "configured"
      });

      expect(meta.engineType).toBe("postgresql");
      expect(meta.category).toBe("relational");
      expect(meta.defaultPort).toBe(5432);
      expect(meta.wireProtocol).toBe("postgresql");
      expect(meta.supportedSchemes).toContain("postgresql");
      expect(meta.supportedSchemes).toContain("postgres");
      expect(meta.connectionRequirements.tlsRequired).toBe(true);
      expect(meta.connectionRequirements.supportsPooling).toBe(true);
      expect(meta.connectionRequirements.requiresDirectConnectionForMigrations).toBe(true);
      expect(meta.connectionRequirements.defaultEnvVarNames).toContain("DATABASE_URL");
      expect(meta.connectionRequirements.defaultEnvVarNames).toContain("DIRECT_URL");
      expect(meta.operationalState).toBe("configured");
      expect(meta.detectedDrivers).toEqual(["pg", "pg-promise"]);
      expect(meta.detectedOrms).toEqual(["prisma"]);
    });

    it("creates canonical MongoDB engine metadata with correct defaults", () => {
      const meta = createDatabaseEngineMetadata({
        engineType: "mongodb",
        detectedDrivers: ["mongodb"],
        detectedOrms: ["mongoose"],
        operationalState: "detected"
      });

      expect(meta.engineType).toBe("mongodb");
      expect(meta.category).toBe("document");
      expect(meta.defaultPort).toBe(27017);
      expect(meta.supportedSchemes).toContain("mongodb");
      expect(meta.supportedSchemes).toContain("mongodb+srv");
      expect(meta.connectionRequirements.tlsRequired).toBe(true);
      expect(meta.connectionRequirements.supportsPooling).toBe(true);
      expect(meta.connectionRequirements.requiresDirectConnectionForMigrations).toBe(false);
      expect(meta.connectionRequirements.defaultEnvVarNames).toContain("MONGODB_URI");
      expect(meta.operationalState).toBe("detected");
    });

    it("creates canonical Redis engine metadata with correct defaults", () => {
      const meta = createDatabaseEngineMetadata({
        engineType: "redis",
        detectedDrivers: ["ioredis"],
        operationalState: "linked"
      });

      expect(meta.engineType).toBe("redis");
      expect(meta.category).toBe("key-value");
      expect(meta.defaultPort).toBe(6379);
      expect(meta.supportedSchemes).toContain("redis");
      expect(meta.supportedSchemes).toContain("rediss");
      expect(meta.connectionRequirements.supportsPooling).toBe(false);
      expect(meta.connectionRequirements.defaultEnvVarNames).toContain("REDIS_URL");
      expect(meta.operationalState).toBe("linked");
    });

    it("distinguishes all operational states without conflation", () => {
      const states: DatabaseOperationalState[] = [
        "detected",
        "configured",
        "linked",
        "reachable",
        "verified",
        "unknown"
      ];
      for (const s of states) {
        const meta = createDatabaseEngineMetadata({
          engineType: "postgresql",
          operationalState: s
        });
        expect(meta.operationalState).toBe(s);
      }
    });
  });

  // ==========================================================================
  // Suite 2: Engine vs. Provider Identity Separation
  // ==========================================================================
  describe("Suite 2: Engine vs. Provider Identity Separation", () => {
    it("strictly separates database engine identity from cloud provider identity", () => {
      // PostgreSQL engine with Neon provider
      const neonCapabilities: DatabaseProviderCapabilities = {
        supportsReadOnlyDiscovery: true,
        supportsLocalConfigGen: true,
        supportsLocalLinkageFile: true,
        supportsRemoteResourceCreation: true,
        supportsRemoteSecretProvisioning: true,
        supportsRemoteUnlink: true,
        supportedEngines: ["postgresql"],
        supportsConnectionPooling: true,
        supportsBranching: true,
        supportsPointInTimeRecovery: true,
        supportsIpAllowlisting: false,
        supportedRegions: ["aws-us-east-2", "aws-eu-central-1"],
        requiresExplicitPlanSelection: true,
        defaultPlanTier: "free"
      };

      expect(neonCapabilities.supportedEngines).toEqual(["postgresql"]);
      expect(neonCapabilities.supportsBranching).toBe(true);

      // Redis engine with Render Key-Value provider
      const renderRedisCapabilities: DatabaseProviderCapabilities = {
        supportsReadOnlyDiscovery: true,
        supportsLocalConfigGen: true,
        supportsLocalLinkageFile: true,
        supportsRemoteResourceCreation: true,
        supportsRemoteSecretProvisioning: true,
        supportsRemoteUnlink: true,
        supportedEngines: ["redis"],
        supportsConnectionPooling: false,
        supportsBranching: false,
        supportsPointInTimeRecovery: false,
        supportsIpAllowlisting: true,
        supportedRegions: ["oregon", "frankfurt"],
        requiresExplicitPlanSelection: true,
        defaultPlanTier: "starter"
      };

      expect(renderRedisCapabilities.supportedEngines).toEqual(["redis"]);
      expect(renderRedisCapabilities.supportsBranching).toBe(false);
      expect(renderRedisCapabilities.supportsIpAllowlisting).toBe(true);
    });
  });

  // ==========================================================================
  // Suite 3: Core Database Component Compatibility
  // ==========================================================================
  describe("Suite 3: Core Database Component Compatibility", () => {
    it("is fully compatible with existing DetectedDatabaseComponent", () => {
      const existingComponent: DetectedDatabaseComponent = {
        id: "postgres-primary",
        databaseType: "postgresql",
        ormOrClients: ["prisma"],
        relativePath: "apps/api",
        schemaFiles: ["prisma/schema.prisma"],
        configFiles: [],
        envKeyReferences: ["DATABASE_URL", "DIRECT_URL"],
        configStatus: "configured",
        connectivity: "unverified",
        evidence: {
          confidence: "high",
          rationale: "Detected postgresql managed by Prisma",
          matchedFiles: ["prisma/schema.prisma"]
        }
      };

      const meta = createDatabaseEngineMetadata({
        engineType: existingComponent.databaseType,
        detectedOrms: existingComponent.ormOrClients,
        operationalState: "configured",
        evidence: existingComponent.evidence
      });

      expect(meta.engineType).toBe(existingComponent.databaseType);
      expect(meta.operationalState).toBe("configured");
      expect(meta.evidence.confidence).toBe("high");
      expect(existingComponent.connectivity).toBe("unverified");
    });
  });

  // ==========================================================================
  // Suite 4: Safe Database Connection URI Sanitization
  // ==========================================================================
  describe("Suite 4: Safe Database Connection URI Sanitization", () => {
    it("sanitizes standard PostgreSQL URI and redacts credentials", () => {
      const raw = "postgresql://myuser:secretpassword@db.example.com:5432/production_db?sslmode=require";
      const result = sanitizeDatabaseUri(raw);

      expect(result.isValid).toBe(true);
      expect(result.hasCredentials).toBe(true);
      expect(result.scheme).toBe("postgresql");
      expect(result.host).toBe("db.example.com");
      expect(result.port).toBe(5432);
      expect(result.databaseName).toBe("production_db");
      expect(result.sanitizedUri).not.toContain("secretpassword");
      expect(result.sanitizedUri).toContain("***:***@db.example.com:5432/production_db");
      expect(result.sanitizedUri).toContain("sslmode=require");
    });

    it("sanitizes PostgreSQL URI with URL-encoded password and special characters", () => {
      const raw = "postgres://admin%40corp:P%40%24%24w0rd%21%23@ep-pooler.neon.tech:5432/neondb";
      const result = sanitizeDatabaseUri(raw);

      expect(result.isValid).toBe(true);
      expect(result.hasCredentials).toBe(true);
      expect(result.sanitizedUri).not.toContain("P%40%24%24w0rd");
      expect(result.sanitizedUri).toContain("***:***@ep-pooler.neon.tech:5432/neondb");
    });

    it("sanitizes MongoDB SRV URI with authSource parameter", () => {
      const raw = "mongodb+srv://atlas_user:M0ng0P%40ss@cluster0.abcde.mongodb.net/app_db?retryWrites=true&authSource=admin&w=majority";
      const result = sanitizeDatabaseUri(raw);

      expect(result.isValid).toBe(true);
      expect(result.sanitizedUri).not.toContain("M0ng0P%40ss");
      expect(result.sanitizedUri).toContain("authSource=***");
      expect(result.sanitizedUri).toContain("retryWrites=true");
      expect(result.databaseName).toBe("app_db");
    });

    it("sanitizes Redis standard and TLS URIs", () => {
      const redisPlain = "redis://default:myredispass@redis-node.render.com:6379/0";
      const resPlain = sanitizeDatabaseUri(redisPlain);
      expect(resPlain.isValid).toBe(true);
      expect(resPlain.sanitizedUri).not.toContain("myredispass");
      expect(resPlain.sanitizedUri).toContain("***:***@redis-node.render.com:6379/0");

      const redisTls = "rediss://:verysecretpass@upstash-redis.net:6380";
      const resTls = sanitizeDatabaseUri(redisTls);
      expect(resTls.isValid).toBe(true);
      expect(resTls.sanitizedUri).not.toContain("verysecretpass");
      expect(resTls.sanitizedUri).toContain("***:***@upstash-redis.net:6380");
    });

    it("sanitizes arbitrary sensitive query parameters without exposing values", () => {
      const uri = "postgresql://user:pass@host:5432/db?token=supersecret123&apiKey=mykey456&sslmode=require";
      const result = sanitizeDatabaseUri(uri);

      expect(result.isValid).toBe(true);
      expect(result.sanitizedUri).not.toContain("supersecret123");
      expect(result.sanitizedUri).not.toContain("mykey456");
      expect(result.sanitizedUri).toContain("token=***");
      expect(result.sanitizedUri).toContain("apiKey=***");
      expect(result.sanitizedUri).toContain("sslmode=require");
    });

    it("preserves non-credential URIs cleanly", () => {
      const uri = "postgresql://localhost:5432/testdb";
      const result = sanitizeDatabaseUri(uri);

      expect(result.isValid).toBe(true);
      expect(result.hasCredentials).toBe(false);
      expect(result.host).toBe("localhost");
      expect(result.port).toBe(5432);
      expect(result.databaseName).toBe("testdb");
    });

    it("handles duplicate and mixed-case sensitive query parameters", () => {
      const uri = "postgresql://user:pass@host:5432/db?Token=secret1&token=secret2&PASSWORD=secret3&AuthSource=admin";
      const result = sanitizeDatabaseUri(uri);

      expect(result.isValid).toBe(true);
      expect(result.sanitizedUri).not.toContain("secret1");
      expect(result.sanitizedUri).not.toContain("secret2");
      expect(result.sanitizedUri).not.toContain("secret3");
      expect(result.sanitizedUri).toContain("token=***");
      expect(result.sanitizedUri.toLowerCase()).toContain("authsource=***");
    });

    it("handles URI with only password (Redis style) or only username", () => {
      const redisOnlyPass = "redis://:solopassword@myredishost:6379";
      const res1 = sanitizeDatabaseUri(redisOnlyPass);
      expect(res1.isValid).toBe(true);
      expect(res1.sanitizedUri).not.toContain("solopassword");
      expect(res1.sanitizedUri).toContain("***:***@myredishost:6379");

      const pgOnlyUser = "postgresql://solouser@myhost:5432/db";
      const res2 = sanitizeDatabaseUri(pgOnlyUser);
      expect(res2.isValid).toBe(true);
      expect(res2.sanitizedUri).toContain("***:***@myhost:5432/db");
    });
  });

  // ==========================================================================
  // Suite 5: Malformed & Hostile URI Input Resilience
  // ==========================================================================
  describe("Suite 5: Malformed & Hostile URI Input Resilience", () => {
    it("handles empty or whitespace strings without throwing", () => {
      const result = sanitizeDatabaseUri("");
      expect(result.isValid).toBe(false);
      expect(result.error).toContain("cannot be empty");

      const whitespace = sanitizeDatabaseUri("   \t  \n ");
      expect(whitespace.isValid).toBe(false);
    });

    it("handles malformed percent encoding without throwing unhandled exceptions", () => {
      const malformedPercent = "postgresql://user:pass@host:5432/db_%E0%A4%A?token=secret123";
      const result = sanitizeDatabaseUri(malformedPercent);

      expect(result.isValid).toBe(true);
      expect(result.sanitizedUri).not.toContain("pass");
      expect(result.sanitizedUri).not.toContain("secret123");
    });

    it("handles fallback parsing with semicolon parameter delimiters safely", () => {
      const fallbackWithSemi = "mongodb://user:supersecret@host1:27017,host2:27017/dbname?replicaSet=rs0;token=mytoken";
      const result = sanitizeDatabaseUri(fallbackWithSemi);

      expect(result.sanitizedUri).not.toContain("supersecret");
      expect(result.sanitizedUri).not.toContain("mytoken");
    });

    it("rejects hostile oversized inputs over 4096 bytes safely", () => {
      const hostile = "postgres://user:pass@" + "a".repeat(5000) + "/db";
      const result = sanitizeDatabaseUri(hostile);

      expect(result.isValid).toBe(false);
      expect(result.error).toContain("maximum allowable length");
      expect(result.sanitizedUri).toBe("[URI_EXCEEDS_MAX_LENGTH]");
      expect(result.sanitizedUri).not.toContain("pass");
    });

    it("handles malformed URI strings without echoing unparsed password in error", () => {
      const malformed = "postgres://user:topsecretpassword@invalid[host]:port/db";
      const result = sanitizeDatabaseUri(malformed);

      expect(result.isValid).toBe(false);
      expect(result.sanitizedUri).not.toContain("topsecretpassword");
      if (result.error) {
        expect(result.error).not.toContain("topsecretpassword");
      }
    });

    it("handles URI without protocol scheme safely", () => {
      const raw = "just-a-plain-string-without-scheme";
      const result = sanitizeDatabaseUri(raw);

      expect(result.isValid).toBe(false);
      expect(result.error).toContain("missing valid protocol scheme");
    });
  });

  // ==========================================================================
  // Suite 6: Database Verification Result Contracts & Offline Probe Harness
  // ==========================================================================
  describe("Suite 6: Database Verification Result Contracts & Offline Probe Harness", () => {
    it("executes deterministic offline probe and verifies CONNECTIVITY_VERIFIED", async () => {
      const runner = new MockDatabaseProbeRunner();
      runner.setBehaviorForHost("ep-cool-db.us-east-2.aws.neon.tech", {
        state: "CONNECTIVITY_VERIFIED",
        roundTripLatencyMs: 25,
        engineVersion: "16.2"
      });

      const probe: DatabaseVerificationProbe = {
        engine: "postgresql",
        host: "ep-cool-db.us-east-2.aws.neon.tech",
        port: 5432,
        databaseName: "neondb",
        tlsRequired: true,
        timeoutMs: 3000,
        probeType: "read-only-query"
      };

      const result = await runner.executeProbe(probe);

      expect(result.state).toBe("CONNECTIVITY_VERIFIED");
      expect(result.host).toBe(probe.host);
      expect(result.port).toBe(probe.port);
      expect(result.tlsEstablished).toBe(true);
      expect(result.roundTripLatencyMs).toBe(25);
      expect(result.engineVersion).toBe("16.2");
      expect(result.safeErrorMessage).toBeUndefined();
    });

    it("defaults to UNCHECKED and never accidentally reports verified without configuration", async () => {
      const runner = new MockDatabaseProbeRunner();
      const probe: DatabaseVerificationProbe = {
        engine: "postgresql",
        host: "unconfigured-host.net",
        port: 5432,
        databaseName: "neondb",
        tlsRequired: true,
        timeoutMs: 1000,
        probeType: "tcp-reachability"
      };

      const result = await runner.executeProbe(probe);
      expect(result.state).toBe("UNCHECKED");
      expect(result.safeErrorMessage).toContain("No mock probe behavior configured");
      expect(result.engineVersion).toBeUndefined();
    });

    it("models all distinct error connectivity states without conflation", async () => {
      const runner = new MockDatabaseProbeRunner();
      const states: DatabaseConnectivityState[] = [
        "HOST_UNREACHABLE",
        "TLS_HANDSHAKE_FAILED",
        "AUTH_FAILED",
        "DATABASE_NOT_FOUND",
        "READ_ONLY_PROBE_FAILED"
      ];

      for (const st of states) {
        runner.setBehaviorForHost(`host-${st}`, {
          state: st,
          errorCode: `ERR_${st}`,
          safeErrorMessage: `Sanitized error description for ${st}`
        });

        const probe: DatabaseVerificationProbe = {
          engine: "postgresql",
          host: `host-${st}`,
          port: 5432,
          databaseName: "db",
          tlsRequired: true,
          timeoutMs: 1000,
          probeType: "tcp-reachability"
        };

        const result = await runner.executeProbe(probe);
        expect(result.state).toBe(st);
        expect(result.errorCode).toBe(`ERR_${st}`);
        expect(result.engineVersion).toBeUndefined();
      }
    });

    it("ensures error messages in probe results never leak raw passwords", async () => {
      const runner = new MockDatabaseProbeRunner();
      runner.setBehaviorForHost("leaky-host", {
        state: "AUTH_FAILED",
        safeErrorMessage: "Authentication failed for user 'admin' using password"
      });

      const probe: DatabaseVerificationProbe = {
        engine: "postgresql",
        host: "leaky-host",
        port: 5432,
        databaseName: "db",
        tlsRequired: true,
        timeoutMs: 1000,
        probeType: "auth-handshake"
      };

      const result = await runner.executeProbe(probe);
      expect(result.safeErrorMessage).not.toContain("secret");
      expect(result.safeErrorMessage).not.toContain("password=");
    });
  });

  // ==========================================================================
  // Suite 7: Decoupled Provider Linkage vs. Database Connectivity
  // ==========================================================================
  describe("Suite 7: Decoupled Provider Linkage vs. Database Connectivity", () => {
    it("distinguishes successful provider linkage from unsuccessful database connectivity", async () => {
      // 1. Adapter confirms provider linkage is active (Cloud resource exists in account)
      const adapter = createMockAdapter("neon", "Neon");
      const linkage = await adapter.verifyLinkage({
        canonicalProjectRoot: tmpDir,
        dryRun: false,
        timeoutMs: 2000
      });

      expect(linkage.verified).toBe(true);

      // 2. But database probe discovers the network host is unreachable (e.g. firewall blocking)
      const probeRunner = new MockDatabaseProbeRunner();
      probeRunner.setBehaviorForHost("neon-db.internal", {
        state: "HOST_UNREACHABLE",
        safeErrorMessage: "ETIMEDOUT: Host unreachable on port 5432."
      });

      const connectivity = await probeRunner.executeProbe({
        engine: "postgresql",
        host: "neon-db.internal",
        port: 5432,
        databaseName: "neondb",
        tlsRequired: true,
        timeoutMs: 2000,
        probeType: "tcp-reachability"
      });

      expect(linkage.verified).toBe(true);
      expect(connectivity.state).toBe("HOST_UNREACHABLE");
      // Critical invariant: Linkage verified !== Connectivity verified!
      expect(connectivity.state === "CONNECTIVITY_VERIFIED").toBe(false);
    });
  });

  // ==========================================================================
  // Suite 8: EphemeralSecretBroker Foundation
  // ==========================================================================
  describe("Suite 8: EphemeralSecretBroker Foundation", () => {
    it("registers and resolves secret for exact matching mutation and capability", () => {
      const broker = new EphemeralSecretBroker(
        "session-1",
        "nonce-123",
        tmpDir,
        "production"
      );

      const claim = broker.registerSecret({
        mutationId: "mut-add-env",
        sourceServiceId: "neon-db",
        targetServiceId: "api-service",
        secretKey: "DATABASE_URL",
        providerId: "railway",
        targetResourceId: "railway:service:api:prod",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        operationKind: "add-env-var",
        secretValue: "postgresql://user:secret123@neon.tech:5432/db"
      });

      expect(claim.secretKey).toBe("DATABASE_URL");
      expect(claim.consumed).toBe(false);

      const mutation: PlannedRemoteMutation = {
        id: "mut-add-env",
        providerId: "railway",
        operationKind: "add-env-var",
        targetResourceId: "railway:service:api:prod",
        description: "Set DATABASE_URL",
        isDestructive: false
      };

      const capability: AuthorizedMutationCapability = {
        mutationId: "mut-add-env",
        operationKind: "add-env-var",
        providerId: "railway",
        targetResourceId: "railway:service:api:prod",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        sessionNonce: "nonce-123"
      };

      // Resolve secret
      const resolved = broker.resolveSecretForMutation(mutation, capability, "DATABASE_URL");
      expect(resolved).toBe("postgresql://user:secret123@neon.tech:5432/db");
      expect(claim.consumed).toBe(true);
    });

    it("enforces single-use consumption and blocks secret replay", () => {
      const broker = new EphemeralSecretBroker(
        "session-1",
        "nonce-123",
        tmpDir,
        "production"
      );

      broker.registerSecret({
        mutationId: "mut-single-use",
        sourceServiceId: "db",
        targetServiceId: "api",
        secretKey: "DATABASE_URL",
        providerId: "railway",
        targetResourceId: "railway:service:api:prod",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        operationKind: "add-env-var",
        secretValue: "postgresql://singleuse@host:5432/db"
      });

      const mutation: PlannedRemoteMutation = {
        id: "mut-single-use",
        providerId: "railway",
        operationKind: "add-env-var",
        targetResourceId: "railway:service:api:prod",
        description: "Set DATABASE_URL",
        isDestructive: false
      };

      const capability: AuthorizedMutationCapability = {
        mutationId: "mut-single-use",
        operationKind: "add-env-var",
        providerId: "railway",
        targetResourceId: "railway:service:api:prod",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        sessionNonce: "nonce-123"
      };

      // First resolution succeeds
      const first = broker.resolveSecretForMutation(mutation, capability, "DATABASE_URL");
      expect(first).toBe("postgresql://singleuse@host:5432/db");

      // Second resolution throws SECRET_CLAIM_ALREADY_CONSUMED
      expect(() => {
        broker.resolveSecretForMutation(mutation, capability, "DATABASE_URL");
      }).toThrow(/SECRET_CLAIM_ALREADY_CONSUMED/);
    });

    it("rejects cross-project secret registration and resolution", () => {
      const broker = new EphemeralSecretBroker(
        "session-1",
        "nonce-123",
        tmpDir,
        "production"
      );

      expect(() => {
        broker.registerSecret({
          mutationId: "mut-cross-proj",
          sourceServiceId: "db",
          targetServiceId: "api",
          secretKey: "DATABASE_URL",
          providerId: "railway",
          targetResourceId: "res-1",
          canonicalProjectRoot: "/other/hostile/project",
          targetEnvironment: "production",
          operationKind: "add-env-var",
          secretValue: "postgresql://secret@host/db"
        });
      }).toThrow(/CROSS_PROJECT_SECRET_CLAIM_REJECTED/);
    });

    it("rejects cross-environment secret registration and resolution", () => {
      const broker = new EphemeralSecretBroker(
        "session-1",
        "nonce-123",
        tmpDir,
        "preview"
      );

      expect(() => {
        broker.registerSecret({
          mutationId: "mut-cross-env",
          sourceServiceId: "db",
          targetServiceId: "api",
          secretKey: "DATABASE_URL",
          providerId: "railway",
          targetResourceId: "res-1",
          canonicalProjectRoot: tmpDir,
          targetEnvironment: "production", // Mismatch with preview!
          operationKind: "add-env-var",
          secretValue: "postgresql://secret@host/db"
        });
      }).toThrow(/CROSS_ENVIRONMENT_SECRET_CLAIM_REJECTED/);
    });

    it("rejects cross-session capabilities", () => {
      const broker = new EphemeralSecretBroker(
        "session-1",
        "nonce-original",
        tmpDir,
        "production"
      );

      broker.registerSecret({
        mutationId: "mut-nonce-test",
        sourceServiceId: "db",
        targetServiceId: "api",
        secretKey: "DATABASE_URL",
        providerId: "railway",
        targetResourceId: "res-nonce",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        operationKind: "add-env-var",
        secretValue: "secret"
      });

      const mutation: PlannedRemoteMutation = {
        id: "mut-nonce-test",
        providerId: "railway",
        operationKind: "add-env-var",
        targetResourceId: "res-nonce",
        description: "Set var",
        isDestructive: false
      };

      const invalidCap: AuthorizedMutationCapability = {
        mutationId: "mut-nonce-test",
        operationKind: "add-env-var",
        providerId: "railway",
        targetResourceId: "res-nonce",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        sessionNonce: "nonce-forged-mismatch" // Mismatch!
      };

      expect(() => {
        broker.resolveSecretForMutation(mutation, invalidCap, "DATABASE_URL");
      }).toThrow(/CROSS_SESSION_CAPABILITY_REJECTED/);
    });

    it("securely wipes memory and blocks post-wipe operations", () => {
      const broker = new EphemeralSecretBroker(
        "session-1",
        "nonce-123",
        tmpDir,
        "production"
      );

      broker.registerSecret({
        mutationId: "mut-wipe",
        sourceServiceId: "db",
        targetServiceId: "api",
        secretKey: "DATABASE_URL",
        providerId: "railway",
        targetResourceId: "res-wipe",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        operationKind: "add-env-var",
        secretValue: "supersecret"
      });

      expect(broker.isWiped).toBe(false);
      broker.wipe();
      expect(broker.isWiped).toBe(true);

      expect(() => {
        broker.registerSecret({
          mutationId: "mut-after-wipe",
          sourceServiceId: "db",
          targetServiceId: "api",
          secretKey: "DIRECT_URL",
          providerId: "railway",
          targetResourceId: "res-wipe",
          canonicalProjectRoot: tmpDir,
          targetEnvironment: "production",
          operationKind: "add-env-var",
          secretValue: "val"
        });
      }).toThrow(/SECRET_BROKER_WIPED/);
    });

    it("never serializes secret values in toJSON()", () => {
      const broker = new EphemeralSecretBroker(
        "session-1",
        "nonce-123",
        tmpDir,
        "production"
      );

      broker.registerSecret({
        mutationId: "mut-json",
        sourceServiceId: "db",
        targetServiceId: "api",
        secretKey: "DATABASE_URL",
        providerId: "railway",
        targetResourceId: "res-json",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        operationKind: "add-env-var",
        secretValue: "super_secret_payload_123"
      });

      const serialized = JSON.stringify(broker);
      expect(serialized).not.toContain("super_secret_payload_123");
      expect(serialized).toContain('"claimCount":1');
    });

    it("Audit 1.1: rejects cross-operation resolution (claim for add-env-var cannot authorize delete-env-var)", () => {
      const broker = new EphemeralSecretBroker("session-1", "nonce-123", tmpDir, "production");

      broker.registerSecret({
        mutationId: "mut-op-test",
        sourceServiceId: "db",
        targetServiceId: "api",
        secretKey: "DATABASE_URL",
        providerId: "railway",
        targetResourceId: "railway:service:api:prod:DATABASE_URL",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        operationKind: "add-env-var",
        secretValue: "secret-value"
      });

      const mutation: PlannedRemoteMutation = {
        id: "mut-op-test",
        providerId: "railway",
        operationKind: "delete-env-var" as any,
        targetResourceId: "railway:service:api:prod:DATABASE_URL",
        description: "Delete env var",
        isDestructive: true
      };

      const capability: AuthorizedMutationCapability = {
        mutationId: "mut-op-test",
        operationKind: "delete-env-var" as any,
        providerId: "railway",
        targetResourceId: "railway:service:api:prod:DATABASE_URL",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        sessionNonce: "nonce-123"
      };

      expect(() => {
        broker.resolveSecretForMutation(mutation, capability, "DATABASE_URL");
      }).toThrow(/OPERATION_KIND_MISMATCH/);
    });

    it("Audit 1.2: rejects resolution for a different mutation ID", () => {
      const broker = new EphemeralSecretBroker("session-1", "nonce-123", tmpDir, "production");

      broker.registerSecret({
        mutationId: "mut-original",
        sourceServiceId: "db",
        targetServiceId: "api",
        secretKey: "DATABASE_URL",
        providerId: "railway",
        targetResourceId: "railway:service:api:prod:DATABASE_URL",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        operationKind: "add-env-var",
        secretValue: "secret-value"
      });

      const mutation: PlannedRemoteMutation = {
        id: "mut-different",
        providerId: "railway",
        operationKind: "add-env-var",
        targetResourceId: "railway:service:api:prod:DATABASE_URL",
        description: "Add env var",
        isDestructive: false
      };

      const capability: AuthorizedMutationCapability = {
        mutationId: "mut-different",
        operationKind: "add-env-var",
        providerId: "railway",
        targetResourceId: "railway:service:api:prod:DATABASE_URL",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        sessionNonce: "nonce-123"
      };

      expect(() => {
        broker.resolveSecretForMutation(mutation, capability, "DATABASE_URL");
      }).toThrow(/MUTATION_ID_MISMATCH/);
    });

    it("Audit 1.3: rejects resolution for a different target resource ID", () => {
      const broker = new EphemeralSecretBroker("session-1", "nonce-123", tmpDir, "production");

      broker.registerSecret({
        mutationId: "mut-res",
        sourceServiceId: "db",
        targetServiceId: "api-1",
        secretKey: "DATABASE_URL",
        providerId: "railway",
        targetResourceId: "railway:service:api-1:prod:DATABASE_URL",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        operationKind: "add-env-var",
        secretValue: "secret-value"
      });

      const mutation: PlannedRemoteMutation = {
        id: "mut-res",
        providerId: "railway",
        operationKind: "add-env-var",
        targetResourceId: "railway:service:api-2:prod:DATABASE_URL",
        description: "Add env var",
        isDestructive: false
      };

      const capability: AuthorizedMutationCapability = {
        mutationId: "mut-res",
        operationKind: "add-env-var",
        providerId: "railway",
        targetResourceId: "railway:service:api-2:prod:DATABASE_URL",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        sessionNonce: "nonce-123"
      };

      expect(() => {
        broker.resolveSecretForMutation(mutation, capability, "DATABASE_URL");
      }).toThrow(/TARGET_RESOURCE_MISMATCH/);
    });

    it("Audit 1.4: rejects resolution for a different secret key", () => {
      const broker = new EphemeralSecretBroker("session-1", "nonce-123", tmpDir, "production");

      broker.registerSecret({
        mutationId: "mut-key",
        sourceServiceId: "db",
        targetServiceId: "api",
        secretKey: "DATABASE_URL",
        providerId: "railway",
        targetResourceId: "railway:service:api:prod:DATABASE_URL",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        operationKind: "add-env-var",
        secretValue: "secret-value"
      });

      const mutation: PlannedRemoteMutation = {
        id: "mut-key",
        providerId: "railway",
        operationKind: "add-env-var",
        targetResourceId: "railway:service:api:prod:DATABASE_URL",
        description: "Add env var",
        isDestructive: false
      };

      const capability: AuthorizedMutationCapability = {
        mutationId: "mut-key",
        operationKind: "add-env-var",
        providerId: "railway",
        targetResourceId: "railway:service:api:prod:DATABASE_URL",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        sessionNonce: "nonce-123"
      };

      expect(() => {
        broker.resolveSecretForMutation(mutation, capability, "REDIS_URL");
      }).toThrow(/SECRET_KEY_MISMATCH/);
    });

    it("Audit 1.5: rejects resolution when capability operationKind mismatches mutation operationKind", () => {
      const broker = new EphemeralSecretBroker("session-1", "nonce-123", tmpDir, "production");

      const mutation: PlannedRemoteMutation = {
        id: "mut-cap-op",
        providerId: "railway",
        operationKind: "add-env-var",
        targetResourceId: "railway:service:api:prod:DATABASE_URL",
        description: "Add env var",
        isDestructive: false
      };

      const capability: AuthorizedMutationCapability = {
        mutationId: "mut-cap-op",
        operationKind: "update-backend-config" as any,
        providerId: "railway",
        targetResourceId: "railway:service:api:prod:DATABASE_URL",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        sessionNonce: "nonce-123"
      };

      expect(() => {
        broker.resolveSecretForMutation(mutation, capability, "DATABASE_URL");
      }).toThrow(/CAPABILITY_OPERATION_MISMATCH/);
    });
  });

  // ==========================================================================
  // Suite 9: ExecutionSession Ephemeral Secret Handoff Integration
  // ==========================================================================
  describe("Suite 9: ExecutionSession Ephemeral Secret Handoff Integration", () => {
    it("delivers secret from broker to adapter executeApprovedMutation without modifying contract", async () => {
      const sessionPlan = {
        planHash: "a".repeat(64),
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production" as const,
        localFiles: [],
        remoteMutations: [
          {
            id: "mut-wire-db",
            providerId: "railway",
            operationKind: "add-env-var" as const,
            targetResourceId: "railway:service:api:prod:DATABASE_URL",
            description: "Add DATABASE_URL env var",
            isDestructive: false
          }
        ]
      };

      const token = generatePlanApprovalToken({
        planHash: sessionPlan.planHash,
        canonicalProjectRoot: sessionPlan.canonicalProjectRoot,
        targetEnvironment: "production",
        affectedPaths: []
      });

      const session = ExecutionSession.initialize(sessionPlan, token);

      // Register the database secret inside session's broker
      session.registerEphemeralSecret({
        mutationId: "mut-wire-db",
        sourceServiceId: "neon-db",
        targetServiceId: "api",
        secretKey: "DATABASE_URL",
        providerId: "railway",
        targetResourceId: "railway:service:api:prod:DATABASE_URL",
        operationKind: "add-env-var",
        secretValue: "postgresql://neon_user:neon_pass@neon.tech:5432/neondb"
      });

      let deliveredSecret: string | null = null;
      const mockRailway = createMockAdapter("railway", "Railway", {
        executeImpl: async (mutation, secret) => {
          deliveredSecret = secret;
          return { success: true, resourceId: "env-var-1", reconciliationNeeded: false };
        }
      });

      // Dispatch mutation with null ephemeralSecret argument: broker injects the registered secret!
      const mutation = sessionPlan.remoteMutations[0]!;
      const result = await session.dispatchRemoteMutation(mockRailway, mutation, null, {
        canonicalProjectRoot: tmpDir,
        dryRun: false,
        timeoutMs: 3000
      });

      expect(result.success).toBe(true);
      expect(deliveredSecret).toBe("postgresql://neon_user:neon_pass@neon.tech:5432/neondb");

      // Verify that after session completion, broker is automatically wiped
      session.completeSession();
      expect(session.secretBroker.isWiped).toBe(true);
    });

    it("automatically wipes secret broker on session abort or failure", () => {
      const sessionPlan = {
        planHash: "b".repeat(64),
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production" as const,
        localFiles: [],
        remoteMutations: []
      };

      const token = generatePlanApprovalToken({
        planHash: sessionPlan.planHash,
        canonicalProjectRoot: sessionPlan.canonicalProjectRoot,
        targetEnvironment: "production",
        affectedPaths: []
      });

      const session = ExecutionSession.initialize(sessionPlan, token);
      expect(session.secretBroker.isWiped).toBe(false);

      session.abortSession("Aborted by user");
      expect(session.secretBroker.isWiped).toBe(true);
    });

    it("Audit 2.1: wipes secret broker on unsuccessful mutation execution", async () => {
      const sessionPlan = {
        planHash: "c".repeat(64),
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production" as const,
        localFiles: [],
        remoteMutations: [
          {
            id: "mut-fail-1",
            providerId: "railway",
            operationKind: "add-env-var" as const,
            targetResourceId: "railway:service:api:prod:DATABASE_URL",
            description: "Add DATABASE_URL env var",
            isDestructive: false
          }
        ]
      };

      const token = generatePlanApprovalToken({
        planHash: sessionPlan.planHash,
        canonicalProjectRoot: sessionPlan.canonicalProjectRoot,
        targetEnvironment: "production",
        affectedPaths: []
      });

      const session = ExecutionSession.initialize(sessionPlan, token);

      session.registerEphemeralSecret({
        mutationId: "mut-fail-1",
        sourceServiceId: "neon-db",
        targetServiceId: "api",
        secretKey: "DATABASE_URL",
        providerId: "railway",
        targetResourceId: "railway:service:api:prod:DATABASE_URL",
        operationKind: "add-env-var",
        secretValue: "postgresql://neon_user:neon_pass@neon.tech:5432/neondb"
      });

      const mockFailingAdapter = createMockAdapter("railway", "Railway", {
        executeResult: {
          success: false,
          error: "Simulated provider failure during secret injection",
          reconciliationNeeded: false
        }
      });

      const mutation = sessionPlan.remoteMutations[0]!;
      const result = await session.dispatchRemoteMutation(mockFailingAdapter, mutation, null, {
        canonicalProjectRoot: tmpDir,
        dryRun: false,
        timeoutMs: 3000
      });

      expect(result.success).toBe(false);
      expect(session.secretBroker.isWiped).toBe(true);
      expect(() =>
        session.secretBroker.registerSecret({
          mutationId: "mut-after-wipe",
          sourceServiceId: "db",
          targetServiceId: "api",
          secretKey: "DATABASE_URL",
          providerId: "railway",
          targetResourceId: "res",
          canonicalProjectRoot: tmpDir,
          targetEnvironment: "production",
          operationKind: "add-env-var",
          secretValue: "val"
        })
      ).toThrow(/SECRET_BROKER_WIPED/);
    });

    it("Audit 2.2: wipes secret broker on uncertain remote mutation", async () => {
      const sessionPlan = {
        planHash: "d".repeat(64),
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production" as const,
        localFiles: [],
        remoteMutations: [
          {
            id: "mut-uncertain-1",
            providerId: "railway",
            operationKind: "add-env-var" as const,
            targetResourceId: "railway:service:api:prod:DATABASE_URL",
            description: "Add DATABASE_URL env var",
            isDestructive: false
          }
        ]
      };

      const token = generatePlanApprovalToken({
        planHash: sessionPlan.planHash,
        canonicalProjectRoot: sessionPlan.canonicalProjectRoot,
        targetEnvironment: "production",
        affectedPaths: []
      });

      const session = ExecutionSession.initialize(sessionPlan, token);

      session.registerEphemeralSecret({
        mutationId: "mut-uncertain-1",
        sourceServiceId: "neon-db",
        targetServiceId: "api",
        secretKey: "DATABASE_URL",
        providerId: "railway",
        targetResourceId: "railway:service:api:prod:DATABASE_URL",
        operationKind: "add-env-var",
        secretValue: "postgresql://neon_user:neon_pass@neon.tech:5432/neondb"
      });

      const mockUncertainAdapter = createMockAdapter("railway", "Railway", {
        executeResult: {
          success: false,
          error: "Connection timeout, remote state uncertain",
          reconciliationNeeded: true
        }
      });

      const mutation = sessionPlan.remoteMutations[0]!;
      const result = await session.dispatchRemoteMutation(mockUncertainAdapter, mutation, null, {
        canonicalProjectRoot: tmpDir,
        dryRun: false,
        timeoutMs: 3000
      });

      expect(result.success).toBe(false);
      expect(result.reconciliationNeeded).toBe(true);
      expect(session.secretBroker.isWiped).toBe(true);
      expect(() =>
        session.secretBroker.registerSecret({
          mutationId: "mut-after-wipe",
          sourceServiceId: "db",
          targetServiceId: "api",
          secretKey: "DATABASE_URL",
          providerId: "railway",
          targetResourceId: "res",
          canonicalProjectRoot: tmpDir,
          targetEnvironment: "production",
          operationKind: "add-env-var",
          secretValue: "val"
        })
      ).toThrow(/SECRET_BROKER_WIPED/);
    });

    it("Audit 2.3: wipes secret broker when adapter throws an unhandled exception", async () => {
      const sessionPlan = {
        planHash: "e".repeat(64),
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production" as const,
        localFiles: [],
        remoteMutations: [
          {
            id: "mut-throw-1",
            providerId: "railway",
            operationKind: "add-env-var" as const,
            targetResourceId: "railway:service:api:prod:DATABASE_URL",
            description: "Add DATABASE_URL env var",
            isDestructive: false
          }
        ]
      };

      const token = generatePlanApprovalToken({
        planHash: sessionPlan.planHash,
        canonicalProjectRoot: sessionPlan.canonicalProjectRoot,
        targetEnvironment: "production",
        affectedPaths: []
      });

      const session = ExecutionSession.initialize(sessionPlan, token);

      session.registerEphemeralSecret({
        mutationId: "mut-throw-1",
        sourceServiceId: "neon-db",
        targetServiceId: "api",
        secretKey: "DATABASE_URL",
        providerId: "railway",
        targetResourceId: "railway:service:api:prod:DATABASE_URL",
        operationKind: "add-env-var",
        secretValue: "postgresql://neon_user:neon_pass@neon.tech:5432/neondb"
      });

      const mockThrowingAdapter = createMockAdapter("railway", "Railway", {
        executeImpl: async () => {
          throw new Error("Fatal network socket reset during mutation dispatch");
        }
      });

      const mutation = sessionPlan.remoteMutations[0]!;
      await expect(
        session.dispatchRemoteMutation(mockThrowingAdapter, mutation, null, {
          canonicalProjectRoot: tmpDir,
          dryRun: false,
          timeoutMs: 3000
        })
      ).rejects.toThrow(/Fatal network socket reset/);

      expect(session.secretBroker.isWiped).toBe(true);
      expect(() =>
        session.secretBroker.registerSecret({
          mutationId: "mut-after-wipe",
          sourceServiceId: "db",
          targetServiceId: "api",
          secretKey: "DATABASE_URL",
          providerId: "railway",
          targetResourceId: "res",
          canonicalProjectRoot: tmpDir,
          targetEnvironment: "production",
          operationKind: "add-env-var",
          secretValue: "val"
        })
      ).toThrow(/SECRET_BROKER_WIPED/);
    });
  });
});

