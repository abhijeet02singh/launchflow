/**
 * LaunchFlow Phase 2 — Milestone 2.5B.4: Supabase PostgreSQL Setup Adapter Tests
 *
 * Test Suites:
 * 1. Adapter Contract & Capability Metadata
 * 2. Prerequisites & Authentication Verification
 * 3. Remote Discovery Semantics (Genuine Empty vs Network/Auth/Format Failures)
 * 4. Authoritative Supavisor Pooler Resolution & Conservative Hostname Validation
 * 5. Workload Classification & Connection Config Assembly
 * 6. Planning Phase (Explicit Region, Plan, Org Requirements & Local Linkage)
 * 7. Mutation Execution & EphemeralSecretBroker Lifecycle
 * 8. Asynchronous Provisioning Polling, Timeouts, and UNCERTAIN_REMOTE_STATE
 * 9. Safe Local Unlink & Data Preservation Invariants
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
  SupabaseSetupAdapter,
  SupabaseRestClient,
  isValidSupabasePoolerHost,
  validatePoolerConfig,
  classifySupabaseWorkload,
  buildSupabaseConnectionConfig,
  inspectLocalSupabaseProject,
  SupabaseApiError,
  redactSupabaseToken,
  SUPABASE_POOLER_HOST_REGEX
} from "../packages/supabase-adapter/src/index.js";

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

describe("Milestone 2.5B.4: Supabase PostgreSQL Setup Adapter", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-supabase-adapter-"));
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
      const adapter = new SupabaseSetupAdapter({ accessToken: "sbp_test_token" });

      expect(adapter.id).toBe("supabase");
      expect(adapter.displayName).toBe("Supabase PostgreSQL");
      expect(adapter.category).toBe("database");

      // Verify all 9 canonical methods exist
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

    it("declares non-destructive unlinking and explicit plan selection capabilities", () => {
      const adapter = new SupabaseSetupAdapter({ accessToken: "sbp_test_token" });
      const caps = adapter.capabilities;

      expect(adapter.id).toBe("supabase");
      expect(adapter.category).toBe("database");
      expect(caps.supportsRemoteUnlink).toBe(false); // No remote destruction
      expect(caps.requiresExplicitPlanSelection).toBe(true);
      expect(caps.supportedEngines).toEqual(["postgresql"]);
      expect(caps.supportsConnectionPooling).toBe(true);
      expect(caps.supportedRegions).toContain("us-east-1");
      expect(caps.supportedRegions).toContain("eu-west-1");
    });
  });

  // ==========================================================================
  // Suite 2: Prerequisites & Authentication Verification
  // ==========================================================================
  describe("Suite 2: Prerequisites & Authentication Verification", () => {
    it("reports missing prerequisites when token is absent or empty", async () => {
      const adapter = new SupabaseSetupAdapter({ accessToken: "" });
      const status = await adapter.checkPrerequisites({ ...dummyContext, canonicalProjectRoot: tmpDir });

      expect(status.ready).toBe(false);
      expect(status.authenticated).toBe(false);
      expect(status.missingPrerequisites.length).toBeGreaterThan(0);
      expect(status.missingPrerequisites[0]).toContain("SUPABASE_ACCESS_TOKEN");
    });

    it("verifies authentication when API returns valid organization list", async () => {
      const mockFetch = createMockFetch((url) => {
        if (url.pathname === "/v1/organizations") {
          return {
            status: 200,
            body: [{ id: "org_123", name: "Acme Corp", slug: "acme-corp" }]
          };
        }
        return { status: 404, body: { message: "Not found" } };
      });

      const adapter = new SupabaseSetupAdapter({
        accessToken: "sbp_valid_token_123",
        fetchFn: mockFetch
      });

      const status = await adapter.checkPrerequisites({ ...dummyContext, canonicalProjectRoot: tmpDir });
      expect(status.ready).toBe(true);
      expect(status.authenticated).toBe(true);
      expect(status.accountIdentity).toBe("Acme Corp");
    });

    it("redacts access token when authentication verification fails with 401", async () => {
      const sensitiveToken = "sbp_secret_token_abcdef123456";
      const mockFetch = createMockFetch(() => ({
        status: 401,
        body: { message: `Invalid token ${sensitiveToken}` }
      }));

      const adapter = new SupabaseSetupAdapter({
        accessToken: sensitiveToken,
        fetchFn: mockFetch
      });

      const status = await adapter.checkPrerequisites({ ...dummyContext, canonicalProjectRoot: tmpDir });
      expect(status.ready).toBe(false);
      expect(status.authenticated).toBe(false);
      expect(status.missingPrerequisites[0]).not.toContain(sensitiveToken);
      expect(status.missingPrerequisites[0]).toContain("[REDACTED_SUPABASE_TOKEN]");
    });
  });

  // ==========================================================================
  // Suite 3: Remote Discovery Semantics
  // ==========================================================================
  describe("Suite 3: Remote Discovery Semantics", () => {
    it("returns genuine empty array when API successfully returns 200 with zero projects", async () => {
      const mockFetch = createMockFetch((url) => {
        if (url.pathname === "/v1/projects") {
          return { status: 200, body: [] };
        }
        return { status: 404 };
      });

      const adapter = new SupabaseSetupAdapter({
        accessToken: "sbp_valid",
        fetchFn: mockFetch
      });

      const projects = await adapter.listExistingProjects({ ...dummyContext, canonicalProjectRoot: tmpDir });
      expect(projects).toEqual([]);
    });

    it("maps remote projects correctly on 200 OK", async () => {
      const mockFetch = createMockFetch((url) => {
        if (url.pathname === "/v1/projects") {
          return {
            status: 200,
            body: [
              {
                id: "yxyabcdeqwertpoiuytr",
                name: "Production DB",
                organization_id: "org_1",
                region: "us-east-1",
                status: "ACTIVE_HEALTHY",
                created_at: "2026-01-01T00:00:00Z"
              }
            ]
          };
        }
        return { status: 404 };
      });

      const adapter = new SupabaseSetupAdapter({
        accessToken: "sbp_valid",
        fetchFn: mockFetch
      });

      const projects = await adapter.listExistingProjects({ ...dummyContext, canonicalProjectRoot: tmpDir });
      expect(projects.length).toBe(1);
      expect(projects[0]?.id).toBe("yxyabcdeqwertpoiuytr");
      expect(projects[0]?.name).toBe("Production DB");
      expect(projects[0]?.url).toBe("https://supabase.com/dashboard/project/yxyabcdeqwertpoiuytr");
    });

    it("fails closed on network error (does NOT return empty array)", async () => {
      const mockFetch = createMockFetch(() => {
        throw new Error("connect ECONNREFUSED 104.18.37.181:443");
      });

      const adapter = new SupabaseSetupAdapter({
        accessToken: "sbp_valid",
        fetchFn: mockFetch
      });

      await expect(
        adapter.listExistingProjects({ ...dummyContext, canonicalProjectRoot: tmpDir })
      ).rejects.toThrow(/SUPABASE_DISCOVERY_NETWORK_FAILED/);
    });

    it("fails closed on authentication failure (401/403)", async () => {
      const mockFetch = createMockFetch(() => ({
        status: 401,
        body: { message: "Invalid JWT token" }
      }));

      const adapter = new SupabaseSetupAdapter({
        accessToken: "sbp_bad_token",
        fetchFn: mockFetch
      });

      await expect(
        adapter.listExistingProjects({ ...dummyContext, canonicalProjectRoot: tmpDir })
      ).rejects.toThrow(/SUPABASE_DISCOVERY_AUTH_FAILED/);
    });

    it("fails closed on rate limiting (429)", async () => {
      const mockFetch = createMockFetch(() => ({
        status: 429,
        body: { message: "Too Many Requests" }
      }));

      const adapter = new SupabaseSetupAdapter({
        accessToken: "sbp_valid",
        fetchFn: mockFetch
      });

      await expect(
        adapter.listExistingProjects({ ...dummyContext, canonicalProjectRoot: tmpDir })
      ).rejects.toThrow(/SUPABASE_RATE_LIMITED/);
    });

    it("fails closed on malformed API response (non-array body)", async () => {
      const mockFetch = createMockFetch(() => ({
        status: 200,
        body: { unexpected: "object" }
      }));

      const adapter = new SupabaseSetupAdapter({
        accessToken: "sbp_valid",
        fetchFn: mockFetch
      });

      await expect(
        adapter.listExistingProjects({ ...dummyContext, canonicalProjectRoot: tmpDir })
      ).rejects.toThrow(/SUPABASE_MALFORMED_RESPONSE/);
    });
  });

  // ==========================================================================
  // Suite 4: Authoritative Pooler Resolution & Hostname Validation
  // ==========================================================================
  describe("Suite 4: Authoritative Pooler Resolution & Hostname Validation", () => {
    it("comprehensively validates pooler hostname against conservative regex", () => {
      // Positive tests
      expect(isValidSupabasePoolerHost("aws-0-us-east-1.pooler.supabase.com")).toBe(true);
      expect(isValidSupabasePoolerHost("db.abcdefghijklmnopqrst.pooler.supabase.com")).toBe(true);
      expect(isValidSupabasePoolerHost("tenant-123.pooler.supabase.com")).toBe(true);
      expect(isValidSupabasePoolerHost("ap-southeast-1.pooler.supabase.com")).toBe(true);
      expect(isValidSupabasePoolerHost("cluster.eu-west-1.pooler.supabase.com")).toBe(true);

      // Negative tests: Arbitrary external domains
      expect(isValidSupabasePoolerHost("attacker.com")).toBe(false);
      expect(isValidSupabasePoolerHost("evil-pooler.attacker.com")).toBe(false);
      expect(isValidSupabasePoolerHost("supabase.com")).toBe(false);
      expect(isValidSupabasePoolerHost("db.supabase.co")).toBe(false);

      // Negative tests: Suffix spoofing
      expect(isValidSupabasePoolerHost("aws-0-us-east-1.pooler.supabase.com.evil.com")).toBe(false);
      expect(isValidSupabasePoolerHost("aws-0-us-east-1.pooler.supabase.com.attacker.org")).toBe(false);
      expect(isValidSupabasePoolerHost("aws-0-us-east-1.pooler.supabase.com/evil")).toBe(false);

      // Negative tests: Subdomain spoofing
      expect(isValidSupabasePoolerHost("pooler.supabase.com.attacker.net")).toBe(false);
      expect(isValidSupabasePoolerHost("evilpooler.supabase.com")).toBe(false);
      expect(isValidSupabasePoolerHost("notpooler.supabase.com")).toBe(false);
      expect(isValidSupabasePoolerHost("pooler.supabase.com")).toBe(false);

      // Negative tests: IP addresses & protocols
      expect(isValidSupabasePoolerHost("192.168.1.1")).toBe(false);
      expect(isValidSupabasePoolerHost("127.0.0.1")).toBe(false);
      expect(isValidSupabasePoolerHost("::1")).toBe(false);
      expect(isValidSupabasePoolerHost("postgres://aws-0-us-east-1.pooler.supabase.com")).toBe(false);
      expect(isValidSupabasePoolerHost("http://aws-0-us-east-1.pooler.supabase.com")).toBe(false);
      expect(isValidSupabasePoolerHost("")).toBe(false);

      // Negative tests: Hostnames with literal backslashes or asterisks
      expect(isValidSupabasePoolerHost("aws-0-us-east-1.pooler.supabase.com\\evil")).toBe(false);
      expect(isValidSupabasePoolerHost("aws\\0.pooler.supabase.com")).toBe(false);
      expect(isValidSupabasePoolerHost("aws-0-us-east-1\\.pooler\\.supabase\\.com")).toBe(false);
      expect(isValidSupabasePoolerHost("*.pooler.supabase.com")).toBe(false);
      expect(isValidSupabasePoolerHost("aws*.pooler.supabase.com")).toBe(false);

      // Negative tests: DNS labels beginning or ending with hyphens
      expect(isValidSupabasePoolerHost("-aws-0-us-east-1.pooler.supabase.com")).toBe(false);
      expect(isValidSupabasePoolerHost("aws-0-us-east-1-.pooler.supabase.com")).toBe(false);
      expect(isValidSupabasePoolerHost("db.-tenant.pooler.supabase.com")).toBe(false);
      expect(isValidSupabasePoolerHost("db.tenant-.pooler.supabase.com")).toBe(false);
      expect(isValidSupabasePoolerHost("-db.tenant.pooler.supabase.com")).toBe(false);
      expect(isValidSupabasePoolerHost("db-.tenant.pooler.supabase.com")).toBe(false);
    });

    it("validates correct transaction pooler configuration (port 6543)", () => {
      const raw = [
        {
          identifier: "aws-0-us-east-1",
          database_type: "PRIMARY",
          is_using_scram_auth: true,
          db_user: "postgres.yxyabcdeqwertpoiuytr",
          db_host: "aws-0-us-east-1.pooler.supabase.com",
          db_port: 6543,
          db_name: "postgres",
          pool_mode: "transaction"
        }
      ];

      const validated = validatePoolerConfig(raw);
      expect(validated.pool_mode).toBe("transaction");
      expect(validated.db_port).toBe(6543);
      expect(validated.db_host).toBe("aws-0-us-east-1.pooler.supabase.com");
      expect(validated.db_user).toBe("postgres.yxyabcdeqwertpoiuytr");
    });

    it("validates correct session pooler configuration (port 5432)", () => {
      const raw = [
        {
          identifier: "aws-0-us-east-1",
          database_type: "PRIMARY",
          is_using_scram_auth: true,
          db_user: "postgres.yxyabcdeqwertpoiuytr",
          db_host: "aws-0-us-east-1.pooler.supabase.com",
          db_port: 5432,
          db_name: "postgres",
          pool_mode: "session"
        }
      ];

      const validated = validatePoolerConfig(raw);
      expect(validated.pool_mode).toBe("session");
      expect(validated.db_port).toBe(5432);
    });

    it("rejects port/mode mismatch: transaction mode on port 5432", () => {
      const raw = [
        {
          db_host: "aws-0-us-east-1.pooler.supabase.com",
          db_port: 5432, // Inconsistent with transaction mode!
          db_user: "postgres.yxy",
          db_name: "postgres",
          pool_mode: "transaction"
        }
      ];

      expect(() => validatePoolerConfig(raw)).toThrow(/SUPABASE_POOLER_PORT_MISMATCH/);
    });

    it("rejects port/mode mismatch: session mode on port 6543", () => {
      const raw = [
        {
          db_host: "aws-0-us-east-1.pooler.supabase.com",
          db_port: 6543, // Inconsistent with session mode!
          db_user: "postgres.yxy",
          db_name: "postgres",
          pool_mode: "session"
        }
      ];

      expect(() => validatePoolerConfig(raw)).toThrow(/SUPABASE_POOLER_PORT_MISMATCH/);
    });

    it("rejects untrusted pooler host", () => {
      const raw = [
        {
          db_host: "untrusted-host.example.com",
          db_port: 6543,
          db_user: "postgres.yxy",
          db_name: "postgres",
          pool_mode: "transaction"
        }
      ];

      expect(() => validatePoolerConfig(raw)).toThrow(/SUPABASE_POOLER_HOST_UNTRUSTED/);
    });

    it("fails closed when pooler config array is empty", () => {
      expect(() => validatePoolerConfig([])).toThrow(/SUPABASE_POOLER_DISABLED/);
    });
  });

  // ==========================================================================
  // Suite 5: Workload Classification & Connection Config Assembly
  // ==========================================================================
  describe("Suite 5: Workload Classification & Connection Config Assembly", () => {
    it("classifies Prisma + Next.js as hybrid workload", () => {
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
        warnings: [],
        intelligence: {
          databases: [
            {
              id: "db_1",
              databaseType: "postgresql",
              ormOrClients: ["prisma"],
              relativePath: "prisma",
              schemaFiles: ["prisma/schema.prisma"],
              configFiles: [],
              envKeyReferences: ["DATABASE_URL"],
              configStatus: "configured",
              connectivity: "unverified",
              evidence: { confidence: "high", rationale: "Prisma schema with PostgreSQL provider", matchedFiles: ["prisma/schema.prisma"] }
            }
          ],
          components: [],
          runtimes: [],
          ciPipelines: []
        }
      };

      expect(classifySupabaseWorkload(analysis)).toBe("hybrid");
    });

    it("builds valid transaction pooler connection URI with pgbouncer flag for Prisma", () => {
      const poolerConfig = validatePoolerConfig([
        {
          db_host: "aws-0-us-east-1.pooler.supabase.com",
          db_port: 6543,
          db_user: "postgres.myprojectref",
          db_name: "postgres",
          pool_mode: "transaction"
        }
      ]);

      const config = buildSupabaseConnectionConfig({
        projectId: "myprojectref",
        poolerConfig,
        dbPass: "MyPass@123!",
        workloadType: "hybrid"
      });

      expect(config.databaseUrl).toBe(
        "postgres://postgres.myprojectref:MyPass%40123!@aws-0-us-east-1.pooler.supabase.com:6543/postgres?pgbouncer=true"
      );
      expect(config.envVars.DATABASE_URL).toBe(config.databaseUrl);
      expect(config.envVars.SUPABASE_DB_HOST).toBe("aws-0-us-east-1.pooler.supabase.com");
    });

    it("fails closed when migration workload is requested but pooler is in transaction mode", () => {
      const poolerConfig = validatePoolerConfig([
        {
          db_host: "aws-0-us-east-1.pooler.supabase.com",
          db_port: 6543,
          db_user: "postgres.myprojectref",
          db_name: "postgres",
          pool_mode: "transaction"
        }
      ]);

      expect(() =>
        buildSupabaseConnectionConfig({
          projectId: "myprojectref",
          poolerConfig,
          dbPass: "MyPass@123!",
          workloadType: "migration"
        })
      ).toThrow(/SUPABASE_POOLER_MODE_INCOMPATIBLE/);
    });
  });

  // ==========================================================================
  // Suite 6: Planning Phase (Explicit Requirements & Local Linkage)
  // ==========================================================================
  describe("Suite 6: Planning Phase", () => {
    it("throws REGION_SELECTION_REQUIRED if region is omitted in plan options", async () => {
      const adapter = new SupabaseSetupAdapter({ accessToken: "sbp_valid" });

      await expect(
        adapter.planRemoteMutations(
          {
            canonicalProjectRoot: tmpDir,
            selectedProviders: {} // No supabase:region
          },
          { ...dummyContext, canonicalProjectRoot: tmpDir }
        )
      ).rejects.toThrow(/REGION_SELECTION_REQUIRED/);
    });

    it("throws SUPABASE_ORG_SELECTION_REQUIRED if multiple orgs exist and none specified", async () => {
      const mockFetch = createMockFetch((url) => {
        if (url.pathname === "/v1/organizations") {
          return {
            status: 200,
            body: [
              { id: "org_1", name: "Org 1" },
              { id: "org_2", name: "Org 2" }
            ]
          };
        }
        return { status: 404 };
      });

      const adapter = new SupabaseSetupAdapter({
        accessToken: "sbp_valid",
        fetchFn: mockFetch
      });

      await expect(
        adapter.planRemoteMutations(
          {
            canonicalProjectRoot: tmpDir,
            selectedProviders: { "supabase:region": "us-east-1" }
          },
          { ...dummyContext, canonicalProjectRoot: tmpDir }
        )
      ).rejects.toThrow(/SUPABASE_ORG_SELECTION_REQUIRED/);
    });

    it("plans local .supabase/project.json file mutation with metadata only (no secrets)", async () => {
      const adapter = new SupabaseSetupAdapter({ accessToken: "sbp_valid" });
      const files = await adapter.planLocalFiles(
        {
          canonicalProjectRoot: tmpDir,
          selectedProviders: {
            "supabase:project_id": "proj_12345",
            "supabase:region": "us-east-1",
            "supabase:organization_id": "org_abc"
          }
        },
        { ...dummyContext, canonicalProjectRoot: tmpDir }
      );

      expect(files.length).toBe(1);
      expect(files[0]?.relativePath).toBe(".supabase/project.json");
      expect(files[0]?.classification).toBe("local-linkage");

      const parsed = JSON.parse(files[0]!.content);
      expect(parsed.schemaVersion).toBe("1.0");
      expect(parsed.providerId).toBe("supabase");
      expect(parsed.projectId).toBe("proj_12345");
      expect(parsed.region).toBe("us-east-1");
      // Assert no connection strings or secrets in local linkage file
      expect(parsed.password).toBeUndefined();
      expect(parsed.databaseUrl).toBeUndefined();
    });
  });

  // ==========================================================================
  // Suite 7: Mutation Execution & EphemeralSecretBroker Lifecycle
  // ==========================================================================
  describe("Suite 7: Mutation Execution & EphemeralSecretBroker Lifecycle", () => {
    it("provisions project, polls readiness, and delivers secret to broker with exact binding", async () => {
      const mockFetch = createMockFetch((url, init) => {
        if (url.pathname === "/v1/organizations") {
          return { status: 200, body: [{ id: "org_1", name: "Default Org" }] };
        }
        if (url.pathname === "/v1/projects" && init?.method === "POST") {
          return {
            status: 201,
            body: {
              id: "newprojectref12345",
              name: "my-db",
              organization_id: "org_1",
              region: "us-east-1",
              status: "COMING_UP",
              created_at: new Date().toISOString()
            }
          };
        }
        if (url.pathname === "/v1/projects/newprojectref12345") {
          return {
            status: 200,
            body: {
              id: "newprojectref12345",
              name: "my-db",
              organization_id: "org_1",
              region: "us-east-1",
              status: "ACTIVE_HEALTHY",
              created_at: new Date().toISOString()
            }
          };
        }
        if (url.pathname === "/v1/projects/newprojectref12345/config/database/pooler") {
          return {
            status: 200,
            body: [
              {
                identifier: "aws-0-us-east-1",
                database_type: "PRIMARY",
                is_using_scram_auth: true,
                db_user: "postgres.newprojectref12345",
                db_host: "aws-0-us-east-1.pooler.supabase.com",
                db_port: 6543,
                db_name: "postgres",
                pool_mode: "transaction"
              }
            ]
          };
        }
        return { status: 404 };
      });

      const adapter = new SupabaseSetupAdapter({
        accessToken: "sbp_valid_token",
        fetchFn: mockFetch
      });

      const mutation: PlannedRemoteMutation = {
        id: "mut_supa_1",
        providerId: "supabase",
        operationKind: "create-database-project",
        targetResourceId: "supabase:project:newprojectref12345:DATABASE_URL",
        description: "Provision project",
        isDestructive: false
      };

      const sessionPlan = {
        planHash: "a".repeat(64),
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production" as const,
        localFiles: [],
        remoteMutations: [mutation]
      };

      const token = generatePlanApprovalToken({
        planHash: sessionPlan.planHash,
        canonicalProjectRoot: sessionPlan.canonicalProjectRoot,
        targetEnvironment: "production",
        affectedPaths: []
      });

      const session = ExecutionSession.initialize(sessionPlan, token);

      let deliveredSecret: string | null = null;
      const originalExecute = adapter.executeApprovedMutation.bind(adapter);
      adapter.executeApprovedMutation = async (mut, cap, sec, ctx) => {
        deliveredSecret = sec;
        return originalExecute(mut, cap, sec, ctx);
      };

      // Register generated secret inside broker
      const rawSecret = "postgres://postgres.newprojectref12345:Pass123@aws-0-us-east-1.pooler.supabase.com:6543/postgres";
      session.registerEphemeralSecret({
        mutationId: mutation.id,
        sourceServiceId: "supabase",
        targetServiceId: "app",
        secretKey: "DATABASE_URL",
        providerId: "supabase",
        targetResourceId: mutation.targetResourceId,
        operationKind: mutation.operationKind,
        secretValue: rawSecret
      });

      const result = await session.dispatchRemoteMutation(adapter, mutation, null, {
        canonicalProjectRoot: tmpDir,
        dryRun: false,
        timeoutMs: 5000
      });

      expect(result.success).toBe(true);
      expect(result.resourceId).toBe("supabase:project:newprojectref12345");
      expect(deliveredSecret).toBe(rawSecret);

      // Verify broker wiped after session completion
      session.completeSession();
      expect(session.secretBroker.isWiped).toBe(true);
    });

    it("rejects capability provider mismatch", async () => {
      const adapter = new SupabaseSetupAdapter({ accessToken: "sbp_valid" });

      const fakeCapability: AuthorizedMutationCapability = {
        capabilityId: "cap_1",
        sessionId: "sess_1",
        sessionNonce: "nonce_1",
        providerId: "render", // Mismatched!
        operationKind: "create-database-project",
        mutationId: "mut_1",
        targetResourceId: "supabase:project:123",
        canonicalProjectRoot: tmpDir,
        grantedAt: Date.now(),
        expiresAt: Date.now() + 60000
      };

      const mutation: PlannedRemoteMutation = {
        id: "mut_1",
        providerId: "supabase",
        operationKind: "create-database-project",
        targetResourceId: "supabase:project:123",
        description: "Test",
        isDestructive: false
      };

      await expect(
        adapter.executeApprovedMutation(mutation, fakeCapability, null, {
          ...dummyContext,
          canonicalProjectRoot: tmpDir
        })
      ).rejects.toThrow(/CAPABILITY_PROVIDER_MISMATCH/);
    });
  });

  // ==========================================================================
  // Suite 8: Asynchronous Polling, Timeouts, and UNCERTAIN_REMOTE_STATE
  // ==========================================================================
  describe("Suite 8: Asynchronous Polling & UNCERTAIN_REMOTE_STATE", () => {
    it("transitions to UNCERTAIN_REMOTE_STATE on project readiness polling timeout", async () => {
      const mockFetch = createMockFetch((url, init) => {
        if (url.pathname === "/v1/organizations") {
          return { status: 200, body: [{ id: "org_1", name: "Org" }] };
        }
        if (url.pathname === "/v1/projects" && init?.method === "POST") {
          return {
            status: 201,
            body: { id: "p_timeout", name: "db", organization_id: "org_1", region: "us-east-1", status: "COMING_UP" }
          };
        }
        if (url.pathname === "/v1/projects/p_timeout") {
          // Permanently returns COMING_UP
          return {
            status: 200,
            body: { id: "p_timeout", name: "db", organization_id: "org_1", region: "us-east-1", status: "COMING_UP" }
          };
        }
        return { status: 404 };
      });

      const client = new SupabaseRestClient({
        accessToken: "sbp_valid",
        fetchFn: mockFetch
      });

      // Polling with short timeout of 50ms
      await expect(client.pollProjectUntilReady("p_timeout", 50, 10)).rejects.toThrow(
        /SUPABASE_UNCERTAIN_REMOTE_STATE/
      );
    });

    it("reconcileUncertainState preserves UNCERTAIN_REMOTE_STATE and requires manual intervention", async () => {
      const adapter = new SupabaseSetupAdapter({ accessToken: "sbp_valid" });

      const mutation: PlannedRemoteMutation = {
        id: "mut_uncertain",
        providerId: "supabase",
        operationKind: "create-database-project",
        targetResourceId: "supabase:project:xyz",
        description: "Unconfirmed",
        isDestructive: false
      };

      const result = await adapter.reconcileUncertainState(mutation, {
        ...dummyContext,
        canonicalProjectRoot: tmpDir
      });

      expect(result.success).toBe(false);
      expect(result.reconciliationNeeded).toBe(true);
      expect(result.error).toContain("Automated reconciliation cannot authoritatively correlate");
    });
  });

  // ==========================================================================
  // Suite 9: Safe Local Unlink & Data Preservation Invariants
  // ==========================================================================
  describe("Suite 9: Safe Local Unlink & Data Preservation Invariants", () => {
    it("deletes ONLY .supabase/project.json and preserves migrations, seed.sql, and config.toml", async () => {
      const adapter = new SupabaseSetupAdapter({ accessToken: "sbp_valid" });

      const supaDir = path.join(tmpDir, ".supabase");
      fs.mkdirSync(supaDir, { recursive: true });

      // Create valid LaunchFlow linkage file
      const linkageFile = path.join(supaDir, "project.json");
      fs.writeFileSync(
        linkageFile,
        JSON.stringify({
          schemaVersion: "1.0",
          providerId: "supabase",
          projectId: "yxyabcdeqwertpoiuytr",
          region: "us-east-1"
        })
      );

      // Create critical user files in the same directory
      const migrationFile = path.join(supaDir, "migration_001.sql");
      const seedFile = path.join(supaDir, "seed.sql");
      const configFile = path.join(supaDir, "config.toml");

      fs.writeFileSync(migrationFile, "CREATE TABLE users (id serial primary key);");
      fs.writeFileSync(seedFile, "INSERT INTO users DEFAULT VALUES;");
      fs.writeFileSync(configFile, "[project]\nid = 'yxyabcdeqwertpoiuytr'");

      const unlinkCap: AuthorizedUnlinkCapability = {
        capabilityId: "unlink_1",
        sessionId: "sess_1",
        sessionNonce: "nonce_1",
        providerId: "supabase",
        canonicalProjectRoot: tmpDir,
        targetResourceId: "supabase:project:yxyabcdeqwertpoiuytr",
        grantedAt: Date.now(),
        expiresAt: Date.now() + 60000
      };

      const res = await adapter.unlinkRemote(unlinkCap, {
        ...dummyContext,
        canonicalProjectRoot: tmpDir
      });

      expect(res.unlinked).toBe(true);

      // Assert linkage file was removed
      expect(fs.existsSync(linkageFile)).toBe(false);

      // Assert user files and directory were PRESERVED untouched!
      expect(fs.existsSync(supaDir)).toBe(true);
      expect(fs.existsSync(migrationFile)).toBe(true);
      expect(fs.existsSync(seedFile)).toBe(true);
      expect(fs.existsSync(configFile)).toBe(true);
      expect(fs.readFileSync(migrationFile, "utf8")).toBe("CREATE TABLE users (id serial primary key);");
    });

    it("refuses to delete unverified foreign linkage file", async () => {
      const adapter = new SupabaseSetupAdapter({ accessToken: "sbp_valid" });

      const supaDir = path.join(tmpDir, ".supabase");
      fs.mkdirSync(supaDir, { recursive: true });

      const linkageFile = path.join(supaDir, "project.json");
      // Foreign schema without providerId or schemaVersion
      fs.writeFileSync(linkageFile, JSON.stringify({ custom: "data" }));

      const unlinkCap: AuthorizedUnlinkCapability = {
        capabilityId: "unlink_2",
        sessionId: "sess_1",
        sessionNonce: "nonce_1",
        providerId: "supabase",
        canonicalProjectRoot: tmpDir,
        targetResourceId: "supabase:project:yxy",
        grantedAt: Date.now(),
        expiresAt: Date.now() + 60000
      };

      await expect(
        adapter.unlinkRemote(unlinkCap, {
          ...dummyContext,
          canonicalProjectRoot: tmpDir
        })
      ).rejects.toThrow(/UNLINK_OWNERSHIP_UNVERIFIED/);

      // File was NOT deleted
      expect(fs.existsSync(linkageFile)).toBe(true);
    });

    it("rejects symbolic links on unlinking", async () => {
      const adapter = new SupabaseSetupAdapter({ accessToken: "sbp_valid" });

      const supaDir = path.join(tmpDir, ".supabase");
      fs.mkdirSync(supaDir, { recursive: true });

      const realTarget = path.join(tmpDir, "real_target.json");
      fs.writeFileSync(realTarget, "{}");

      const linkPath = path.join(supaDir, "project.json");
      try {
        fs.symlinkSync(realTarget, linkPath);
      } catch {
        // Windows unprivileged symlink fallback; skip if OS disallows
        return;
      }

      const unlinkCap: AuthorizedUnlinkCapability = {
        capabilityId: "unlink_3",
        sessionId: "sess_1",
        sessionNonce: "nonce_1",
        providerId: "supabase",
        canonicalProjectRoot: tmpDir,
        targetResourceId: "supabase:project:symlink",
        grantedAt: Date.now(),
        expiresAt: Date.now() + 60000
      };

      await expect(
        adapter.unlinkRemote(unlinkCap, {
          ...dummyContext,
          canonicalProjectRoot: tmpDir
        })
      ).rejects.toThrow(/UNLINK_SYMLINK_REJECTED/);
    });

    it("rejects unlinking when .supabase directory itself is a symlink", async () => {
      const adapter = new SupabaseSetupAdapter({ accessToken: "sbp_valid" });

      const outsideDir = path.join(os.tmpdir(), "outside-supabase-dir");
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(
        path.join(outsideDir, "project.json"),
        JSON.stringify({ schemaVersion: "1.0", providerId: "supabase", projectId: "ext_proj" })
      );

      const linkDir = path.join(tmpDir, ".supabase");
      try {
        fs.symlinkSync(outsideDir, linkDir, "junction");
      } catch {
        return;
      }

      const unlinkCap: AuthorizedUnlinkCapability = {
        capabilityId: "unlink_4",
        sessionId: "sess_1",
        sessionNonce: "nonce_1",
        providerId: "supabase",
        canonicalProjectRoot: tmpDir,
        targetResourceId: "supabase:project:ext_proj",
        grantedAt: Date.now(),
        expiresAt: Date.now() + 60000
      };

      await expect(
        adapter.unlinkRemote(unlinkCap, {
          ...dummyContext,
          canonicalProjectRoot: tmpDir
        })
      ).rejects.toThrow(/UNLINK_SYMLINK_REJECTED/);

      try {
        fs.rmSync(outsideDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    });

    it("rejects unlinking when target linkage is a directory instead of a regular file", async () => {
      const adapter = new SupabaseSetupAdapter({ accessToken: "sbp_valid" });

      const supaDir = path.join(tmpDir, ".supabase");
      const fakeDirAsFile = path.join(supaDir, "project.json");
      fs.mkdirSync(fakeDirAsFile, { recursive: true });

      const unlinkCap: AuthorizedUnlinkCapability = {
        capabilityId: "unlink_5",
        sessionId: "sess_1",
        sessionNonce: "nonce_1",
        providerId: "supabase",
        canonicalProjectRoot: tmpDir,
        targetResourceId: "supabase:project:fake",
        grantedAt: Date.now(),
        expiresAt: Date.now() + 60000
      };

      await expect(
        adapter.unlinkRemote(unlinkCap, {
          ...dummyContext,
          canonicalProjectRoot: tmpDir
        })
      ).rejects.toThrow(/UNLINK_INVALID_TARGET/);
    });
  });

  // ==========================================================================
  // Suite 10: EphemeralSecretBroker Exact Capability Binding & Isolation
  // ==========================================================================
  describe("Suite 10: EphemeralSecretBroker Exact Capability Binding & Isolation", () => {
    it("enforces exact secret key binding for DATABASE_URL and DIRECT_URL", () => {
      const mutation: PlannedRemoteMutation = {
        id: "mut_keys_1",
        providerId: "supabase",
        operationKind: "create-database-project",
        targetResourceId: "supabase:project:p123:DATABASE_URL",
        description: "Provision",
        isDestructive: false
      };

      const sessionPlan = {
        planHash: "b".repeat(64),
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production" as const,
        localFiles: [],
        remoteMutations: [mutation]
      };

      const token = generatePlanApprovalToken({
        planHash: sessionPlan.planHash,
        canonicalProjectRoot: sessionPlan.canonicalProjectRoot,
        targetEnvironment: "production",
        affectedPaths: []
      });

      const session = ExecutionSession.initialize(sessionPlan, token);
      const capability = session.issueMutationCapability(mutation);

      // Register DATABASE_URL
      session.registerEphemeralSecret({
        mutationId: mutation.id,
        sourceServiceId: "supabase",
        targetServiceId: "app",
        secretKey: "DATABASE_URL",
        providerId: "supabase",
        targetResourceId: mutation.targetResourceId,
        operationKind: mutation.operationKind,
        secretValue: "postgres://user:pass@aws-0-us-east-1.pooler.supabase.com:6543/postgres"
      });

      // Claiming with mismatched key "DIRECT_URL" must be rejected!
      expect(() => {
        session.secretBroker.resolveSecretForMutation(mutation, capability, "DIRECT_URL");
      }).toThrow(/SECRET_KEY_MISMATCH/);

      // Claiming with correct key succeeds and returns value
      const secret = session.secretBroker.resolveSecretForMutation(mutation, capability, "DATABASE_URL");
      expect(secret).toContain("postgres://user:pass@aws-0-us-east-1.pooler.supabase.com:6543/postgres");

      // Single-use enforcement: re-claiming must be blocked as already consumed!
      expect(() => {
        session.secretBroker.resolveSecretForMutation(mutation, capability, "DATABASE_URL");
      }).toThrow(/SECRET_CLAIM_ALREADY_CONSUMED/);
    });

    it("rejects cross-mutation secret claim reuse", () => {
      const mutationA: PlannedRemoteMutation = {
        id: "mut_a",
        providerId: "supabase",
        operationKind: "create-database-project",
        targetResourceId: "supabase:project:pA:DATABASE_URL",
        description: "A",
        isDestructive: false
      };

      const mutationB: PlannedRemoteMutation = {
        id: "mut_b",
        providerId: "supabase",
        operationKind: "create-database-project",
        targetResourceId: "supabase:project:pA:DATABASE_URL",
        description: "B",
        isDestructive: false
      };

      const sessionPlan = {
        planHash: "c".repeat(64),
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production" as const,
        localFiles: [],
        remoteMutations: [mutationA, mutationB]
      };

      const token = generatePlanApprovalToken({
        planHash: sessionPlan.planHash,
        canonicalProjectRoot: sessionPlan.canonicalProjectRoot,
        targetEnvironment: "production",
        affectedPaths: []
      });

      const session = ExecutionSession.initialize(sessionPlan, token);
      const capB = session.issueMutationCapability(mutationB);

      // Register secret specifically for mutationA
      session.registerEphemeralSecret({
        mutationId: mutationA.id,
        sourceServiceId: "supabase",
        targetServiceId: "app",
        secretKey: "DATABASE_URL",
        providerId: "supabase",
        targetResourceId: mutationA.targetResourceId,
        operationKind: mutationA.operationKind,
        secretValue: "postgres://secret_a"
      });

      // Attempting to resolve with capability and mutation for mutationB must fail!
      expect(() => {
        session.secretBroker.resolveSecretForMutation(mutationB, capB, "DATABASE_URL");
      }).toThrow(/MUTATION_ID_MISMATCH/);
    });

    it("rejects cross-provider secret resolution", () => {
      const mutationSupa: PlannedRemoteMutation = {
        id: "mut_supa",
        providerId: "supabase",
        operationKind: "create-database-project",
        targetResourceId: "supabase:project:pX:DATABASE_URL",
        description: "Supa",
        isDestructive: false
      };

      const mutationNeon: PlannedRemoteMutation = {
        id: "mut_neon",
        providerId: "neon",
        operationKind: "create-database-project",
        targetResourceId: "supabase:project:pX:DATABASE_URL",
        description: "Neon",
        isDestructive: false
      };

      const sessionPlan = {
        planHash: "d".repeat(64),
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production" as const,
        localFiles: [],
        remoteMutations: [mutationSupa, mutationNeon]
      };

      const token = generatePlanApprovalToken({
        planHash: sessionPlan.planHash,
        canonicalProjectRoot: sessionPlan.canonicalProjectRoot,
        targetEnvironment: "production",
        affectedPaths: []
      });

      const session = ExecutionSession.initialize(sessionPlan, token);
      const capNeon = session.issueMutationCapability(mutationNeon);

      // Register secret for Supabase provider
      session.registerEphemeralSecret({
        mutationId: mutationSupa.id,
        sourceServiceId: "supabase",
        targetServiceId: "app",
        secretKey: "DATABASE_URL",
        providerId: "supabase",
        targetResourceId: mutationSupa.targetResourceId,
        operationKind: mutationSupa.operationKind,
        secretValue: "postgres://supa_secret"
      });

      // Neon attempting to claim Supabase secret must fail!
      expect(() => {
        session.secretBroker.resolveSecretForMutation(mutationNeon, capNeon, "DATABASE_URL");
      }).toThrow();
    });

    it("wipes broker secrets on session completion and rejects post-wipe resolution", () => {
      const mutation: PlannedRemoteMutation = {
        id: "mut_wipe_1",
        providerId: "supabase",
        operationKind: "create-database-project",
        targetResourceId: "supabase:project:pW:DATABASE_URL",
        description: "Wipe test",
        isDestructive: false
      };

      const sessionPlan = {
        planHash: "e".repeat(64),
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production" as const,
        localFiles: [],
        remoteMutations: [mutation]
      };

      const token = generatePlanApprovalToken({
        planHash: sessionPlan.planHash,
        canonicalProjectRoot: sessionPlan.canonicalProjectRoot,
        targetEnvironment: "production",
        affectedPaths: []
      });

      const session = ExecutionSession.initialize(sessionPlan, token);
      const capability = session.issueMutationCapability(mutation);

      session.registerEphemeralSecret({
        mutationId: mutation.id,
        sourceServiceId: "supabase",
        targetServiceId: "app",
        secretKey: "DATABASE_URL",
        providerId: "supabase",
        targetResourceId: mutation.targetResourceId,
        operationKind: mutation.operationKind,
        secretValue: "postgres://sensitive"
      });

      // Complete session wipes broker
      session.completeSession();
      expect(session.secretBroker.isWiped).toBe(true);

      // Subsequent resolve attempts must throw SECRET_BROKER_WIPED
      expect(() => {
        session.secretBroker.resolveSecretForMutation(mutation, capability, "DATABASE_URL");
      }).toThrow(/SECRET_BROKER_WIPED/);
    });
  });
});
