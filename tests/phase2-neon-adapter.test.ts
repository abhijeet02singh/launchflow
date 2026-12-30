/**
 * LaunchFlow Phase 2 — Milestone 2.5B.2: Neon PostgreSQL Setup Adapter Tests
 *
 * Test Suites:
 * 1. Adapter Contract & Capability Metadata
 * 2. Prerequisites & Authentication Verification
 * 3. Read-Only Discovery (Projects, Regions, Branches, Databases, Roles, Endpoints)
 * 4. Workload-Aware Connection Classification & Dual-URL Resolver
 * 5. Planning Phase (Local Linkage & Remote Mutations)
 * 6. Mutation Execution with Strict Capability Binding
 * 7. Uncertain Remote State & Zero Mutation Retries
 * 8. Secret Extraction & EphemeralSecretBroker Integration (Zero Plaintext Leaks)
 * 9. Local Linkage Lifecycle & Local-Only Unlink (No Remote Destruction)
 */

import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import {
  type AuthorizedMutationCapability,
  type AuthorizedUnlinkCapability,
  type PlannedRemoteMutation,
  type ProjectAnalysis,
  type SetupContext
} from "@launchflow/core";
import {
  ExecutionSession,
  generatePlanApprovalToken,
  clearKeyCacheForTesting
} from "@launchflow/setup-engine";
import {
  NeonSetupAdapter,
  NeonRestClient,
  classifyNeonWorkload,
  buildNeonConnectionConfig,
  inspectLocalNeonProject,
  NeonApiError
} from "../packages/neon-adapter/src/index.js";

interface MockResponseConfig {
  readonly status?: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
  readonly delayMs?: number;
}

function createMockFetch(
  router: (url: URL, init?: RequestInit) => MockResponseConfig | Promise<MockResponseConfig>
): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(urlStr);
    const config = await router(url, init);

    if (config.delayMs) {
      await new Promise((res) => setTimeout(res, config.delayMs));
    }

    const status = config.status ?? 200;
    const bodyStr = config.body !== undefined ? JSON.stringify(config.body) : "";
    const headers = new Headers({
      "Content-Type": "application/json",
      ...(config.headers ?? {})
    });

    return new Response(bodyStr, {
      status,
      headers
    });
  };
}

describe("Milestone 2.5B.2: Neon PostgreSQL Setup Adapter", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-neon-adapter-"));
    clearKeyCacheForTesting();
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  const dummyContext: SetupContext = {
    canonicalProjectRoot: "",
    dryRun: false,
    timeoutMs: 3000
  };

  // ==========================================================================
  // Suite 1: Adapter Contract & Capability Metadata
  // ==========================================================================
  describe("Suite 1: Adapter Contract & Capability Metadata", () => {
    it("conforms strictly to the canonical 9-method SetupProviderAdapter contract", () => {
      const adapter = new NeonSetupAdapter({ apiKey: "test-token" });

      expect(adapter.id).toBe("neon");
      expect(adapter.displayName).toBe("Neon PostgreSQL");
      expect(adapter.category).toBe("database");

      // Verify all 9 methods exist and are functions
      expect(typeof adapter.checkPrerequisites).toBe("function");
      expect(typeof adapter.listExistingProjects).toBe("function");
      expect(typeof adapter.planLocalFiles).toBe("function");
      expect(typeof adapter.planRemoteMutations).toBe("function");
      expect(typeof adapter.getSecretRequirements).toBe("function");
      expect(typeof adapter.executeApprovedMutation).toBe("function");
      expect(typeof adapter.verifyLinkage).toBe("function");
      expect(typeof adapter.reconcileUncertainState).toBe("function");
      expect(typeof adapter.unlinkRemote).toBe("function");
    });

    it("declares accurate database capabilities with remote deletion strictly prohibited", () => {
      const adapter = new NeonSetupAdapter({ apiKey: "test-token" });

      expect(adapter.capabilities.supportsRemoteResourceCreation).toBe(true);
      expect(adapter.capabilities.supportsLocalLinkageFile).toBe(true);
      expect(adapter.capabilities.requiresExplicitPlanSelection).toBe(true);
      // Critical security boundary: supportsRemoteUnlink must be false
      expect(adapter.capabilities.supportsRemoteUnlink).toBe(false);
      expect(adapter.capabilities.supportedEngines).toEqual(["postgresql"]);
      expect(adapter.capabilities.supportsConnectionPooling).toBe(true);
      expect(adapter.capabilities.supportsBranching).toBe(true);
      expect(adapter.capabilities.supportedRegions).toContain("aws-us-east-1");
      expect(adapter.capabilities.supportedRegions).toContain("aws-us-east-2");
    });
  });

  // ==========================================================================
  // Suite 2: Prerequisites & Authentication Verification
  // ==========================================================================
  describe("Suite 2: Prerequisites & Authentication Verification", () => {
    it("reports missing prerequisites when NEON_API_KEY is missing or empty", async () => {
      const adapter = new NeonSetupAdapter({ apiKey: "" });
      const status = await adapter.checkPrerequisites({ ...dummyContext, canonicalProjectRoot: tmpDir });

      expect(status.ready).toBe(false);
      expect(status.authenticated).toBe(false);
      expect(status.missingPrerequisites).toContain(
        "NEON_API_KEY environment variable is not set. Provide an API key from the Neon Console."
      );
    });

    it("verifies identity via GET /users/me and reports user account identity", async () => {
      const mockFetch = createMockFetch((url) => {
        if (url.pathname === "/api/v2/users/me") {
          return {
            status: 200,
            body: {
              user: {
                id: "usr-12345",
                email: "engineer@company.com",
                name: "Lead Engineer",
                plan: "launch"
              },
              organizations: [
                { id: "org-alpha", name: "Engineering Org" },
                { id: "org-beta", name: "Staging Org" }
              ]
            }
          };
        }
        return { status: 404 };
      });

      const adapter = new NeonSetupAdapter({ apiKey: "neon-valid-key", fetchFn: mockFetch });
      const status = await adapter.checkPrerequisites({ ...dummyContext, canonicalProjectRoot: tmpDir });

      expect(status.ready).toBe(true);
      expect(status.authenticated).toBe(true);
      expect(status.accountIdentity).toBe("engineer@company.com");
      expect(status.missingPrerequisites).toEqual([]);
    });

    it("retries GET operations on transient HTTP 429 rate limit or 5xx", async () => {
      let attempts = 0;
      const mockFetch = createMockFetch((url) => {
        if (url.pathname === "/api/v2/users/me") {
          attempts++;
          if (attempts < 2) {
            return { status: 429, body: { message: "Too many requests", code: "rate_limited" } };
          }
          return {
            status: 200,
            body: {
              user: { id: "usr-retry", email: "retry@company.com" }
            }
          };
        }
        return { status: 404 };
      });

      const client = new NeonRestClient({ apiKey: "key", fetchFn: mockFetch });
      const me = await client.getMe();
      expect(attempts).toBe(2);
      expect(me.user.email).toBe("retry@company.com");
    });

    it("handles HTTP 401 unauthorized and redacts API key from diagnostics", async () => {
      const secretKey = "super-secret-neon-key";
      const mockFetch = createMockFetch(() => ({
        status: 401,
        body: { message: `Invalid API key: ${secretKey}` }
      }));

      const adapter = new NeonSetupAdapter({ apiKey: secretKey, fetchFn: mockFetch });
      const status = await adapter.checkPrerequisites({ ...dummyContext, canonicalProjectRoot: tmpDir });

      expect(status.ready).toBe(false);
      expect(status.authenticated).toBe(false);
      expect(status.missingPrerequisites[0]).toContain("[REDACTED_NEON_KEY]");
      expect(status.missingPrerequisites[0]).not.toContain(secretKey);
    });
  });

  // ==========================================================================
  // Suite 3: Read-Only Discovery
  // ==========================================================================
  describe("Suite 3: Read-Only Discovery", () => {
    it("discovers existing projects, branches, databases, roles, and endpoints", async () => {
      const mockFetch = createMockFetch((url) => {
        if (url.pathname === "/api/v2/projects") {
          return {
            status: 200,
            body: {
              projects: [
                {
                  id: "proj-neon-1",
                  name: "my-production-db",
                  region_id: "aws-us-east-2",
                  pg_version: 16,
                  created_at: "2026-11-09T00:00:00Z"
                }
              ]
            }
          };
        }
        if (url.pathname === "/api/v2/regions") {
          return {
            status: 200,
            body: {
              regions: [
                { id: "aws-us-east-1", name: "US East (N. Virginia)" },
                { id: "aws-us-east-2", name: "US East (Ohio)" }
              ]
            }
          };
        }
        if (url.pathname === "/api/v2/projects/proj-neon-1/branches") {
          return {
            status: 200,
            body: {
              branches: [
                { id: "br-main-1", project_id: "proj-neon-1", name: "main", current_state: "ready", default: true }
              ]
            }
          };
        }
        if (url.pathname === "/api/v2/projects/proj-neon-1/branches/br-main-1/databases") {
          return {
            status: 200,
            body: {
              databases: [{ id: 1, branch_id: "br-main-1", name: "neondb", owner_name: "neondb_owner", created_at: "2026-11-09" }]
            }
          };
        }
        if (url.pathname === "/api/v2/projects/proj-neon-1/branches/br-main-1/roles") {
          return {
            status: 200,
            body: {
              roles: [{ name: "neondb_owner", branch_id: "br-main-1", protected: true }]
            }
          };
        }
        if (url.pathname === "/api/v2/projects/proj-neon-1/endpoints") {
          return {
            status: 200,
            body: {
              endpoints: [
                {
                  id: "ep-rw-1",
                  project_id: "proj-neon-1",
                  branch_id: "br-main-1",
                  host: "ep-rw-1.us-east-2.aws.neon.tech",
                  current_state: "idle",
                  type: "read_write"
                }
              ]
            }
          };
        }
        return { status: 404 };
      });

      const adapter = new NeonSetupAdapter({ apiKey: "test-token", fetchFn: mockFetch });

      const projects = await adapter.listExistingProjects({ ...dummyContext, canonicalProjectRoot: tmpDir });
      expect(projects).toHaveLength(1);
      expect(projects[0]?.id).toBe("proj-neon-1");
      expect(projects[0]?.name).toBe("my-production-db");

      const regions = await adapter.client.listRegions();
      expect(regions.regions).toHaveLength(2);

      const branches = await adapter.client.listBranches("proj-neon-1");
      expect(branches.branches[0]?.name).toBe("main");

      const databases = await adapter.client.listDatabases("proj-neon-1", "br-main-1");
      expect(databases.databases[0]?.name).toBe("neondb");

      const roles = await adapter.client.listRoles("proj-neon-1", "br-main-1");
      expect(roles.roles[0]?.name).toBe("neondb_owner");

      const endpoints = await adapter.client.listEndpoints("proj-neon-1");
      expect(endpoints.endpoints[0]?.host).toBe("ep-rw-1.us-east-2.aws.neon.tech");
    });
  });

  // ==========================================================================
  // Suite 4: Workload-Aware Connection Classification & Dual-URL Resolver
  // ==========================================================================
  describe("Suite 4: Workload-Aware Connection Classification & Dual-URL Resolver", () => {
    it("classifies serverless frameworks as pooled connection (PgBouncer transaction mode)", () => {
      const analysis: ProjectAnalysis = {
        rootDir: tmpDir,
        projectName: "next-app",
        analyzedAt: new Date().toISOString(),
        category: "web",
        packageManager: { name: "pnpm", lockfile: "pnpm-lock.yaml", isMonorepo: false, workspaceGlobs: [] },
        subprojects: [],
        frameworks: ["nextjs"],
        primaryFramework: "nextjs",
        languages: ["typescript"],
        primaryLanguage: "typescript",
        packageJson: { exists: true, valid: true, scripts: {}, dependencies: [], devDependencies: [] },
        envFilesDetected: [],
        git: { gitAvailable: true, isGitRepo: true, currentBranch: "main", isClean: true, uncommittedChangesCount: 0, remoteOriginUrl: null, githubRepo: null },
        deployments: { vercel: { detected: false, files: [] }, netlify: { detected: false, files: [] }, render: { detected: false, files: [] }, railway: { detected: false, files: [] }, githubActions: { detected: false, workflowFiles: [] }, expoEas: { detected: false, files: [], hasEasJson: false, profiles: [] }, androidGradle: { detected: false, files: [], hasGradleWrapper: false } },
        webReadiness: { ready: true, framework: "nextjs", buildCommand: "pnpm build", outputDir: ".next", environmentVariables: [], missingPrerequisites: [] },
        androidReadiness: { ready: false, targetPath: "", providerType: "none", appName: null, applicationId: null, versionName: null, versionCode: null, signingConfigured: false, missingPrerequisites: [] },
        warnings: []
      };

      const plan = classifyNeonWorkload(analysis);
      expect(plan.workloadType).toBe("serverless");
      expect(plan.databaseUrlMode).toBe("pooled");
      expect(plan.requiresDirectUrl).toBe(false);
    });

    it("classifies Prisma hybrid application: DATABASE_URL pooled and DIRECT_URL direct", () => {
      const analysis: ProjectAnalysis = {
        rootDir: tmpDir,
        projectName: "prisma-app",
        analyzedAt: new Date().toISOString(),
        category: "backend",
        packageManager: { name: "pnpm", lockfile: "pnpm-lock.yaml", isMonorepo: false, workspaceGlobs: [] },
        subprojects: [],
        frameworks: ["express"],
        primaryFramework: "express",
        languages: ["typescript"],
        primaryLanguage: "typescript",
        packageJson: { exists: true, valid: true, scripts: {}, dependencies: ["@prisma/client", "prisma"], devDependencies: [] },
        envFilesDetected: [],
        git: { gitAvailable: true, isGitRepo: true, currentBranch: "main", isClean: true, uncommittedChangesCount: 0, remoteOriginUrl: null, githubRepo: null },
        deployments: { vercel: { detected: false, files: [] }, netlify: { detected: false, files: [] }, render: { detected: false, files: [] }, railway: { detected: false, files: [] }, githubActions: { detected: false, workflowFiles: [] }, expoEas: { detected: false, files: [], hasEasJson: false, profiles: [] }, androidGradle: { detected: false, files: [], hasGradleWrapper: false } },
        webReadiness: { ready: false, framework: "unknown", buildCommand: null, outputDir: null, environmentVariables: [], missingPrerequisites: [] },
        androidReadiness: { ready: false, targetPath: "", providerType: "none", appName: null, applicationId: null, versionName: null, versionCode: null, signingConfigured: false, missingPrerequisites: [] },
        warnings: []
      };

      const dbMetadata = {
        engineType: "postgresql" as const,
        category: "relational" as const,
        defaultPort: 5432,
        wireProtocol: "postgresql",
        supportedSchemes: ["postgresql"],
        detectedDrivers: ["pg"],
        detectedOrms: ["prisma" as const],
        detectedMigrationTools: ["prisma-migrate"],
        connectionRequirements: {
          tlsRequired: true,
          supportsPooling: true,
          requiresDirectConnectionForMigrations: true,
          defaultEnvVarNames: ["DATABASE_URL", "DIRECT_URL"]
        },
        operationalState: "configured" as const,
        evidence: { confidence: "high" as const, rationale: "Prisma schema", matchedFiles: ["prisma/schema.prisma"] }
      };

      const plan = classifyNeonWorkload(analysis, dbMetadata);
      expect(plan.workloadType).toBe("hybrid-prisma");
      expect(plan.databaseUrlMode).toBe("pooled");
      expect(plan.requiresDirectUrl).toBe(true);
      expect(plan.rationale).toContain("DIRECT_URL with direct compute connection");
    });

    it("classifies stateful daemon (Fastify/Express) as direct connection", () => {
      const analysis: ProjectAnalysis = {
        rootDir: tmpDir,
        projectName: "fastify-daemon",
        analyzedAt: new Date().toISOString(),
        category: "backend",
        packageManager: { name: "pnpm", lockfile: "pnpm-lock.yaml", isMonorepo: false, workspaceGlobs: [] },
        subprojects: [],
        frameworks: ["fastify"],
        primaryFramework: "fastify",
        languages: ["typescript"],
        primaryLanguage: "typescript",
        packageJson: { exists: true, valid: true, scripts: {}, dependencies: ["pg"], devDependencies: [] },
        envFilesDetected: [],
        git: { gitAvailable: true, isGitRepo: true, currentBranch: "main", isClean: true, uncommittedChangesCount: 0, remoteOriginUrl: null, githubRepo: null },
        deployments: { vercel: { detected: false, files: [] }, netlify: { detected: false, files: [] }, render: { detected: false, files: [] }, railway: { detected: false, files: [] }, githubActions: { detected: false, workflowFiles: [] }, expoEas: { detected: false, files: [], hasEasJson: false, profiles: [] }, androidGradle: { detected: false, files: [], hasGradleWrapper: false } },
        webReadiness: { ready: false, framework: "unknown", buildCommand: null, outputDir: null, environmentVariables: [], missingPrerequisites: [] },
        androidReadiness: { ready: false, targetPath: "", providerType: "none", appName: null, applicationId: null, versionName: null, versionCode: null, signingConfigured: false, missingPrerequisites: [] },
        warnings: []
      };

      const plan = classifyNeonWorkload(analysis);
      expect(plan.workloadType).toBe("stateful-backend");
      expect(plan.databaseUrlMode).toBe("direct");
      expect(plan.requiresDirectUrl).toBe(false);
    });

    it("classifies unknown or ambiguous workload and requires explicit confirmation", () => {
      const analysis: ProjectAnalysis = {
        rootDir: tmpDir,
        projectName: "unknown-app",
        analyzedAt: new Date().toISOString(),
        category: "unknown",
        packageManager: { name: "pnpm", lockfile: "pnpm-lock.yaml", isMonorepo: false, workspaceGlobs: [] },
        subprojects: [],
        frameworks: ["unknown"],
        primaryFramework: "unknown",
        languages: ["javascript"],
        primaryLanguage: "javascript",
        packageJson: { exists: true, valid: true, scripts: {}, dependencies: [], devDependencies: [] },
        envFilesDetected: [],
        git: { gitAvailable: true, isGitRepo: true, currentBranch: "main", isClean: true, uncommittedChangesCount: 0, remoteOriginUrl: null, githubRepo: null },
        deployments: { vercel: { detected: false, files: [] }, netlify: { detected: false, files: [] }, render: { detected: false, files: [] }, railway: { detected: false, files: [] }, githubActions: { detected: false, workflowFiles: [] }, expoEas: { detected: false, files: [], hasEasJson: false, profiles: [] }, androidGradle: { detected: false, files: [], hasGradleWrapper: false } },
        webReadiness: { ready: false, framework: "unknown", buildCommand: null, outputDir: null, environmentVariables: [], missingPrerequisites: [] },
        androidReadiness: { ready: false, targetPath: "", providerType: "none", appName: null, applicationId: null, versionName: null, versionCode: null, signingConfigured: false, missingPrerequisites: [] },
        warnings: []
      };

      const plan = classifyNeonWorkload(analysis);
      expect(plan.workloadType).toBe("unknown");
      expect(plan.rationale).toContain("ambiguous: Requires explicit user connection mode confirmation");
    });
  });

  // ==========================================================================
  // Suite 5: Planning Phase (Local Linkage & Remote Mutations)
  // ==========================================================================
  describe("Suite 5: Planning Phase (Local Linkage & Remote Mutations)", () => {
    it("requires explicit region selection and rejects unconfigured region", async () => {
      const adapter = new NeonSetupAdapter({ apiKey: "test-token" });

      const planInput = {
        canonicalProjectRoot: tmpDir,
        target: "production",
        selectedProviders: {}
      };

      await expect(
        adapter.planRemoteMutations(planInput, { ...dummyContext, canonicalProjectRoot: tmpDir })
      ).rejects.toThrow(/REGION_SELECTION_REQUIRED/);
    });

    it("generates planned remote mutations and local .neon/project.json file mutation", async () => {
      const adapter = new NeonSetupAdapter({ apiKey: "test-token" });

      const planInput = {
        canonicalProjectRoot: tmpDir,
        target: "production",
        selectedProviders: {
          "neon:region": "aws-us-east-2",
          "neon:project_name": "my-cool-app"
        }
      };

      const remoteMutations = await adapter.planRemoteMutations(planInput, {
        ...dummyContext,
        canonicalProjectRoot: tmpDir
      });

      expect(remoteMutations).toHaveLength(1);
      expect(remoteMutations[0]?.operationKind).toBe("create-database-project");
      expect(remoteMutations[0]?.providerId).toBe("neon");

      const localFiles = await adapter.planLocalFiles(planInput, {
        ...dummyContext,
        canonicalProjectRoot: tmpDir
      });

      expect(localFiles).toHaveLength(1);
      expect(localFiles[0]?.relativePath).toBe(".neon/project.json");
      expect(localFiles[0]?.classification).toBe("local-linkage");

      const parsed = JSON.parse(localFiles[0]!.content);
      expect(parsed.providerId).toBe("neon");
      expect(parsed.regionId).toBe("aws-us-east-2");
      expect(parsed.schemaVersion).toBe("1.0");
    });
  });

  // ==========================================================================
  // Suite 6: Mutation Execution with Strict Capability Binding
  // ==========================================================================
  describe("Suite 6: Mutation Execution with Strict Capability Binding", () => {
    it("executes approved project creation mutation when capability matches exactly", async () => {
      const mockFetch = createMockFetch((url, init) => {
        if (url.pathname === "/api/v2/projects" && init?.method === "POST") {
          return {
            status: 201,
            body: {
              project: {
                id: "proj-created-1",
                name: "prod-db",
                region_id: "aws-us-east-2",
                pg_version: 16,
                created_at: "2026-11-09T00:00:00Z"
              }
            }
          };
        }
        return { status: 404 };
      });

      const adapter = new NeonSetupAdapter({ apiKey: "test-token", fetchFn: mockFetch });

      const mutation: PlannedRemoteMutation = {
        id: "mut-create-neon-1",
        providerId: "neon",
        operationKind: "create-database-project",
        targetResourceId: "neon:project:prod-db",
        description: "Create project",
        isDestructive: false
      };

      const capability: AuthorizedMutationCapability = {
        mutationId: "mut-create-neon-1",
        operationKind: "create-database-project",
        providerId: "neon",
        targetResourceId: "neon:project:prod-db",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        sessionNonce: "nonce-xyz"
      };

      const result = await adapter.executeApprovedMutation(mutation, capability, null, {
        ...dummyContext,
        canonicalProjectRoot: tmpDir
      });

      expect(result.success).toBe(true);
      expect(result.resourceId).toBe("neon:project:proj-created-1");
      expect(result.reconciliationNeeded).toBe(false);
    });

    it("rejects execution when capability provider mismatches", async () => {
      const adapter = new NeonSetupAdapter({ apiKey: "test-token" });

      const mutation: PlannedRemoteMutation = {
        id: "mut-p-mismatch",
        providerId: "neon",
        operationKind: "create-database-project",
        targetResourceId: "neon:project:db",
        description: "Create project",
        isDestructive: false
      };

      const capability: AuthorizedMutationCapability = {
        mutationId: "mut-p-mismatch",
        operationKind: "create-database-project",
        providerId: "railway", // MISMATCH
        targetResourceId: "neon:project:db",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        sessionNonce: "nonce-xyz"
      };

      await expect(
        adapter.executeApprovedMutation(mutation, capability, null, {
          ...dummyContext,
          canonicalProjectRoot: tmpDir
        })
      ).rejects.toThrow(/CAPABILITY_PROVIDER_MISMATCH/);
    });

    it("rejects execution when capability operationKind mismatches", async () => {
      const adapter = new NeonSetupAdapter({ apiKey: "test-token" });

      const mutation: PlannedRemoteMutation = {
        id: "mut-op-mismatch",
        providerId: "neon",
        operationKind: "create-database-project",
        targetResourceId: "neon:project:db",
        description: "Create project",
        isDestructive: false
      };

      const capability: AuthorizedMutationCapability = {
        mutationId: "mut-op-mismatch",
        operationKind: "create-database-branch", // MISMATCH
        providerId: "neon",
        targetResourceId: "neon:project:db",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        sessionNonce: "nonce-xyz"
      };

      await expect(
        adapter.executeApprovedMutation(mutation, capability, null, {
          ...dummyContext,
          canonicalProjectRoot: tmpDir
        })
      ).rejects.toThrow(/CAPABILITY_OPERATION_MISMATCH/);
    });

    it("rejects execution when capability targetResourceId mismatches", async () => {
      const adapter = new NeonSetupAdapter({ apiKey: "test-token" });

      const mutation: PlannedRemoteMutation = {
        id: "mut-res-mismatch",
        providerId: "neon",
        operationKind: "create-database-project",
        targetResourceId: "neon:project:target-db",
        description: "Create project",
        isDestructive: false
      };

      const capability: AuthorizedMutationCapability = {
        mutationId: "mut-res-mismatch",
        operationKind: "create-database-project",
        providerId: "neon",
        targetResourceId: "neon:project:wrong-db", // MISMATCH
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        sessionNonce: "nonce-xyz"
      };

      await expect(
        adapter.executeApprovedMutation(mutation, capability, null, {
          ...dummyContext,
          canonicalProjectRoot: tmpDir
        })
      ).rejects.toThrow(/CAPABILITY_RESOURCE_MISMATCH/);
    });

    it("rejects execution when capability canonicalProjectRoot mismatches", async () => {
      const adapter = new NeonSetupAdapter({ apiKey: "test-token" });

      const mutation: PlannedRemoteMutation = {
        id: "mut-root-mismatch",
        providerId: "neon",
        operationKind: "create-database-project",
        targetResourceId: "neon:project:db",
        description: "Create project",
        isDestructive: false
      };

      const capability: AuthorizedMutationCapability = {
        mutationId: "mut-root-mismatch",
        operationKind: "create-database-project",
        providerId: "neon",
        targetResourceId: "neon:project:db",
        canonicalProjectRoot: path.join(tmpDir, "other-root"), // MISMATCH
        targetEnvironment: "production",
        sessionNonce: "nonce-xyz"
      };

      await expect(
        adapter.executeApprovedMutation(mutation, capability, null, {
          ...dummyContext,
          canonicalProjectRoot: tmpDir
        })
      ).rejects.toThrow(/CAPABILITY_PROJECT_ROOT_MISMATCH/);
    });

    it("executes branch, database, role and password reset mutations", async () => {
      const mockFetch = createMockFetch((url, init) => {
        if (url.pathname.includes("/reset_password") && init?.method === "POST") {
          return { status: 200, body: { role: { name: "analyst", branch_id: "br1", password: "new_pwd" } } };
        }
        if (url.pathname.includes("/roles") && init?.method === "POST") {
          return { status: 201, body: { role: { name: "analyst", branch_id: "br1", password: "pwd" } } };
        }
        if (url.pathname.includes("/databases") && init?.method === "POST") {
          return { status: 201, body: { database: { id: 2, branch_id: "br1", name: "analytics", owner_name: "admin" } } };
        }
        if (url.pathname.endsWith("/branches") && init?.method === "POST") {
          return { status: 201, body: { branch: { id: "br-preview-1", project_id: "p1", name: "preview", current_state: "ready" } } };
        }
        return { status: 404 };
      });

      const adapter = new NeonSetupAdapter({ apiKey: "test-token", fetchFn: mockFetch });

      // 1. Branch mutation
      const branchMut: PlannedRemoteMutation = {
        id: "m-br",
        providerId: "neon",
        operationKind: "create-database-branch",
        targetResourceId: "neon:branch:p1:preview",
        description: "Branch",
        isDestructive: false
      };
      const branchCap: AuthorizedMutationCapability = {
        mutationId: "m-br",
        operationKind: "create-database-branch",
        providerId: "neon",
        targetResourceId: "neon:branch:p1:preview",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "preview",
        sessionNonce: "n"
      };
      const resBr = await adapter.executeApprovedMutation(branchMut, branchCap, null, { ...dummyContext, canonicalProjectRoot: tmpDir });
      expect(resBr.success).toBe(true);
      expect(resBr.resourceId).toBe("neon:branch:p1:br-preview-1");

      // 2. Database mutation
      const dbMut: PlannedRemoteMutation = {
        id: "m-db",
        providerId: "neon",
        operationKind: "create-logical-database",
        targetResourceId: "neon:database:p1:br1:analytics",
        description: "DB",
        isDestructive: false
      };
      const dbCap: AuthorizedMutationCapability = {
        mutationId: "m-db",
        operationKind: "create-logical-database",
        providerId: "neon",
        targetResourceId: "neon:database:p1:br1:analytics",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        sessionNonce: "n"
      };
      const resDb = await adapter.executeApprovedMutation(dbMut, dbCap, null, { ...dummyContext, canonicalProjectRoot: tmpDir });
      expect(resDb.success).toBe(true);

      // 3. Role mutation
      const roleMut: PlannedRemoteMutation = {
        id: "m-role",
        providerId: "neon",
        operationKind: "create-database-role",
        targetResourceId: "neon:role:p1:br1:analyst",
        description: "Role",
        isDestructive: false
      };
      const roleCap: AuthorizedMutationCapability = {
        mutationId: "m-role",
        operationKind: "create-database-role",
        providerId: "neon",
        targetResourceId: "neon:role:p1:br1:analyst",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        sessionNonce: "n"
      };
      const resRole = await adapter.executeApprovedMutation(roleMut, roleCap, null, { ...dummyContext, canonicalProjectRoot: tmpDir });
      expect(resRole.success).toBe(true);

      // 4. Password reset mutation
      const resetMut: PlannedRemoteMutation = {
        id: "m-reset",
        providerId: "neon",
        operationKind: "reset-database-password",
        targetResourceId: "neon:role:p1:br1:analyst",
        description: "Reset",
        isDestructive: false
      };
      const resetCap: AuthorizedMutationCapability = {
        mutationId: "m-reset",
        operationKind: "reset-database-password",
        providerId: "neon",
        targetResourceId: "neon:role:p1:br1:analyst",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        sessionNonce: "n"
      };
      const resReset = await adapter.executeApprovedMutation(resetMut, resetCap, null, { ...dummyContext, canonicalProjectRoot: tmpDir });
      expect(resReset.success).toBe(true);
    });
  });

  // ==========================================================================
  // Suite 7: Uncertain Remote State & Zero Mutation Retries
  // ==========================================================================
  describe("Suite 7: Uncertain Remote State & Zero Mutation Retries", () => {
    it("reports reconciliationNeeded: true when mutation encounters a network timeout", async () => {
      let callCount = 0;
      const mockFetch = createMockFetch(async (url, init) => {
        if (init?.method === "POST") {
          callCount++;
          // Simulate timeout/abort
          const err = new Error("The operation was aborted");
          err.name = "AbortError";
          throw err;
        }
        return { status: 200 };
      });

      const adapter = new NeonSetupAdapter({ apiKey: "test-token", fetchFn: mockFetch });

      const mutation: PlannedRemoteMutation = {
        id: "mut-abort",
        providerId: "neon",
        operationKind: "create-database-project",
        targetResourceId: "neon:project:db",
        description: "Create project",
        isDestructive: false
      };

      const capability: AuthorizedMutationCapability = {
        mutationId: "mut-abort",
        operationKind: "create-database-project",
        providerId: "neon",
        targetResourceId: "neon:project:db",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        sessionNonce: "nonce-xyz"
      };

      const result = await adapter.executeApprovedMutation(mutation, capability, null, {
        ...dummyContext,
        canonicalProjectRoot: tmpDir
      });

      // Strict requirement: Zero automatic mutation retries!
      expect(callCount).toBe(1);
      expect(result.success).toBe(false);
      expect(result.reconciliationNeeded).toBe(true);
      expect(result.error).toContain("NEON_UNCERTAIN_REMOTE_STATE");
    });

    it("F-01: reconcileUncertainState does not claim heuristic success by name or timestamp", async () => {
      const adapter = new NeonSetupAdapter({ apiKey: "test-token" });

      const mutation: PlannedRemoteMutation = {
        id: "mut-reconcile",
        providerId: "neon",
        operationKind: "create-database-project",
        targetResourceId: "neon:project:db",
        description: "Create project",
        isDestructive: false
      };

      const reconResult = await adapter.reconcileUncertainState(mutation, {
        ...dummyContext,
        canonicalProjectRoot: tmpDir
      });

      expect(reconResult.success).toBe(false);
      expect(reconResult.reconciliationNeeded).toBe(true);
      expect(reconResult.error).toContain("Automated reconciliation cannot authoritatively correlate");
    });

    it("F-02: classifies HTTP 423 resource locked without blind mutation retry", async () => {
      let callCount = 0;
      const mockFetch = createMockFetch((url, init) => {
        if (init?.method === "POST") {
          callCount++;
          return {
            status: 423,
            body: { message: "Resource is locked by another operation", code: "resource_locked" }
          };
        }
        return { status: 404 };
      });

      const adapter = new NeonSetupAdapter({ apiKey: "test-token", fetchFn: mockFetch });

      const mutation: PlannedRemoteMutation = {
        id: "mut-locked",
        providerId: "neon",
        operationKind: "create-database-project",
        targetResourceId: "neon:project:locked-db",
        description: "Create project",
        isDestructive: false
      };

      const capability: AuthorizedMutationCapability = {
        mutationId: "mut-locked",
        operationKind: "create-database-project",
        providerId: "neon",
        targetResourceId: "neon:project:locked-db",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        sessionNonce: "nonce-xyz"
      };

      const result = await adapter.executeApprovedMutation(mutation, capability, null, {
        ...dummyContext,
        canonicalProjectRoot: tmpDir
      });

      // Bounded: Mutating operations are NOT blindly retried on 423!
      expect(callCount).toBe(1);
      expect(result.success).toBe(false);
      expect(result.error).toContain("NEON_RESOURCE_LOCKED");
    });
  });

  // ==========================================================================
  // Suite 8: Secret Extraction & EphemeralSecretBroker Integration
  // ==========================================================================
  describe("Suite 8: Secret Extraction & EphemeralSecretBroker Integration", () => {
    it("delivers secret safely through EphemeralSecretBroker and zeroes mutable memory", async () => {
      const sessionPlan = {
        planHash: "f".repeat(64),
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production" as const,
        localFiles: [],
        remoteMutations: [
          {
            id: "mut-deliver-neon-secret",
            providerId: "neon",
            operationKind: "resolve-database-connection-uri" as const,
            targetResourceId: "neon:project:proj-1:neondb:neondb_owner:DATABASE_URL",
            description: "Resolve secret",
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

      // Register generated secret inside broker
      const rawSecret = "postgresql://neondb_owner:npg_SecretPass123@ep-rw-1-pooler.aws.neon.tech/neondb?sslmode=require";
      session.registerEphemeralSecret({
        mutationId: "mut-deliver-neon-secret",
        sourceServiceId: "neon-db",
        targetServiceId: "api",
        secretKey: "DATABASE_URL",
        providerId: "neon",
        targetResourceId: "neon:project:proj-1:neondb:neondb_owner:DATABASE_URL",
        operationKind: "resolve-database-connection-uri",
        secretValue: rawSecret
      });

      let deliveredSecret: string | null = null;
      const mockFetch = createMockFetch((url) => {
        if (url.pathname.includes("/connection_uri")) {
          return {
            status: 200,
            body: { uri: rawSecret }
          };
        }
        return { status: 404 };
      });

      const adapter = new NeonSetupAdapter({
        apiKey: "neon-api-key",
        fetchFn: mockFetch
      });

      // Wrap executeApprovedMutation to inspect delivered secret
      const originalExecute = adapter.executeApprovedMutation.bind(adapter);
      adapter.executeApprovedMutation = async (mut, cap, sec, ctx) => {
        deliveredSecret = sec;
        return originalExecute(mut, cap, sec, ctx);
      };

      const mutation = sessionPlan.remoteMutations[0]!;
      const result = await session.dispatchRemoteMutation(adapter, mutation, null, {
        canonicalProjectRoot: tmpDir,
        dryRun: false,
        timeoutMs: 3000
      });

      expect(result.success).toBe(true);
      expect(deliveredSecret).toBe(rawSecret);

      // Verify that after session completion, secret broker is completely wiped
      session.completeSession();
      expect(session.secretBroker.isWiped).toBe(true);
    });
  });

  // ==========================================================================
  // Suite 9: Local Linkage Lifecycle & Local-Only Unlink
  // ==========================================================================
  describe("Suite 9: Local Linkage Lifecycle & Local-Only Unlink", () => {
    it("creates, reads, verifies and unlinks local .neon/project.json without remote DELETE calls", async () => {
      const neonDir = path.join(tmpDir, ".neon");
      fs.mkdirSync(neonDir, { recursive: true });
      const linkageFile = path.join(neonDir, "project.json");

      const linkageData = {
        schemaVersion: "1.0",
        providerId: "neon",
        projectId: "proj-active-123",
        branchId: "br-main-abc",
        regionId: "aws-us-east-2",
        pgVersion: 16,
        targetEnvironment: "production",
        linkedAt: Date.now()
      };
      fs.writeFileSync(linkageFile, JSON.stringify(linkageData, null, 2), "utf8");

      const inspected = inspectLocalNeonProject(tmpDir);
      expect(inspected).not.toBeNull();
      expect(inspected?.projectId).toBe("proj-active-123");

      let deleteCalls = 0;
      const mockFetch = createMockFetch((url, init) => {
        if (init?.method === "DELETE") {
          deleteCalls++;
        }
        if (url.pathname === "/api/v2/projects/proj-active-123") {
          return {
            status: 200,
            body: {
              project: {
                id: "proj-active-123",
                name: "verified-db",
                region_id: "aws-us-east-2",
                pg_version: 16,
                created_at: "2026-11-09"
              }
            }
          };
        }
        return { status: 404 };
      });

      const adapter = new NeonSetupAdapter({ apiKey: "test-token", fetchFn: mockFetch });

      // Verify linkage
      const verifyRes = await adapter.verifyLinkage({ ...dummyContext, canonicalProjectRoot: tmpDir });
      expect(verifyRes.verified).toBe(true);
      expect(verifyRes.diagnostics[2]).toContain("Database wire connectivity is separate and unchecked");

      // Unlink remote
      const unlinkCapability: AuthorizedUnlinkCapability = {
        providerId: "neon",
        canonicalProjectRoot: tmpDir,
        targetLocalFiles: [".neon/project.json"],
        sessionNonce: "nonce-unlink"
      };

      const unlinkRes = await adapter.unlinkRemote(unlinkCapability, {
        ...dummyContext,
        canonicalProjectRoot: tmpDir
      });

      expect(unlinkRes.unlinked).toBe(true);
      expect(unlinkRes.compensationGuide).toContain("Remote Neon infrastructure");
      expect(unlinkRes.compensationGuide).toContain("remains completely intact");

      // Strict safety verification: ZERO remote DELETE calls!
      expect(deleteCalls).toBe(0);
      expect(fs.existsSync(linkageFile)).toBe(false);
    });
  });
});
