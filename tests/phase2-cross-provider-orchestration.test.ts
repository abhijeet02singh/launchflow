import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import {
  type MutationExecutionResult,
  type PlannedRemoteMutation,
  type SetupProviderAdapter
} from "@launchflow/core";
import {
  discoverOrchestratedServices,
  buildServiceDependencyGraph,
  assignServiceProviders,
  generateConsolidatedOrchestrationPlan,
  executeOrchestratedPlan,
  synthesizeOrchestrationIntelligence,
  generatePlanApprovalToken,
  ExecutionSession,
  clearKeyCacheForTesting
} from "@launchflow/setup-engine";
import { runCli } from "../apps/cli/src/index.js";

function createMockAdapter(
  id: string,
  displayName: string,
  overrides: {
    executeResult?: MutationExecutionResult;
    executeImpl?: (mutation: PlannedRemoteMutation) => Promise<MutationExecutionResult>;
  } = {}
): SetupProviderAdapter {
  return {
    id,
    displayName,
    category: id === "github" ? "source-control" : "hosting",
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
    executeApprovedMutation: async (mutation) => {
      if (overrides.executeImpl) {
        return overrides.executeImpl(mutation);
      }
      return overrides.executeResult ?? { success: true, resourceId: `res-${id}-${mutation.id}`, reconciliationNeeded: false };
    },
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

describe("LaunchFlow Milestone 2.4E — Cross-Provider Orchestration & Multi-Service Setup Coordination", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-orchestration-"));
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
  // Suite 1: Multi-Service Discovery & Identity Isolation
  // ==========================================================================
  describe("Suite 1: Multi-Service Discovery & Identity Isolation", () => {
    it("discovers frontend, backend, worker, database, and source control with distinct identities", () => {
      // 1. .git/config
      const gitDir = path.join(tmpDir, ".git");
      fs.mkdirSync(gitDir, { recursive: true });
      fs.writeFileSync(path.join(gitDir, "config"), "[remote \"origin\"]\nurl = https://github.com/org/mono-repo.git\n");

      // 2. apps/web (Frontend)
      const webDir = path.join(tmpDir, "apps/web");
      fs.mkdirSync(webDir, { recursive: true });
      fs.writeFileSync(
        path.join(webDir, "package.json"),
        JSON.stringify({
          name: "web-frontend",
          scripts: { build: "next build", start: "next start" },
          dependencies: { next: "^14.2.0", react: "^18.3.0" }
        })
      );
      fs.writeFileSync(path.join(webDir, ".env.example"), "NEXT_PUBLIC_API_URL=\n");

      // 3. apps/api (Backend API)
      const apiDir = path.join(tmpDir, "apps/api");
      fs.mkdirSync(apiDir, { recursive: true });
      fs.writeFileSync(
        path.join(apiDir, "package.json"),
        JSON.stringify({
          name: "core-api",
          scripts: { build: "tsc", start: "node dist/index.js" },
          dependencies: { express: "^4.19.2", "@prisma/client": "^5.14.0" }
        })
      );
      fs.writeFileSync(path.join(apiDir, ".env.example"), "DATABASE_URL=\nPORT=3000\n");

      // 4. apps/worker (Background Worker)
      const workerDir = path.join(tmpDir, "apps/worker");
      fs.mkdirSync(workerDir, { recursive: true });
      fs.writeFileSync(
        path.join(workerDir, "package.json"),
        JSON.stringify({
          name: "queue-worker",
          scripts: { start: "node worker.js" },
          dependencies: { bullmq: "^5.8.0", ioredis: "^5.4.1" }
        })
      );
      fs.writeFileSync(path.join(workerDir, ".env.example"), "REDIS_URL=\n");

      const services = discoverOrchestratedServices(tmpDir);

      // Verify each service retained its own identity and was not merged
      expect(services.length).toBeGreaterThanOrEqual(4);

      const github = services.find((s) => s.id === "github")!;
      expect(github).toBeDefined();
      expect(github.serviceType).toBe("source-control");
      expect(github.existingLinkage.hasExistingLinkage).toBe(true);

      const web = services.find((s) => s.name.includes("web") || s.rootDirectory === "apps/web")!;
      expect(web).toBeDefined();
      expect(web.serviceType).toBe("frontend");
      expect(web.environmentRequirements).toContain("NEXT_PUBLIC_API_URL");

      const api = services.find((s) => s.name.includes("api") || s.rootDirectory === "apps/api")!;
      expect(api).toBeDefined();
      expect(api.serviceType).toBe("backend");
      expect(api.environmentRequirements).toContain("DATABASE_URL");

      const worker = services.find((s) => s.name.includes("worker") || s.rootDirectory === "apps/worker")!;
      expect(worker).toBeDefined();
      expect(worker.environmentRequirements).toContain("REDIS_URL");
    });
  });

  // ==========================================================================
  // Suite 2: Evidence-Based Dependency Graph Construction
  // ==========================================================================
  describe("Suite 2: Evidence-Based Dependency Graph Construction", () => {
    it("constructs evidence-based dependencies and explains rationale", () => {
      const services = [
        {
          id: "github",
          name: "GitHub Repository",
          serviceType: "source-control" as const,
          rootDirectory: ".",
          framework: "git",
          runtime: "static",
          buildCommand: null,
          startCommand: null,
          outputDirectory: null,
          port: null,
          healthCheckPath: null,
          environmentRequirements: [],
          existingLinkage: { hasExistingLinkage: true },
          warnings: []
        },
        {
          id: "postgres",
          name: "PostgreSQL Database",
          serviceType: "database" as const,
          rootDirectory: "db",
          framework: "postgresql",
          runtime: "database",
          buildCommand: null,
          startCommand: null,
          outputDirectory: null,
          port: null,
          healthCheckPath: null,
          environmentRequirements: ["POSTGRES_USER"],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        },
        {
          id: "api",
          name: "Backend API",
          serviceType: "backend" as const,
          rootDirectory: "apps/api",
          framework: "express",
          runtime: "nodejs",
          buildCommand: "tsc",
          startCommand: "node dist/server.js",
          outputDirectory: null,
          port: 3000,
          healthCheckPath: "/health",
          environmentRequirements: ["DATABASE_URL"],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        },
        {
          id: "web",
          name: "Web Frontend",
          serviceType: "frontend" as const,
          rootDirectory: "apps/web",
          framework: "nextjs",
          runtime: "nodejs",
          buildCommand: "next build",
          startCommand: null,
          outputDirectory: ".next",
          port: null,
          healthCheckPath: null,
          environmentRequirements: ["NEXT_PUBLIC_API_URL"],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        }
      ];

      const graph = buildServiceDependencyGraph(services);

      expect(graph.hasCycles).toBe(false);
      expect(graph.isResolvable).toBe(true);

      // Verify edges:
      // web -> api (via NEXT_PUBLIC_API_URL)
      const webToApi = graph.edges.find((e) => e.fromServiceId === "web" && e.toServiceId === "api");
      expect(webToApi).toBeDefined();
      expect(webToApi?.kind).toBe("env-var-reference");
      expect(webToApi?.reason).toContain("NEXT_PUBLIC_API_URL");

      // api -> postgres (via DATABASE_URL)
      const apiToDb = graph.edges.find((e) => e.fromServiceId === "api" && e.toServiceId === "postgres");
      expect(apiToDb).toBeDefined();
      expect(apiToDb?.kind).toBe("database-link");

      // web -> github, api -> github (source control)
      expect(graph.edges.some((e) => e.fromServiceId === "web" && e.toServiceId === "github")).toBe(true);
      expect(graph.edges.some((e) => e.fromServiceId === "api" && e.toServiceId === "github")).toBe(true);
    });

    it("detects dependency cycles without silent arbitrary resolution", () => {
      const services = [
        {
          id: "service-a",
          name: "Service A",
          serviceType: "backend" as const,
          rootDirectory: "apps/a",
          framework: "express",
          runtime: "nodejs",
          buildCommand: null,
          startCommand: "node a.js",
          outputDirectory: null,
          port: 3001,
          healthCheckPath: null,
          environmentRequirements: ["SERVICE_B_API_URL"],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        },
        {
          id: "service-b",
          name: "Service B",
          serviceType: "backend" as const,
          rootDirectory: "apps/b",
          framework: "express",
          runtime: "nodejs",
          buildCommand: null,
          startCommand: "node b.js",
          outputDirectory: null,
          port: 3002,
          healthCheckPath: null,
          environmentRequirements: ["SERVICE_A_API_URL"],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        }
      ];

      // Add explicit bidirectional edges to simulate a circular dependency
      const graph = buildServiceDependencyGraph(services, [], {
        explicitDependencies: [
          {
            fromServiceId: "service-a",
            toServiceId: "service-b",
            reason: "A calls B",
            kind: "env-var-reference",
            isKnown: true
          },
          {
            fromServiceId: "service-b",
            toServiceId: "service-a",
            reason: "B calls A",
            kind: "env-var-reference",
            isKnown: true
          }
        ]
      });

      expect(graph.hasCycles).toBe(true);
      expect(graph.isResolvable).toBe(false);
      expect(graph.cycles.length).toBeGreaterThan(0);
      expect(graph.executionOrder).toEqual([]);
    });

    it("surfaces missing dependencies when an environment requirement is unresolvable", () => {
      const services = [
        {
          id: "web",
          name: "Web Frontend",
          serviceType: "frontend" as const,
          rootDirectory: "apps/web",
          framework: "vite",
          runtime: "static",
          buildCommand: "vite build",
          startCommand: null,
          outputDirectory: "dist",
          port: null,
          healthCheckPath: null,
          environmentRequirements: ["VITE_UNKNOWN_BACKEND_API_URL", "UNCONFIGURED_DATABASE_URL"],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        }
      ];

      const graph = buildServiceDependencyGraph(services);
      expect(graph.missingDependencies.length).toBeGreaterThanOrEqual(2);
      expect(graph.missingDependencies.some((m) => m.missingTarget.includes("API_URL"))).toBe(true);
      expect(graph.missingDependencies.some((m) => m.missingTarget.includes("DATABASE_URL"))).toBe(true);
    });

    // ------------------------------------------------------------------------
    // Audit 2: Verification of All 7 Dependency Edge Cases
    // ------------------------------------------------------------------------

    it("Audit 2.1: maps internal backend URL to single backend service", () => {
      const services = [
        {
          id: "api",
          name: "Internal API",
          serviceType: "backend" as const,
          rootDirectory: "apps/api",
          framework: "express",
          runtime: "nodejs",
          buildCommand: null,
          startCommand: "node server.js",
          outputDirectory: null,
          port: 3000,
          healthCheckPath: null,
          environmentRequirements: [],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        },
        {
          id: "web",
          name: "Web Frontend",
          serviceType: "frontend" as const,
          rootDirectory: "apps/web",
          framework: "nextjs",
          runtime: "nodejs",
          buildCommand: "next build",
          startCommand: null,
          outputDirectory: null,
          port: null,
          healthCheckPath: null,
          environmentRequirements: ["NEXT_PUBLIC_API_URL"],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        }
      ];

      const graph = buildServiceDependencyGraph(services);
      expect(graph.edges).toHaveLength(1);
      expect(graph.edges[0]?.fromServiceId).toBe("web");
      expect(graph.edges[0]?.toServiceId).toBe("api");
      expect(graph.edges[0]?.kind).toBe("env-var-reference");
    });

    it("Audit 2.2: distinguishes external third-party API URLs without inventing dependencies", () => {
      const services = [
        {
          id: "api",
          name: "Backend Service",
          serviceType: "backend" as const,
          rootDirectory: "apps/api",
          framework: "express",
          runtime: "nodejs",
          buildCommand: null,
          startCommand: "node server.js",
          outputDirectory: null,
          port: 3000,
          healthCheckPath: null,
          environmentRequirements: [],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        },
        {
          id: "web",
          name: "Web Frontend",
          serviceType: "frontend" as const,
          rootDirectory: "apps/web",
          framework: "nextjs",
          runtime: "nodejs",
          buildCommand: "next build",
          startCommand: null,
          outputDirectory: null,
          port: null,
          healthCheckPath: null,
          environmentRequirements: [
            "STRIPE_API_URL",
            "GITHUB_API_URL",
            "OPENAI_API_KEY",
            "TWILIO_API_URL",
            "AUTH0_DOMAIN"
          ],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        }
      ];

      const graph = buildServiceDependencyGraph(services);
      // Zero internal edges should be created for third-party external integrations
      expect(graph.edges.filter((e) => e.kind === "env-var-reference")).toHaveLength(0);
      expect(graph.missingDependencies).toHaveLength(0);
    });

    it("Audit 2.3: reports unmatched internal API URL as missing dependency", () => {
      const services = [
        {
          id: "web",
          name: "Web Frontend",
          serviceType: "frontend" as const,
          rootDirectory: "apps/web",
          framework: "nextjs",
          runtime: "nodejs",
          buildCommand: "next build",
          startCommand: null,
          outputDirectory: null,
          port: null,
          healthCheckPath: null,
          environmentRequirements: ["INVENTORY_SERVICE_API_URL"],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        }
      ];

      const graph = buildServiceDependencyGraph(services);
      expect(graph.edges).toHaveLength(0);
      expect(graph.missingDependencies).toHaveLength(1);
      expect(graph.missingDependencies[0]?.missingTarget).toBe("INVENTORY_SERVICE_API_URL");
      expect(graph.missingDependencies[0]?.reason).toContain("no matching backend service was found");
    });

    it("Audit 2.4: maps database URL only when supported by actual detected database evidence", () => {
      const services = [
        {
          id: "api",
          name: "Backend API",
          serviceType: "backend" as const,
          rootDirectory: "apps/api",
          framework: "express",
          runtime: "nodejs",
          buildCommand: null,
          startCommand: "node server.js",
          outputDirectory: null,
          port: 3000,
          healthCheckPath: null,
          environmentRequirements: ["DATABASE_URL", "REDIS_URL"],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        },
        {
          id: "pg-db",
          name: "PostgreSQL Database",
          serviceType: "database" as const,
          rootDirectory: "db",
          framework: "postgresql",
          runtime: "database",
          buildCommand: null,
          startCommand: null,
          outputDirectory: null,
          port: null,
          healthCheckPath: null,
          environmentRequirements: [],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        },
        {
          id: "redis-db",
          name: "Redis Cache",
          serviceType: "database" as const,
          rootDirectory: "redis",
          framework: "redis",
          runtime: "database",
          buildCommand: null,
          startCommand: null,
          outputDirectory: null,
          port: null,
          healthCheckPath: null,
          environmentRequirements: [],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        }
      ];

      const graph = buildServiceDependencyGraph(services);
      const dbEdges = graph.edges.filter((e) => e.kind === "database-link");
      expect(dbEdges).toHaveLength(2);

      const toPg = dbEdges.find((e) => e.toServiceId === "pg-db");
      const toRedis = dbEdges.find((e) => e.toServiceId === "redis-db");

      expect(toPg).toBeDefined();
      expect(toRedis).toBeDefined();
    });

    it("Audit 2.5: reports database URL without detected database as missing dependency", () => {
      const services = [
        {
          id: "api",
          name: "Backend API",
          serviceType: "backend" as const,
          rootDirectory: "apps/api",
          framework: "express",
          runtime: "nodejs",
          buildCommand: null,
          startCommand: "node server.js",
          outputDirectory: null,
          port: 3000,
          healthCheckPath: null,
          environmentRequirements: ["DATABASE_URL", "REDIS_URL"],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        }
      ];

      const graph = buildServiceDependencyGraph(services); // No database components!
      expect(graph.edges).toHaveLength(0);
      expect(graph.missingDependencies.length).toBeGreaterThanOrEqual(2);
      expect(graph.missingDependencies.some((m) => m.missingTarget === "DATABASE_URL")).toBe(true);
      expect(graph.missingDependencies.some((m) => m.missingTarget === "REDIS_URL")).toBe(true);
    });

    it("Audit 2.6: flags ambiguous backend reference when multiple backends exist without specific match", () => {
      const services = [
        {
          id: "billing-api",
          name: "Billing API",
          serviceType: "backend" as const,
          rootDirectory: "apps/billing",
          framework: "express",
          runtime: "nodejs",
          buildCommand: null,
          startCommand: "node server.js",
          outputDirectory: null,
          port: 3001,
          healthCheckPath: null,
          environmentRequirements: [],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        },
        {
          id: "users-api",
          name: "Users API",
          serviceType: "backend" as const,
          rootDirectory: "apps/users",
          framework: "express",
          runtime: "nodejs",
          buildCommand: null,
          startCommand: "node server.js",
          outputDirectory: null,
          port: 3002,
          healthCheckPath: null,
          environmentRequirements: [],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        },
        {
          id: "web",
          name: "Web Frontend",
          serviceType: "frontend" as const,
          rootDirectory: "apps/web",
          framework: "nextjs",
          runtime: "nodejs",
          buildCommand: "next build",
          startCommand: null,
          outputDirectory: null,
          port: null,
          healthCheckPath: null,
          // Generic API_URL does not match billing-api or users-api explicitly
          environmentRequirements: ["API_URL"],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        }
      ];

      const graph = buildServiceDependencyGraph(services);
      // Ambiguous: must not arbitrarily guess billing-api or users-api
      expect(graph.edges).toHaveLength(0);
      expect(graph.missingDependencies).toHaveLength(1);
      expect(graph.missingDependencies[0]?.reason).toContain("ambiguous because multiple backend services exist");
    });

    it("Audit 2.7: detects dependency cycle and blocks execution ordering", () => {
      const services = [
        {
          id: "svc-x",
          name: "Service X",
          serviceType: "backend" as const,
          rootDirectory: "apps/x",
          framework: "express",
          runtime: "nodejs",
          buildCommand: null,
          startCommand: "node x.js",
          outputDirectory: null,
          port: 4001,
          healthCheckPath: null,
          environmentRequirements: [],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        },
        {
          id: "svc-y",
          name: "Service Y",
          serviceType: "backend" as const,
          rootDirectory: "apps/y",
          framework: "express",
          runtime: "nodejs",
          buildCommand: null,
          startCommand: "node y.js",
          outputDirectory: null,
          port: 4002,
          healthCheckPath: null,
          environmentRequirements: [],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        }
      ];

      const graph = buildServiceDependencyGraph(services, [], {
        explicitDependencies: [
          { fromServiceId: "svc-x", toServiceId: "svc-y", reason: "X -> Y", kind: "env-var-reference", isKnown: true },
          { fromServiceId: "svc-y", toServiceId: "svc-x", reason: "Y -> X", kind: "env-var-reference", isKnown: true }
        ]
      });

      expect(graph.hasCycles).toBe(true);
      expect(graph.isResolvable).toBe(false);
      expect(graph.executionOrder).toEqual([]);
      expect(graph.cycles[0]).toContain("svc-x");
      expect(graph.cycles[0]).toContain("svc-y");
    });
  });

  // ==========================================================================
  // Suite 3: Deterministic Topological Execution Ordering
  // ==========================================================================
  describe("Suite 3: Deterministic Topological Execution Ordering", () => {
    it("produces deterministic topological execution order where prerequisites precede dependents", () => {
      const services = [
        {
          id: "web",
          name: "Web App",
          serviceType: "frontend" as const,
          rootDirectory: "apps/web",
          framework: "react",
          runtime: "nodejs",
          buildCommand: "vite build",
          startCommand: null,
          outputDirectory: "dist",
          port: null,
          healthCheckPath: null,
          environmentRequirements: ["API_URL"],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        },
        {
          id: "api",
          name: "Backend API",
          serviceType: "backend" as const,
          rootDirectory: "apps/api",
          framework: "fastify",
          runtime: "nodejs",
          buildCommand: "tsc",
          startCommand: "node dist/index.js",
          outputDirectory: null,
          port: 4000,
          healthCheckPath: null,
          environmentRequirements: ["DATABASE_URL"],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        },
        {
          id: "db",
          name: "PostgreSQL DB",
          serviceType: "database" as const,
          rootDirectory: "db",
          framework: "postgresql",
          runtime: "database",
          buildCommand: null,
          startCommand: null,
          outputDirectory: null,
          port: null,
          healthCheckPath: null,
          environmentRequirements: [],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        },
        {
          id: "github",
          name: "GitHub",
          serviceType: "source-control" as const,
          rootDirectory: ".",
          framework: "git",
          runtime: "static",
          buildCommand: null,
          startCommand: null,
          outputDirectory: null,
          port: null,
          healthCheckPath: null,
          environmentRequirements: [],
          existingLinkage: { hasExistingLinkage: true },
          warnings: []
        }
      ];

      const graph = buildServiceDependencyGraph(services);
      expect(graph.isResolvable).toBe(true);

      const order = graph.executionOrder;
      expect(order).toHaveLength(4);

      // Verify prerequisite order:
      // github and db have in-degree 0 (no prerequisites)
      // api depends on db and github -> must appear AFTER db and github
      // web depends on api and github -> must appear AFTER api
      const indexOfGithub = order.indexOf("github");
      const indexOfDb = order.indexOf("db");
      const indexOfApi = order.indexOf("api");
      const indexOfWeb = order.indexOf("web");

      expect(indexOfGithub).toBeLessThan(indexOfApi);
      expect(indexOfDb).toBeLessThan(indexOfApi);
      expect(indexOfApi).toBeLessThan(indexOfWeb);
    });
  });

  // ==========================================================================
  // Suite 4: Provider Assignment & Compatibility Validation
  // ==========================================================================
  describe("Suite 4: Provider Assignment & Compatibility Validation", () => {
    it("rejects invalid assignment of persistent backend server to static frontend host", () => {
      const services = [
        {
          id: "express-api",
          name: "Express API",
          serviceType: "backend" as const,
          rootDirectory: "apps/api",
          framework: "express",
          runtime: "nodejs",
          buildCommand: null,
          startCommand: "node index.js",
          outputDirectory: null,
          port: 3000,
          healthCheckPath: null,
          environmentRequirements: [],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        }
      ];

      const vercelAttempt = assignServiceProviders(services, {
        customAssignments: { "express-api": "vercel" }
      });
      expect(vercelAttempt[0]?.isCompatible).toBe(false);
      expect(vercelAttempt[0]?.rejectionReason).toContain("does not support long-running persistent backend processes");

      const netlifyAttempt = assignServiceProviders(services, {
        customAssignments: { "express-api": "netlify" }
      });
      expect(netlifyAttempt[0]?.isCompatible).toBe(false);
      expect(netlifyAttempt[0]?.rejectionReason).toContain("does not support long-running persistent backend processes");

      const railwayAttempt = assignServiceProviders(services, {
        customAssignments: { "express-api": "railway" }
      });
      expect(railwayAttempt[0]?.isCompatible).toBe(true);

      const renderAttempt = assignServiceProviders(services, {
        customAssignments: { "express-api": "render" }
      });
      expect(renderAttempt[0]?.isCompatible).toBe(true);
    });

    it("Audit 3: rejects native mobile frameworks on web/backend cloud hosting providers", () => {
      const mobileServices = [
        {
          id: "android-app",
          name: "Android Mobile App",
          serviceType: "frontend" as const,
          rootDirectory: "apps/android",
          framework: "android-gradle",
          runtime: "java",
          buildCommand: "./gradlew assembleRelease",
          startCommand: null,
          outputDirectory: "build/outputs/apk",
          port: null,
          healthCheckPath: null,
          environmentRequirements: [],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        }
      ];

      const vercelAttempt = assignServiceProviders(mobileServices, {
        customAssignments: { "android-app": "vercel" }
      });
      expect(vercelAttempt[0]?.isCompatible).toBe(false);
      expect(vercelAttempt[0]?.rejectionReason).toContain("does not host native mobile applications");

      const railwayAttempt = assignServiceProviders(mobileServices, {
        customAssignments: { "android-app": "railway" }
      });
      expect(railwayAttempt[0]?.isCompatible).toBe(false);
      expect(railwayAttempt[0]?.rejectionReason).toContain("does not host native mobile applications");
    });

    it("strictly preserves existing provider linkage without silent provider switching", () => {
      const services = [
        {
          id: "linked-web",
          name: "Linked Web",
          serviceType: "frontend" as const,
          rootDirectory: "apps/web",
          framework: "nextjs",
          runtime: "nodejs",
          buildCommand: "next build",
          startCommand: null,
          outputDirectory: null,
          port: null,
          healthCheckPath: null,
          environmentRequirements: [],
          existingLinkage: {
            hasExistingLinkage: true,
            providerId: "vercel",
            resourceId: "prj_existing_123"
          },
          warnings: []
        },
        {
          id: "linked-api",
          name: "Linked API",
          serviceType: "backend" as const,
          rootDirectory: "apps/api",
          framework: "express",
          runtime: "nodejs",
          buildCommand: null,
          startCommand: "node index.js",
          outputDirectory: null,
          port: 3000,
          healthCheckPath: null,
          environmentRequirements: [],
          existingLinkage: {
            hasExistingLinkage: true,
            providerId: "railway",
            resourceId: "srv_railway_999"
          },
          warnings: []
        }
      ];

      const assignments = assignServiceProviders(services);
      const webAssigned = assignments.find((a) => a.serviceId === "linked-web")!;
      const apiAssigned = assignments.find((a) => a.serviceId === "linked-api")!;

      expect(webAssigned.providerId).toBe("vercel");
      expect(webAssigned.isExistingLinkage).toBe(true);

      expect(apiAssigned.providerId).toBe("railway");
      expect(apiAssigned.isExistingLinkage).toBe(true);
    });
  });

  // ==========================================================================
  // Suite 5: Consolidated Project Orchestration Plan
  // ==========================================================================
  describe("Suite 5: Consolidated Project Orchestration Plan", () => {
    it("generates immutable plan with cryptographic planHash and explicit approvals", () => {
      const services = [
        {
          id: "web",
          name: "Next.js Web",
          serviceType: "frontend" as const,
          rootDirectory: "apps/web",
          framework: "nextjs",
          runtime: "nodejs",
          buildCommand: "next build",
          startCommand: null,
          outputDirectory: ".next",
          port: null,
          healthCheckPath: null,
          environmentRequirements: ["API_URL"],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        },
        {
          id: "api",
          name: "Express API",
          serviceType: "backend" as const,
          rootDirectory: "apps/api",
          framework: "express",
          runtime: "nodejs",
          buildCommand: "tsc",
          startCommand: "node dist/server.js",
          outputDirectory: null,
          port: 3000,
          healthCheckPath: "/health",
          environmentRequirements: ["DATABASE_URL"],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        }
      ];

      const graph = buildServiceDependencyGraph(services);
      const plan = generateConsolidatedOrchestrationPlan(tmpDir, services, graph, {
        customAssignments: { web: "vercel", api: "railway" }
      });

      expect(plan.planHash).toBeDefined();
      expect(plan.planHash).toHaveLength(64); // SHA-256
      expect(plan.services).toHaveLength(2);
      expect(plan.requiresUserApproval).toBe(true);

      const webPlan = plan.services.find((s) => s.serviceId === "web")!;
      expect(webPlan.selectedProvider).toBe("vercel");
      expect(webPlan.localFileChanges.some((f) => f.relativePath.includes(".vercel"))).toBe(true);
      expect(webPlan.requiredApprovals).toContain("approve-service-setup:web:vercel");

      const apiPlan = plan.services.find((s) => s.serviceId === "api")!;
      expect(apiPlan.selectedProvider).toBe("railway");
      expect(apiPlan.localFileChanges.some((f) => f.relativePath.includes(".railway"))).toBe(true);
      expect(apiPlan.requiredApprovals).toContain("approve-service-setup:api:railway");
    });

    it("Audit 1: Render service plan requires explicit planTierSelection and refuses silent defaults", () => {
      const services = [
        {
          id: "api",
          name: "Express API",
          serviceType: "backend" as const,
          rootDirectory: "apps/api",
          framework: "express",
          runtime: "nodejs",
          buildCommand: "npm run build",
          startCommand: "npm start",
          outputDirectory: null,
          port: 3000,
          healthCheckPath: "/health",
          environmentRequirements: [],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        }
      ];

      const graph = buildServiceDependencyGraph(services);

      // 1. Without plan tier selection: status is "requires-user-input"
      const unselectedPlan = generateConsolidatedOrchestrationPlan(tmpDir, services, graph, {
        customAssignments: { api: "render" }
      });
      const apiUnselected = unselectedPlan.services.find((s) => s.serviceId === "api")!;
      expect(apiUnselected.status).toBe("requires-user-input");
      expect(apiUnselected.failureReason).toContain("[PLAN_SELECTION_REQUIRED]");
      expect(unselectedPlan.userDecisionsRequired.some((d) => d.includes("Explicit plan selection") && d.includes("Render service"))).toBe(true);
      expect(apiUnselected.warnings.some((w) => w.includes("[PLAN_SELECTION_REQUIRED]"))).toBe(true);
      expect(apiUnselected.remoteMutations).toHaveLength(0); // No speculative mutations emitted

      // 2. With explicit plan tier selection: status is "ready"
      const selectedPlan = generateConsolidatedOrchestrationPlan(tmpDir, services, graph, {
        customAssignments: { api: "render" },
        planTierSelections: { api: "starter" }
      });
      const apiSelected = selectedPlan.services.find((s) => s.serviceId === "api")!;
      expect(apiSelected.status).toBe("ready");
      expect(apiSelected.failureReason).toBeUndefined();
      expect(apiSelected.remoteMutations.length).toBeGreaterThan(0);
      expect(apiSelected.remoteMutations[0]?.targetResourceId).toContain("starter");
    });
  });

  // ==========================================================================
  // Suite 6: Dependency-Aware Execution Coordination
  // ==========================================================================
  describe("Suite 6: Dependency-Aware Execution Coordination", () => {
    it("executes multi-service mutations in dependency order using ExecutionSession", async () => {
      const services = [
        {
          id: "db",
          name: "Database",
          serviceType: "database" as const,
          rootDirectory: "db",
          framework: "postgresql",
          runtime: "database",
          buildCommand: null,
          startCommand: null,
          outputDirectory: null,
          port: null,
          healthCheckPath: null,
          environmentRequirements: [],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        },
        {
          id: "api",
          name: "Backend API",
          serviceType: "backend" as const,
          rootDirectory: "apps/api",
          framework: "express",
          runtime: "nodejs",
          buildCommand: null,
          startCommand: "node server.js",
          outputDirectory: null,
          port: 3000,
          healthCheckPath: null,
          environmentRequirements: ["DATABASE_URL"],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        }
      ];

      const graph = buildServiceDependencyGraph(services);
      const plan = generateConsolidatedOrchestrationPlan(tmpDir, services, graph, {
        customAssignments: { api: "railway" }
      });

      const allRemoteMutations = plan.services.flatMap((s) => s.remoteMutations);
      const allLocalFiles = plan.services.flatMap((s) => s.localFileChanges);

      // Create valid SessionPlan & token
      const sessionPlan = {
        planHash: plan.planHash,
        canonicalProjectRoot: plan.projectRoot,
        targetEnvironment: "production" as const,
        localFiles: allLocalFiles,
        remoteMutations: allRemoteMutations
      };

      const token = generatePlanApprovalToken({
        planHash: plan.planHash,
        canonicalProjectRoot: plan.projectRoot,
        targetEnvironment: "production",
        affectedPaths: allLocalFiles.map((f) => f.relativePath)
      });

      const session = ExecutionSession.initialize(sessionPlan, token);

      const mockRailway = createMockAdapter("railway", "Railway");
      const result = await executeOrchestratedPlan(plan, {
        session,
        adapters: { railway: mockRailway }
      });

      expect(result.status).toBe("completed");
      expect(result.serviceResults["api"]?.status).toBe("completed");
      expect(result.journal.length).toBeGreaterThan(0);
    });

    it("blocks dependent service execution when prerequisite service fails", async () => {
      const services = [
        {
          id: "api",
          name: "Backend API",
          serviceType: "backend" as const,
          rootDirectory: "apps/api",
          framework: "express",
          runtime: "nodejs",
          buildCommand: null,
          startCommand: "node server.js",
          outputDirectory: null,
          port: 3000,
          healthCheckPath: null,
          environmentRequirements: [],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        },
        {
          id: "web",
          name: "Web Frontend",
          serviceType: "frontend" as const,
          rootDirectory: "apps/web",
          framework: "nextjs",
          runtime: "nodejs",
          buildCommand: "next build",
          startCommand: null,
          outputDirectory: ".next",
          port: null,
          healthCheckPath: null,
          environmentRequirements: ["API_URL"],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        }
      ];

      const graph = buildServiceDependencyGraph(services);
      const plan = generateConsolidatedOrchestrationPlan(tmpDir, services, graph, {
        customAssignments: { api: "railway", web: "vercel" }
      });

      const allRemoteMutations = plan.services.flatMap((s) => s.remoteMutations);
      const allLocalFiles = plan.services.flatMap((s) => s.localFileChanges);

      const sessionPlan = {
        planHash: plan.planHash,
        canonicalProjectRoot: plan.projectRoot,
        targetEnvironment: "production" as const,
        localFiles: allLocalFiles,
        remoteMutations: allRemoteMutations
      };

      const token = generatePlanApprovalToken({
        planHash: plan.planHash,
        canonicalProjectRoot: plan.projectRoot,
        targetEnvironment: "production",
        affectedPaths: allLocalFiles.map((f) => f.relativePath)
      });

      const session = ExecutionSession.initialize(sessionPlan, token);

      // Mock Railway adapter to fail
      const failingRailway = createMockAdapter("railway", "Railway", {
        executeResult: {
          success: false,
          error: "Railway service creation quota exceeded.",
          reconciliationNeeded: false
        }
      });
      const mockVercel = createMockAdapter("vercel", "Vercel");

      const result = await executeOrchestratedPlan(plan, {
        session,
        adapters: { railway: failingRailway, vercel: mockVercel }
      });

      // API failed
      expect(result.serviceResults["api"]?.status).toBe("failed");
      expect(result.serviceResults["api"]?.failureReason).toContain("Railway service creation quota exceeded");

      // Web was blocked because API failed! Web mutations were NOT executed!
      expect(result.serviceResults["web"]?.status).toBe("blocked");
      expect(result.serviceResults["web"]?.failureReason).toContain("prerequisite service \"api\" failed");
      expect(result.serviceResults["web"]?.executedMutations).toHaveLength(0);
    });

    it("Audit 4.1: ExecutionSession rejects an already-consumed plan approval token", () => {
      const services = [
        {
          id: "api",
          name: "Backend API",
          serviceType: "backend" as const,
          rootDirectory: "apps/api",
          framework: "express",
          runtime: "nodejs",
          buildCommand: null,
          startCommand: "node server.js",
          outputDirectory: null,
          port: 3000,
          healthCheckPath: null,
          environmentRequirements: [],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        }
      ];

      const graph = buildServiceDependencyGraph(services);
      const plan = generateConsolidatedOrchestrationPlan(tmpDir, services, graph, {
        customAssignments: { api: "railway" }
      });

      const sessionPlan = {
        planHash: plan.planHash,
        canonicalProjectRoot: plan.projectRoot,
        targetEnvironment: "production" as const,
        localFiles: [],
        remoteMutations: []
      };

      const token = generatePlanApprovalToken({
        planHash: plan.planHash,
        canonicalProjectRoot: plan.projectRoot,
        targetEnvironment: "production",
        affectedPaths: []
      });

      // First initialization succeeds and consumes the token
      const session1 = ExecutionSession.initialize(sessionPlan, token);
      expect(session1).toBeDefined();

      // Second initialization with the SAME token must fail immediately
      expect(() => ExecutionSession.initialize(sessionPlan, token)).toThrow(/already been consumed|APPROVAL_TOKEN_ALREADY_CONSUMED/);
    });

    it("Audit 4.2: ExecutionSession rejects capability claimed for a different service ID", () => {
      const services = [
        {
          id: "service-a",
          name: "Service A",
          serviceType: "backend" as const,
          rootDirectory: "apps/a",
          framework: "express",
          runtime: "nodejs",
          buildCommand: null,
          startCommand: "node a.js",
          outputDirectory: null,
          port: 3001,
          healthCheckPath: null,
          environmentRequirements: [],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        },
        {
          id: "service-b",
          name: "Service B",
          serviceType: "backend" as const,
          rootDirectory: "apps/b",
          framework: "express",
          runtime: "nodejs",
          buildCommand: null,
          startCommand: "node b.js",
          outputDirectory: null,
          port: 3002,
          healthCheckPath: null,
          environmentRequirements: [],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        }
      ];

      const graph = buildServiceDependencyGraph(services);
      const plan = generateConsolidatedOrchestrationPlan(tmpDir, services, graph, {
        customAssignments: { "service-a": "railway", "service-b": "railway" }
      });

      const allRemoteMutations = plan.services.flatMap((s) => s.remoteMutations);
      const sessionPlan = {
        planHash: plan.planHash,
        canonicalProjectRoot: plan.projectRoot,
        targetEnvironment: "production" as const,
        localFiles: [],
        remoteMutations: allRemoteMutations
      };

      const token = generatePlanApprovalToken({
        planHash: plan.planHash,
        canonicalProjectRoot: plan.projectRoot,
        targetEnvironment: "production",
        affectedPaths: []
      });

      const session = ExecutionSession.initialize(sessionPlan, token);

      // Mutation for service-a vs mutation for service-b
      const mutationA = allRemoteMutations.find((m) => m.targetResourceId.includes("service-a"))!;
      const mutationB = allRemoteMutations.find((m) => m.targetResourceId.includes("service-b"))!;
      expect(mutationA).toBeDefined();
      expect(mutationB).toBeDefined();

      // Issue capability specifically scoped for mutation A
      const capA = session.issueMutationCapability(mutationA);

      // If someone tries to forge or repurpose capA for mutation B, the signature or registry mismatch rejects it
      const forgedCap = {
        ...capA,
        mutationId: mutationB.id,
        targetResourceId: mutationB.targetResourceId
      };

      expect(() => {
        session.validateMutationCapability(forgedCap);
      }).toThrow(/invalid or forged|FORGED_CAPABILITY_REJECTED|UNREGISTERED_CAPABILITY_REJECTED/);
    });
  });

  // ==========================================================================
  // Suite 7: Partial Failure, Uncertain State & Rollback Boundaries
  // ==========================================================================
  describe("Suite 7: Partial Failure, Uncertain State & Rollback Boundaries", () => {
    it("handles uncertain remote state without blind retry and stops execution", async () => {
      const services = [
        {
          id: "api",
          name: "Backend API",
          serviceType: "backend" as const,
          rootDirectory: "apps/api",
          framework: "express",
          runtime: "nodejs",
          buildCommand: null,
          startCommand: "node server.js",
          outputDirectory: null,
          port: 3000,
          healthCheckPath: null,
          environmentRequirements: [],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        }
      ];

      const graph = buildServiceDependencyGraph(services);
      const plan = generateConsolidatedOrchestrationPlan(tmpDir, services, graph, {
        customAssignments: { api: "render" },
        planTierSelections: { api: "free" }
      });

      const allRemoteMutations = plan.services.flatMap((s) => s.remoteMutations);
      const allLocalFiles = plan.services.flatMap((s) => s.localFileChanges);

      const sessionPlan = {
        planHash: plan.planHash,
        canonicalProjectRoot: plan.projectRoot,
        targetEnvironment: "production" as const,
        localFiles: allLocalFiles,
        remoteMutations: allRemoteMutations
      };

      const token = generatePlanApprovalToken({
        planHash: plan.planHash,
        canonicalProjectRoot: plan.projectRoot,
        targetEnvironment: "production",
        affectedPaths: allLocalFiles.map((f) => f.relativePath)
      });

      const session = ExecutionSession.initialize(sessionPlan, token);

      let invocationCount = 0;
      const uncertainRender = createMockAdapter("render", "Render", {
        executeImpl: async () => {
          invocationCount++;
          return {
            success: false,
            error: "ETIMEDOUT: Connection dropped during service provisioning.",
            reconciliationNeeded: true
          };
        }
      });

      const result = await executeOrchestratedPlan(plan, {
        session,
        adapters: { render: uncertainRender }
      });

      expect(result.status).toBe("uncertain");
      expect(result.serviceResults["api"]?.status).toBe("uncertain");
      // Must not blindly retry
      expect(invocationCount).toBe(1);
    });

    it("enforces strict rollback boundaries and never claims remote rollback", async () => {
      const services = [
        {
          id: "api",
          name: "Backend API",
          serviceType: "backend" as const,
          rootDirectory: "apps/api",
          framework: "express",
          runtime: "nodejs",
          buildCommand: null,
          startCommand: "node server.js",
          outputDirectory: null,
          port: 3000,
          healthCheckPath: null,
          environmentRequirements: [],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        }
      ];

      const graph = buildServiceDependencyGraph(services);
      const plan = generateConsolidatedOrchestrationPlan(tmpDir, services, graph, {
        customAssignments: { api: "railway" }
      });

      const allRemoteMutations = plan.services.flatMap((s) => s.remoteMutations);
      const allLocalFiles = plan.services.flatMap((s) => s.localFileChanges);

      const sessionPlan = {
        planHash: plan.planHash,
        canonicalProjectRoot: plan.projectRoot,
        targetEnvironment: "production" as const,
        localFiles: allLocalFiles,
        remoteMutations: allRemoteMutations
      };

      const token = generatePlanApprovalToken({
        planHash: plan.planHash,
        canonicalProjectRoot: plan.projectRoot,
        targetEnvironment: "production",
        affectedPaths: allLocalFiles.map((f) => f.relativePath)
      });

      const session = ExecutionSession.initialize(sessionPlan, token);

      const failingRailway = createMockAdapter("railway", "Railway", {
        executeResult: {
          success: false,
          error: "Simulated fatal error",
          reconciliationNeeded: false
        }
      });

      const result = await executeOrchestratedPlan(plan, {
        session,
        adapters: { railway: failingRailway }
      });

      expect(result.status).toBe("failed");
      // Rollback invariant: remote rollback is never falsely claimed
      expect(result.rollbackPerformed).toBe(false);
    });

    it("coordinates three distinct hosting providers in a unified project plan", () => {
      const services = [
        {
          id: "web",
          name: "Frontend Web",
          serviceType: "frontend" as const,
          rootDirectory: "apps/web",
          framework: "nextjs",
          runtime: "nodejs",
          buildCommand: "next build",
          startCommand: null,
          outputDirectory: ".next",
          port: null,
          healthCheckPath: null,
          environmentRequirements: ["NEXT_PUBLIC_API_URL"],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        },
        {
          id: "api",
          name: "Core API",
          serviceType: "backend" as const,
          rootDirectory: "apps/api",
          framework: "express",
          runtime: "nodejs",
          buildCommand: "tsc",
          startCommand: "node dist/index.js",
          outputDirectory: null,
          port: 3000,
          healthCheckPath: "/health",
          environmentRequirements: ["DATABASE_URL"],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        },
        {
          id: "worker",
          name: "Background Worker",
          serviceType: "worker" as const,
          rootDirectory: "apps/worker",
          framework: "generic",
          runtime: "nodejs",
          buildCommand: null,
          startCommand: "node worker.js",
          outputDirectory: null,
          port: null,
          healthCheckPath: null,
          environmentRequirements: ["REDIS_URL"],
          existingLinkage: { hasExistingLinkage: false },
          warnings: []
        }
      ];

      const graph = buildServiceDependencyGraph(services);
      const plan = generateConsolidatedOrchestrationPlan(tmpDir, services, graph, {
        customAssignments: {
          web: "vercel",
          api: "railway",
          worker: "render"
        },
        planTierSelections: {
          worker: "starter"
        }
      });

      expect(plan.services).toHaveLength(3);
      const webPlan = plan.services.find((s) => s.serviceId === "web")!;
      const apiPlan = plan.services.find((s) => s.serviceId === "api")!;
      const workerPlan = plan.services.find((s) => s.serviceId === "worker")!;

      expect(webPlan.selectedProvider).toBe("vercel");
      expect(apiPlan.selectedProvider).toBe("railway");
      expect(workerPlan.selectedProvider).toBe("render");

      // Verify each service generates its own provider-specific local file
      expect(webPlan.localFileChanges.some((f) => f.relativePath.includes(".vercel"))).toBe(true);
      expect(apiPlan.localFileChanges.some((f) => f.relativePath.includes(".railway"))).toBe(true);
      expect(workerPlan.localFileChanges.some((f) => f.relativePath.includes(".render"))).toBe(true);
    });
  });

  // ==========================================================================
  // Suite 8: CLI Integration & Backward Compatibility
  // ==========================================================================
  describe("Suite 8: CLI Integration & Backward Compatibility", () => {
    it("runs `launchflow analyze` with Cross-Provider Orchestration section", async () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({
          name: "cli-orchestration-demo",
          scripts: { build: "tsc", start: "node server.js" },
          dependencies: { express: "^4.19.2" }
        })
      );
      fs.writeFileSync(
        path.join(tmpDir, "server.js"),
        "const app = require('express')(); app.listen(process.env.PORT || 3000);"
      );

      const stdout: string[] = [];
      const stderr: string[] = [];

      const outcome = await runCli(["analyze"], {
        cwd: tmpDir,
        writer: {
          stdout: (t) => stdout.push(t),
          stderr: (t) => stderr.push(t)
        }
      });

      expect(outcome.exitCode).toBe(0);
      const combinedOut = stdout.join("\n");
      expect(combinedOut).toContain("Cross-Provider Orchestration & Multi-Service Coordination");
      expect(combinedOut).toContain("Execution Order");
    });

    it("outputs valid JSON containing orchestration intelligence with `launchflow analyze --json`", async () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({
          name: "cli-json-demo",
          scripts: { start: "node server.js" },
          dependencies: { express: "^4.19.2" }
        })
      );
      fs.writeFileSync(
        path.join(tmpDir, "server.js"),
        "const app = require('express')(); app.listen(process.env.PORT || 3000);"
      );

      const stdout: string[] = [];
      const stderr: string[] = [];

      const outcome = await runCli(["analyze", "--json"], {
        cwd: tmpDir,
        writer: {
          stdout: (t) => stdout.push(t),
          stderr: (t) => stderr.push(t)
        }
      });

      expect(outcome.exitCode).toBe(0);
      const rawJson = stdout.join("");
      const parsed = JSON.parse(rawJson);

      expect(parsed).toBeDefined();
      expect(parsed.orchestration).toBeDefined();
      expect(Array.isArray(parsed.orchestration.services)).toBe(true);
      expect(parsed.orchestration.dependencyGraph).toBeDefined();
      expect(parsed.orchestration.proposedPlan).toBeDefined();
    });
  });
});
