import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import {
  discoverBackendServices,
  evaluateBackendReadiness,
  evaluateBackendProviderRecommendations,
  getBackendProviderCapabilityMatrix,
  generateConsolidatedBackendSetupPlan,
  synthesizeBackendIntelligence,
  resolveLocalRailwayLinkage,
  resolveLocalRenderLinkage
} from "@launchflow/setup-engine";
import { runCli } from "../apps/cli/src/index.js";

describe("LaunchFlow Milestone 2.4D — Backend Hosting Intelligence & Setup Integration", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-backend-intel-"));
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  // ==========================================================================
  // Suite 1: Backend Service Discovery
  // ==========================================================================
  describe("Suite 1: Backend Service Discovery", () => {
    it("discovers a single Node.js Express backend application", () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({
          name: "my-express-api",
          version: "1.0.0",
          scripts: {
            build: "tsc",
            start: "node dist/server.js"
          },
          dependencies: {
            express: "^4.19.2"
          },
          engines: {
            node: ">=18.0.0"
          }
        })
      );
      fs.writeFileSync(path.join(tmpDir, "server.js"), "const express = require('express'); const app = express(); app.listen(process.env.PORT || 3000);");

      const services = discoverBackendServices(tmpDir);
      expect(services).toHaveLength(1);

      const svc = services[0]!;
      expect(svc.id).toBe("root");
      expect(svc.name).toBe("my-express-api");
      expect(svc.runtime).toBe("nodejs");
      expect(svc.framework).toBe("express");
      expect(svc.runtimeVersion).toBe(">=18.0.0");
      expect(svc.serviceKind).toBe("web-service");
      expect(svc.buildCommand).toContain("build");
      expect(svc.startCommand).toContain("start");
      expect(svc.portConfig.isDynamic).toBe(true);
      expect(svc.confidence).toBe("high");
    });

    it("discovers a Python FastAPI application", () => {
      fs.writeFileSync(
        path.join(tmpDir, "requirements.txt"),
        "fastapi==0.111.0\nuvicorn==0.30.1\npydantic==2.7.4\n"
      );
      fs.writeFileSync(path.join(tmpDir, ".python-version"), "3.11.9\n");
      fs.writeFileSync(
        path.join(tmpDir, "main.py"),
        "from fastapi import FastAPI\nimport os\napp = FastAPI()\n@app.get('/health')\ndef health(): return {'status': 'ok'}\n"
      );

      const services = discoverBackendServices(tmpDir);
      expect(services).toHaveLength(1);

      const svc = services[0]!;
      expect(svc.runtime).toBe("python");
      expect(svc.framework).toBe("fastapi");
      expect(svc.runtimeVersion).toBe("3.11.9");
      expect(svc.startCommand).toContain("uvicorn");
      expect(svc.healthCheck.path).toBe("/health");
    });

    it("discovers a Java Spring Boot application", () => {
      fs.writeFileSync(
        path.join(tmpDir, "pom.xml"),
        `<project xmlns="http://maven.apache.org/POM/4.0.0">
          <modelVersion>4.0.0</modelVersion>
          <groupId>com.example</groupId>
          <artifactId>billing-service</artifactId>
          <version>1.0.0</version>
          <dependencies>
            <dependency>
              <groupId>org.springframework.boot</groupId>
              <artifactId>spring-boot-starter-web</artifactId>
            </dependency>
            <dependency>
              <groupId>org.springframework.boot</groupId>
              <artifactId>spring-boot-starter-actuator</artifactId>
            </dependency>
          </dependencies>
        </project>`
      );

      const services = discoverBackendServices(tmpDir);
      expect(services).toHaveLength(1);

      const svc = services[0]!;
      expect(svc.runtime).toBe("java");
      expect(svc.framework).toBe("spring-boot");
      expect(svc.packageManager).toBe("maven");
      expect(svc.buildCommand).toContain("mvn clean package");
      expect(svc.startCommand).toContain("java -jar");
      expect(svc.healthCheck.path).toBe("/actuator/health");
    });

    it("discovers a Go backend service", () => {
      fs.writeFileSync(
        path.join(tmpDir, "go.mod"),
        "module github.com/example/orders\n\ngo 1.22.4\n\nrequire github.com/gin-gonic/gin v1.10.0\n"
      );
      fs.writeFileSync(
        path.join(tmpDir, "main.go"),
        `package main
import (
  "os"
  "github.com/gin-gonic/gin"
)
func main() {
  r := gin.Default()
  r.GET("/healthz", func(c *gin.Context) { c.JSON(200, gin.H{"status": "ok"}) })
  port := os.Getenv("PORT")
  if port == "" { port = "8080" }
  r.Run(":" + port)
}`
      );

      const services = discoverBackendServices(tmpDir);
      expect(services).toHaveLength(1);

      const svc = services[0]!;
      expect(svc.runtime).toBe("go");
      expect(svc.runtimeVersion).toBe("1.22.4");
      expect(svc.buildCommand).toBe("go build -o server .");
      expect(svc.startCommand).toBe("./server");
      expect(svc.portConfig.isDynamic).toBe(true);
      expect(svc.healthCheck.path).toBe("/healthz");
    });

    it("discovers a pure Docker container backend", () => {
      fs.writeFileSync(
        path.join(tmpDir, "Dockerfile"),
        `FROM alpine:3.19
EXPOSE 8080
CMD ["sh", "-c", "echo server running on $PORT"]
`
      );

      const services = discoverBackendServices(tmpDir);
      expect(services).toHaveLength(1);

      const svc = services[0]!;
      expect(svc.runtime).toBe("docker");
      expect(svc.dockerfilePath).toBe("Dockerfile");
      expect(svc.portConfig.configuredPort).toBe(8080);
      expect(svc.portConfig.isDynamic).toBe(true);
    });

    it("excludes pure frontend projects from backend service discovery", () => {
      // Pure React + Vite frontend without server scripts or backend frameworks
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({
          name: "client-portal",
          scripts: {
            build: "vite build",
            preview: "vite preview"
          },
          dependencies: {
            react: "^18.3.1",
            "react-dom": "^18.3.1"
          },
          devDependencies: {
            vite: "^5.2.0"
          }
        })
      );
      fs.writeFileSync(path.join(tmpDir, "vite.config.ts"), "export default {};");

      const services = discoverBackendServices(tmpDir);
      expect(services).toHaveLength(0);
    });

    it("excludes pure workspace shared libraries", () => {
      const pkgDir = path.join(tmpDir, "packages/ui-tokens");
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(
        path.join(pkgDir, "package.json"),
        JSON.stringify({
          name: "@repo/ui-tokens",
          scripts: {
            build: "tsup"
          },
          dependencies: {}
        })
      );

      const services = discoverBackendServices(tmpDir);
      expect(services).toHaveLength(0);
    });
  });

  // ==========================================================================
  // Suite 2: Multi-Service Monorepo Intelligence
  // ==========================================================================
  describe("Suite 2: Multi-Service Monorepo Intelligence", () => {
    it("discovers multiple backend services and workers in a monorepo workspace", () => {
      // Workspace root
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({
          name: "enterprise-monorepo",
          private: true,
          workspaces: ["apps/*", "services/*"]
        })
      );

      // 1. Web Frontend (apps/web) - Should be excluded
      const webDir = path.join(tmpDir, "apps/web");
      fs.mkdirSync(webDir, { recursive: true });
      fs.writeFileSync(
        path.join(webDir, "package.json"),
        JSON.stringify({
          name: "web-dashboard",
          dependencies: { next: "14.2.3", react: "^18.0.0" },
          scripts: { build: "next build", start: "next start" }
        })
      );

      // 2. Main API (apps/api) - Node.js Fastify
      const apiDir = path.join(tmpDir, "apps/api");
      fs.mkdirSync(apiDir, { recursive: true });
      fs.writeFileSync(
        path.join(apiDir, "package.json"),
        JSON.stringify({
          name: "gateway-api",
          dependencies: { fastify: "^4.27.0" },
          scripts: { build: "tsc", start: "node dist/index.js" }
        })
      );
      fs.writeFileSync(
        path.join(apiDir, "server.js"),
        "const fastify = require('fastify')(); fastify.get('/health', async () => ({ ok: true })); fastify.listen({ port: process.env.PORT || 8000, host: '0.0.0.0' });"
      );

      // 3. Worker (apps/worker) - Background Worker
      const workerDir = path.join(tmpDir, "apps/worker");
      fs.mkdirSync(workerDir, { recursive: true });
      fs.writeFileSync(
        path.join(workerDir, "package.json"),
        JSON.stringify({
          name: "event-worker",
          dependencies: { bullmq: "^5.7.0" },
          scripts: { start: "node dist/worker.js" }
        })
      );

      // 4. Payment Service (services/payment-service) - Python FastAPI
      const paymentDir = path.join(tmpDir, "services/payment-service");
      fs.mkdirSync(paymentDir, { recursive: true });
      fs.writeFileSync(
        path.join(paymentDir, "requirements.txt"),
        "fastapi==0.111.0\nuvicorn==0.30.0\n"
      );
      fs.writeFileSync(
        path.join(paymentDir, "main.py"),
        "from fastapi import FastAPI\napp = FastAPI()\n"
      );

      const services = discoverBackendServices(tmpDir);

      // Expect exactly 3 backend services (web frontend excluded)
      expect(services).toHaveLength(3);

      const apiSvc = services.find((s) => s.rootDirectory === "apps/api");
      expect(apiSvc).toBeDefined();
      expect(apiSvc!.framework).toBe("fastify");
      expect(apiSvc!.serviceKind).toBe("web-service");
      expect(apiSvc!.portConfig.isDynamic).toBe(true);
      expect(apiSvc!.portConfig.isWildcardBinding).toBe(true);

      const workerSvc = services.find((s) => s.rootDirectory === "apps/worker");
      expect(workerSvc).toBeDefined();
      expect(workerSvc!.serviceKind).toBe("worker");

      const paymentSvc = services.find((s) => s.rootDirectory === "services/payment-service");
      expect(paymentSvc).toBeDefined();
      expect(paymentSvc!.runtime).toBe("python");
      expect(paymentSvc!.framework).toBe("fastapi");
    });

    it("isolates service configurations without leaking across monorepo boundaries", () => {
      const s1Dir = path.join(tmpDir, "services/service-a");
      const s2Dir = path.join(tmpDir, "services/service-b");
      fs.mkdirSync(s1Dir, { recursive: true });
      fs.mkdirSync(s2Dir, { recursive: true });

      fs.writeFileSync(
        path.join(s1Dir, "package.json"),
        JSON.stringify({
          name: "service-a",
          dependencies: { express: "^4.19.0" },
          scripts: { start: "node server-a.js" }
        })
      );
      fs.writeFileSync(path.join(s1Dir, ".env.example"), "SERVICE_A_SECRET=\nDATABASE_A_URL=\n");

      fs.writeFileSync(
        path.join(s2Dir, "package.json"),
        JSON.stringify({
          name: "service-b",
          dependencies: { express: "^4.19.0" },
          scripts: { start: "node server-b.js" }
        })
      );
      fs.writeFileSync(path.join(s2Dir, ".env.example"), "SERVICE_B_TOKEN=\n");

      const services = discoverBackendServices(tmpDir);
      const s1 = services.find((s) => s.rootDirectory === "services/service-a")!;
      const s2 = services.find((s) => s.rootDirectory === "services/service-b")!;

      expect(s1.environmentRequirements).toContain("SERVICE_A_SECRET");
      expect(s1.environmentRequirements).not.toContain("SERVICE_B_TOKEN");

      expect(s2.environmentRequirements).toContain("SERVICE_B_TOKEN");
      expect(s2.environmentRequirements).not.toContain("SERVICE_A_SECRET");
    });
  });

  // ==========================================================================
  // Suite 3: Backend Hosting Readiness Analysis
  // ==========================================================================
  describe("Suite 3: Backend Hosting Readiness Analysis", () => {
    it("reports READY when all 16 requirements are satisfied", () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({
          name: "healthy-service",
          scripts: { build: "tsc", start: "node dist/index.js" },
          dependencies: { express: "^4.19.2" },
          engines: { node: ">=18.0.0" }
        })
      );
      fs.writeFileSync(
        path.join(tmpDir, "server.js"),
        "const app = require('express')(); app.get('/healthz', (req, res) => res.send('ok')); app.listen(process.env.PORT || 3000, '0.0.0.0');"
      );

      const [svc] = discoverBackendServices(tmpDir);
      const readiness = evaluateBackendReadiness(svc!, {
        gitAvailable: true,
        isGitRepo: true,
        currentBranch: "main",
        hasRailwayToken: true
      });

      expect(readiness.status).toBe("ready");
      expect(readiness.checks).toHaveLength(16);
      expect(readiness.missingPrerequisites).toHaveLength(0);
    });

    it("reports ACTION REQUIRED when start command is missing", () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({
          name: "no-start-service",
          dependencies: { express: "^4.19.2" }
          // No scripts.start and no recognized server.js/app.js
        })
      );

      const [svc] = discoverBackendServices(tmpDir);
      const readiness = evaluateBackendReadiness(svc!, {
        isGitRepo: true,
        currentBranch: "main"
      });

      expect(readiness.status).toBe("action-required");
      expect(readiness.missingPrerequisites).toContain("Start command");
      const startCheck = readiness.checks.find((c) => c.requirement === "start-command")!;
      expect(startCheck.state).toBe("missing");
    });

    it("warns when localhost-only binding (127.0.0.1) is detected", () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({
          name: "localhost-service",
          scripts: { start: "node server.js" },
          dependencies: { express: "^4.19.2" }
        })
      );
      fs.writeFileSync(
        path.join(tmpDir, "server.js"),
        "const app = require('express')(); app.listen(3000, '127.0.0.1');"
      );

      const [svc] = discoverBackendServices(tmpDir);
      const readiness = evaluateBackendReadiness(svc!, {
        isGitRepo: true,
        currentBranch: "main"
      });

      const netCheck = readiness.checks.find((c) => c.requirement === "public-network-binding")!;
      expect(netCheck.state).toBe("warning");
      expect(netCheck.message).toContain("Localhost-only binding");
    });

    it("requires user input when environment variables are needed", () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({
          name: "env-service",
          scripts: { start: "node server.js" },
          dependencies: { express: "^4.19.2" }
        })
      );
      fs.writeFileSync(path.join(tmpDir, ".env.example"), "STRIPE_SECRET_KEY=\nDATABASE_URL=\n");
      fs.writeFileSync(
        path.join(tmpDir, "server.js"),
        "const app = require('express')(); app.listen(process.env.PORT || 3000);"
      );

      const [svc] = discoverBackendServices(tmpDir);
      const readiness = evaluateBackendReadiness(svc!, {
        isGitRepo: true,
        currentBranch: "main"
      });

      const envCheck = readiness.checks.find((c) => c.requirement === "required-env-vars")!;
      expect(envCheck.state).toBe("requires-user-input");
      expect(envCheck.message).toContain("STRIPE_SECRET_KEY");
      expect(envCheck.message).toContain("DATABASE_URL");
    });
  });

  // ==========================================================================
  // Suite 4: Hosting Provider Recommendation Engine
  // ==========================================================================
  describe("Suite 4: Hosting Provider Recommendation Engine", () => {
    it("recommends Railway and Render as compatible alternatives for standard backend services", () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({
          name: "standard-api",
          scripts: { start: "node server.js" },
          dependencies: { express: "^4.19.2" }
        })
      );
      fs.writeFileSync(
        path.join(tmpDir, "server.js"),
        "const app = require('express')(); app.listen(process.env.PORT || 3000);"
      );

      const [svc] = discoverBackendServices(tmpDir);
      const readiness = evaluateBackendReadiness(svc!);
      const recs = evaluateBackendProviderRecommendations(svc!, readiness, {
        hasRailwayToken: true,
        hasRenderToken: true
      });

      const railwayRec = recs.find((r) => r.providerId === "railway")!;
      const renderRec = recs.find((r) => r.providerId === "render")!;
      const vercelRec = recs.find((r) => r.providerId === "vercel")!;
      const netlifyRec = recs.find((r) => r.providerId === "netlify")!;

      expect(railwayRec.compatibilityStatus).toBe("compatible");
      expect(renderRec.compatibilityStatus).toBe("compatible");
      expect(vercelRec.compatibilityStatus).toBe("incompatible");
      expect(netlifyRec.compatibilityStatus).toBe("incompatible");
    });

    it("prioritizes and preserves existing Railway linkage without silent switching", () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({
          name: "linked-railway-api",
          scripts: { start: "node server.js" },
          dependencies: { express: "^4.19.2" }
        })
      );
      fs.writeFileSync(
        path.join(tmpDir, "server.js"),
        "const app = require('express')(); app.listen(process.env.PORT || 3000);"
      );

      const [svc] = discoverBackendServices(tmpDir);
      const readiness = evaluateBackendReadiness(svc!, { railwayLinked: true });
      const recs = evaluateBackendProviderRecommendations(svc!, readiness, {
        isRailwayLinked: true,
        hasRailwayToken: true
      });

      const railwayRec = recs.find((r) => r.providerId === "railway")!;
      const renderRec = recs.find((r) => r.providerId === "render")!;

      expect(railwayRec.isExistingLinkage).toBe(true);
      expect(railwayRec.recommended).toBe(true);
      expect(railwayRec.reasons[0]).toContain("existing Railway service linkage");

      expect(renderRec.recommended).toBe(false);
    });

    it("prioritizes and preserves existing Render linkage without silent switching", () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({
          name: "linked-render-api",
          scripts: { start: "node server.js" },
          dependencies: { express: "^4.19.2" }
        })
      );
      fs.writeFileSync(
        path.join(tmpDir, "server.js"),
        "const app = require('express')(); app.listen(process.env.PORT || 3000);"
      );

      const [svc] = discoverBackendServices(tmpDir);
      const readiness = evaluateBackendReadiness(svc!, { renderLinked: true });
      const recs = evaluateBackendProviderRecommendations(svc!, readiness, {
        isRenderLinked: true,
        hasRenderToken: true
      });

      const renderRec = recs.find((r) => r.providerId === "render")!;
      const railwayRec = recs.find((r) => r.providerId === "railway")!;

      expect(renderRec.isExistingLinkage).toBe(true);
      expect(renderRec.recommended).toBe(true);
      expect(renderRec.reasons[0]).toContain("existing Render service linkage");

      expect(railwayRec.recommended).toBe(false);
    });

    it("surfaces missing credentials as actionable prerequisites without failing analysis", () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({
          name: "unauthed-api",
          scripts: { start: "node server.js" },
          dependencies: { express: "^4.19.2" }
        })
      );
      fs.writeFileSync(
        path.join(tmpDir, "server.js"),
        "const app = require('express')(); app.listen(process.env.PORT || 3000);"
      );

      const [svc] = discoverBackendServices(tmpDir);
      const readiness = evaluateBackendReadiness(svc!);
      const recs = evaluateBackendProviderRecommendations(svc!, readiness, {
        hasRailwayToken: false,
        hasRenderToken: false
      });

      const railwayRec = recs.find((r) => r.providerId === "railway")!;
      expect(railwayRec.missingPrerequisites).toContain("RAILWAY_TOKEN environment credential");

      const renderRec = recs.find((r) => r.providerId === "render")!;
      expect(renderRec.missingPrerequisites).toContain("RENDER_API_KEY environment credential");
    });

    it("resolves canonical .railway/config.json and backward-compatible .railway/service.json", () => {
      // 1. Canonical .railway/config.json
      const canonicalDir = path.join(tmpDir, "canonical-sub");
      const railwayDir = path.join(canonicalDir, ".railway");
      fs.mkdirSync(railwayDir, { recursive: true });
      fs.writeFileSync(
        path.join(railwayDir, "config.json"),
        JSON.stringify({
          schemaVersion: "1.0",
          projectId: "proj-123",
          serviceId: "srv-canonical",
          environmentId: "env-123"
        })
      );

      const canonicalLink = resolveLocalRailwayLinkage(tmpDir, "canonical-sub");
      expect(canonicalLink.hasLinkage).toBe(true);
      expect(canonicalLink.metadata?.serviceId).toBe("srv-canonical");
      expect(canonicalLink.metadata?.projectId).toBe("proj-123");
      expect(canonicalLink.configPath).toContain("config.json");

      // 2. Legacy fallback .railway/service.json
      const legacyDir = path.join(tmpDir, "legacy-sub");
      const legacyRailwayDir = path.join(legacyDir, ".railway");
      fs.mkdirSync(legacyRailwayDir, { recursive: true });
      fs.writeFileSync(
        path.join(legacyRailwayDir, "service.json"),
        JSON.stringify({
          projectId: "proj-legacy",
          serviceId: "srv-legacy"
        })
      );

      const legacyLink = resolveLocalRailwayLinkage(tmpDir, "legacy-sub");
      expect(legacyLink.hasLinkage).toBe(true);
      expect(legacyLink.metadata?.serviceId).toBe("srv-legacy");
      expect(legacyLink.metadata?.projectId).toBe("proj-legacy");
      expect(legacyLink.configPath).toContain("service.json");

      // 3. Unlinked returns clean false
      const unlinked = resolveLocalRailwayLinkage(tmpDir, "non-existent");
      expect(unlinked.hasLinkage).toBe(false);
      expect(unlinked.metadata).toBeUndefined();
    });
  });

  // ==========================================================================
  // Suite 5: Provider Capability Matrix
  // ==========================================================================
  describe("Suite 5: Provider Capability Matrix", () => {
    it("reports verified capability matrix matching adapter contracts", () => {
      const matrix = getBackendProviderCapabilityMatrix();
      expect(matrix).toHaveLength(4);

      // Verify unlink capability accuracy across all 4 providers:
      // Local unlink (cleaning local state file) is supported.
      // Remote resource deletion / cloud destruction on unlink is unsupported.
      // Remote unlink is unsupported.
      for (const entry of matrix) {
        expect(entry.capabilities.find((c) => c.capability === "supportsLocalUnlink")?.status).toBe("supported");
        expect(entry.capabilities.find((c) => c.capability === "supportsRemoteResourceDeletion")?.status).toBe("unsupported");
        expect(entry.capabilities.find((c) => c.capability === "supportsRemoteUnlink")?.status).toBe("unsupported");
      }

      const railway = matrix.find((m) => m.providerId === "railway")!;
      expect(railway).toBeDefined();
      expect(railway.capabilities.find((c) => c.capability === "supportsRemoteResourceCreation")?.status).toBe("supported");
      expect(railway.capabilities.find((c) => c.capability === "multiEnvironmentSupport")?.status).toBe("supported");

      const render = matrix.find((m) => m.providerId === "render")!;
      expect(render).toBeDefined();
      expect(render.capabilities.find((c) => c.capability === "multiEnvironmentSupport")?.status).toBe("requires-manual-action");
      expect(render.knownLimitations.some((l) => l.includes("single Render service cannot simultaneously host multiple environments"))).toBe(true);

      const vercel = matrix.find((m) => m.providerId === "vercel")!;
      expect(vercel.capabilities.find((c) => c.capability === "longRunningBackendHosting")?.status).toBe("unsupported");

      const netlify = matrix.find((m) => m.providerId === "netlify")!;
      expect(netlify.capabilities.find((c) => c.capability === "longRunningBackendHosting")?.status).toBe("unsupported");
    });
  });

  // ==========================================================================
  // Suite 6: Consolidated Backend Setup Plan
  // ==========================================================================
  describe("Suite 6: Consolidated Backend Setup Plan", () => {
    it("generates consolidated plan with different providers for multiple backend services", () => {
      // apps/api
      const apiDir = path.join(tmpDir, "apps/api");
      fs.mkdirSync(apiDir, { recursive: true });
      fs.writeFileSync(
        path.join(apiDir, "package.json"),
        JSON.stringify({
          name: "billing-api",
          scripts: { build: "tsc", start: "node dist/index.js" },
          dependencies: { express: "^4.19.2" }
        })
      );
      fs.writeFileSync(path.join(apiDir, ".env.example"), "DATABASE_URL=\n");

      // apps/admin-api
      const adminDir = path.join(tmpDir, "apps/admin-api");
      fs.mkdirSync(adminDir, { recursive: true });
      fs.writeFileSync(
        path.join(adminDir, "package.json"),
        JSON.stringify({
          name: "admin-api",
          scripts: { start: "node server.js" },
          dependencies: { fastify: "^4.27.0" }
        })
      );

      const services = discoverBackendServices(tmpDir);
      const recs = services.flatMap((s) => evaluateBackendProviderRecommendations(s, evaluateBackendReadiness(s)));

      // Configure multi-provider setup: apps/api -> Railway, apps/admin-api -> Render
      const plan = generateConsolidatedBackendSetupPlan(tmpDir, services, recs, {
        providerSelections: {
          api: "railway",
          "admin-api": "render"
        },
        planTierSelections: {
          "admin-api": "starter"
        }
      });

      expect(plan.services).toHaveLength(2);
      expect(plan.requiresUserApproval).toBe(true);

      const apiPlan = plan.services.find((s) => s.serviceId === "api")!;
      expect(apiPlan.selectedProvider).toBe("railway");
      expect(apiPlan.localFileChanges.some((f) => f.relativePath.replace(/\\/g, "/").endsWith(".railway/config.json"))).toBe(true);
      expect(apiPlan.remoteMutations.some((m) => m.operationKind === "create-backend-service")).toBe(true);
      expect(apiPlan.remoteMutations.some((m) => m.id.includes("DATABASE_URL"))).toBe(true);
      expect(apiPlan.requiredApprovals).toContain("approve-service-setup:api:railway");
      expect(apiPlan.requiredApprovals).toContain("approve-env-var:api:DATABASE_URL");

      const adminPlan = plan.services.find((s) => s.serviceId === "admin-api")!;
      expect(adminPlan.selectedProvider).toBe("render");
      expect(adminPlan.localFileChanges.some((f) => f.relativePath.includes(".render"))).toBe(true);
      expect(adminPlan.remoteMutations.some((m) => m.targetResourceId.includes("starter"))).toBe(true);
      expect(adminPlan.requiredApprovals).toContain("approve-service-setup:admin-api:render");
    });
  });

  // ==========================================================================
  // Suite 7: Full Synthesizer & Safety Boundaries
  // ==========================================================================
  describe("Suite 7: Full Synthesizer & Safety Boundaries", () => {
    it("executes 100% offline without modifying any project files or executing project scripts", () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({
          name: "safety-test-api",
          scripts: {
            start: "node server.js",
            postinstall: "node -e 'process.exit(1)'" // If executed, this would fail!
          },
          dependencies: { express: "^4.19.2" }
        })
      );
      fs.writeFileSync(path.join(tmpDir, "server.js"), "const app = require('express')(); app.listen(process.env.PORT);");

      const beforeFiles = fs.readdirSync(tmpDir);

      const report = synthesizeBackendIntelligence(tmpDir);
      expect(report.discoveredServices).toHaveLength(1);
      expect(report.readiness).toHaveLength(1);
      expect(report.consolidatedPlan).not.toBeNull();

      // Invariant: Zero files modified or created during intelligence synthesis
      const afterFiles = fs.readdirSync(tmpDir);
      expect(afterFiles).toEqual(beforeFiles);
    });

    it("never exposes secret values in environment requirements or reports", () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({
          name: "secret-leak-test",
          scripts: { start: "node server.js" },
          dependencies: { express: "^4.19.2" }
        })
      );
      // Even if a .env.example contains a dummy value
      fs.writeFileSync(path.join(tmpDir, ".env.example"), "API_KEY=super_secret_token_12345\n");
      fs.writeFileSync(path.join(tmpDir, "server.js"), "const app = require('express')(); app.listen(process.env.PORT);");

      const report = synthesizeBackendIntelligence(tmpDir);
      const serialized = JSON.stringify(report);

      expect(serialized).toContain("API_KEY");
      expect(serialized).not.toContain("super_secret_token_12345");
    });
  });

  // ==========================================================================
  // Suite 8: CLI Integration & Backward Compatibility
  // ==========================================================================
  describe("Suite 8: CLI Integration & Backward Compatibility", () => {
    it("runs `launchflow analyze` with human-readable backend hosting section", async () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({
          name: "cli-backend-demo",
          scripts: { build: "tsc", start: "node dist/index.js" },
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

      // Verifies backend intelligence is formatted in CLI output
      expect(combinedOut).toContain("Backend Hosting Intelligence");
      expect(combinedOut).toContain("cli-backend-demo");
      expect(combinedOut).toContain("express");
      expect(combinedOut).toContain("Railway");
    });

    it("outputs valid JSON containing backward-compatible backendIntelligence with `launchflow analyze --json`", async () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({
          name: "cli-backend-json-demo",
          scripts: { start: "node server.js" },
          dependencies: { fastify: "^4.27.0" }
        })
      );
      fs.writeFileSync(
        path.join(tmpDir, "server.js"),
        "const app = require('fastify')(); app.listen({ port: process.env.PORT || 3000 });"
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

      // Verify stdout is valid JSON
      const fullJsonText = stdout.join("");
      const parsed = JSON.parse(fullJsonText);

      // Phase 1 properties remain fully intact
      expect(parsed.projectName).toBe("cli-backend-json-demo");
      expect(parsed.rootDir).toBe(tmpDir);
      expect(parsed.category).toBeDefined();

      // Phase 2 Milestone 2.4D backendIntelligence is present and typed
      expect(parsed.backendIntelligence).toBeDefined();
      expect(parsed.backendIntelligence.discoveredServices).toHaveLength(1);
      expect(parsed.backendIntelligence.discoveredServices[0].framework).toBe("fastify");
      expect(parsed.backendIntelligence.readiness).toHaveLength(1);
      expect(parsed.backendIntelligence.recommendations.some((r: { providerId: string }) => r.providerId === "railway")).toBe(true);
    });
  });
});
