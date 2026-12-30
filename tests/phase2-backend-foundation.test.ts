import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, beforeEach } from "vitest";
import {
  type BackendHostingBuildSettings,
  type BackendRuntimeType,
  type ProjectAnalysis,
  type RemoteMutationOperationKind
} from "@launchflow/core";
import {
  analyzePortBinding,
  detectHealthCheckRoute,
  extractBackendEnvironmentRequirements,
  inferBackendHostingBuildSettings,
  sanitizeBackendEnvRequirements,
  validateBackendBuildSettings
} from "@launchflow/setup-engine";

function createMockAnalysis(rootDir: string, overrides: Partial<ProjectAnalysis> = {}): ProjectAnalysis {
  return {
    rootDir,
    category: "backend",
    primaryFramework: "nodejs",
    frameworks: ["nodejs"],
    languages: ["typescript", "javascript"],
    packageManager: { name: "npm", lockfile: "package-lock.json", version: null },
    packageJson: { name: "test-backend", scripts: { start: "node server.js" } },
    deployments: {
      vercel: { detected: false, files: [] },
      netlify: { detected: false, files: [] },
      render: { detected: false, files: [] },
      railway: { detected: false, files: [] },
      expoEas: { detected: false, files: [] },
      androidGradle: { detected: false, files: [] },
      docker: { detected: false, files: [] },
      githubActions: { detected: false, files: [] }
    },
    subprojects: [],
    intelligence: {
      schemaVersion: "1.0",
      projectRoot: rootDir,
      components: [],
      sharedPackages: [],
      databases: [],
      infrastructure: {
        containerization: { hasDocker: false, dockerfiles: [], composeFiles: [] },
        orchestration: { hasKubernetes: false, manifests: [], helmCharts: [] },
        monorepo: { isMonorepo: false, tooling: "none", packageRoots: [] },
        mobile: { isMobile: false, hasExpo: false, hasNativeAndroid: false, hasEasConfig: false, detectedSchemes: [] },
        polyglot: { hasPolyglotManifests: false, manifests: [] }
      },
      readiness: {
        isProductionReady: true,
        blockers: [],
        warnings: [],
        missingDeployConfigs: []
      }
    },
    ...overrides
  };
}

describe("LaunchFlow Phase 2 — Milestone 2.4A: Shared Backend Hosting Foundation", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-backend-test-"));
  });

  // --------------------------------------------------------------------------
  // 1. Operation Types & Core Contract Compatibility
  // --------------------------------------------------------------------------
  describe("1. Operation Types & Core Contract Compatibility", () => {
    it("supports all Milestone 2.4 remote mutation operation kinds without breaking existing kinds", () => {
      const backendOps: RemoteMutationOperationKind[] = [
        "connect-backend-service",
        "create-backend-service",
        "update-backend-config"
      ];

      for (const op of backendOps) {
        expect(op).toBeDefined();
      }

      // Existing operations remain valid
      const existingOps: RemoteMutationOperationKind[] = [
        "create-repository",
        "connect-hosting-project",
        "create-hosting-project",
        "link-git-repository",
        "replace-git-repository",
        "update-build-config",
        "add-env-var",
        "update-env-var",
        "delete-env-var"
      ];
      expect(existingOps).toHaveLength(9);
    });
  });

  // --------------------------------------------------------------------------
  // 2. Runtime & Framework Detection
  // --------------------------------------------------------------------------
  describe("2. Runtime & Framework Detection", () => {
    it("detects Node.js Express backend", () => {
      fs.writeFileSync(
        path.join(tempDir, "package.json"),
        JSON.stringify({
          name: "my-express-app",
          dependencies: { express: "^4.19.0" },
          scripts: { start: "node server.js" }
        })
      );
      fs.writeFileSync(path.join(tempDir, "server.js"), "const express = require('express');");

      const analysis = createMockAnalysis(tempDir, {
        primaryFramework: "express",
        frameworks: ["express", "nodejs"]
      });

      const result = inferBackendHostingBuildSettings(analysis);
      expect(result.settings.runtime).toBe("nodejs");
      expect(result.settings.framework).toBe("express");
      expect(result.settings.startCommand).toBe("npm start");
      expect(result.settings.buildCommand).toBeNull();
      expect(result.isUncertain).toBe(false);
    });

    it("detects Node.js NestJS backend with build command", () => {
      fs.writeFileSync(
        path.join(tempDir, "package.json"),
        JSON.stringify({
          name: "my-nest-app",
          dependencies: { "@nestjs/core": "^10.0.0" },
          scripts: { build: "nest build", start: "nest start" }
        })
      );

      const analysis = createMockAnalysis(tempDir, {
        primaryFramework: "nestjs",
        frameworks: ["nestjs", "nodejs"],
        packageManager: { name: "pnpm", lockfile: "pnpm-lock.yaml", version: null }
      });

      const result = inferBackendHostingBuildSettings(analysis);
      expect(result.settings.runtime).toBe("nodejs");
      expect(result.settings.framework).toBe("nestjs");
      expect(result.settings.packageManager).toBe("pnpm");
      expect(result.settings.installCommand).toBe("pnpm install");
      expect(result.settings.buildCommand).toBe("pnpm build");
      expect(result.settings.startCommand).toBe("pnpm start");
      expect(result.isUncertain).toBe(false);
    });

    it("detects Node.js Fastify backend", () => {
      fs.writeFileSync(
        path.join(tempDir, "package.json"),
        JSON.stringify({
          name: "my-fastify-app",
          dependencies: { fastify: "^4.26.0" },
          scripts: { start: "node app.js" }
        })
      );
      fs.writeFileSync(path.join(tempDir, "app.js"), "const fastify = require('fastify')();");

      const analysis = createMockAnalysis(tempDir, {
        primaryFramework: "fastify",
        frameworks: ["fastify", "nodejs"]
      });

      const result = inferBackendHostingBuildSettings(analysis);
      expect(result.settings.runtime).toBe("nodejs");
      expect(result.settings.framework).toBe("fastify");
      expect(result.settings.startCommand).toBe("npm start");
      expect(result.settings.buildCommand).toBeNull();
    });

    it("detects Python FastAPI backend", () => {
      fs.writeFileSync(path.join(tempDir, "requirements.txt"), "fastapi>=0.110.0\nuvicorn>=0.28.0\n");
      fs.writeFileSync(path.join(tempDir, "main.py"), "from fastapi import FastAPI\napp = FastAPI()\n");

      const analysis = createMockAnalysis(tempDir, {
        category: "backend",
        primaryFramework: "fastapi",
        frameworks: ["fastapi"],
        languages: ["python"]
      });

      const result = inferBackendHostingBuildSettings(analysis);
      expect(result.settings.runtime).toBe("python");
      expect(result.settings.framework).toBe("fastapi");
      expect(result.settings.packageManager).toBe("pip");
      expect(result.settings.installCommand).toBe("pip install -r requirements.txt");
      expect(result.settings.startCommand).toBe("uvicorn main:app --host 0.0.0.0 --port $PORT");
      expect(result.settings.buildCommand).toBeNull();
      expect(result.isUncertain).toBe(false);
    });

    it("detects Python Django backend with wsgi package", () => {
      fs.writeFileSync(path.join(tempDir, "requirements.txt"), "django>=4.2\ngunicorn>=21.0\n");
      fs.writeFileSync(path.join(tempDir, "manage.py"), "# django manage");
      fs.mkdirSync(path.join(tempDir, "myproject"), { recursive: true });
      fs.writeFileSync(path.join(tempDir, "myproject", "wsgi.py"), "application = None");

      const analysis = createMockAnalysis(tempDir, {
        category: "backend",
        primaryFramework: "django",
        frameworks: ["django"],
        languages: ["python"]
      });

      const result = inferBackendHostingBuildSettings(analysis);
      expect(result.settings.runtime).toBe("python");
      expect(result.settings.framework).toBe("django");
      expect(result.settings.startCommand).toBe("gunicorn myproject.wsgi:application --bind 0.0.0.0:$PORT");
    });

    it("detects Python Flask backend", () => {
      fs.writeFileSync(path.join(tempDir, "requirements.txt"), "flask>=3.0\ngunicorn>=21.0\n");
      fs.writeFileSync(path.join(tempDir, "app.py"), "from flask import Flask\napp = Flask(__name__)\n");

      const analysis = createMockAnalysis(tempDir, {
        category: "backend",
        primaryFramework: "flask",
        frameworks: ["flask"],
        languages: ["python"]
      });

      const result = inferBackendHostingBuildSettings(analysis);
      expect(result.settings.runtime).toBe("python");
      expect(result.settings.framework).toBe("flask");
      expect(result.settings.startCommand).toBe("gunicorn app:app --bind 0.0.0.0:$PORT");
    });

    it("detects Java Spring Boot Maven backend with wrapper", () => {
      fs.writeFileSync(
        path.join(tempDir, "pom.xml"),
        '<project><dependencies><dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency></dependencies></project>'
      );
      fs.writeFileSync(path.join(tempDir, "mvnw"), "#!/bin/sh");

      const analysis = createMockAnalysis(tempDir, {
        category: "backend",
        primaryFramework: "spring-boot",
        frameworks: ["spring-boot"],
        languages: ["java"]
      });

      const result = inferBackendHostingBuildSettings(analysis);
      expect(result.settings.runtime).toBe("java");
      expect(result.settings.framework).toBe("spring-boot");
      expect(result.settings.packageManager).toBe("maven");
      expect(result.settings.buildCommand).toBe("./mvnw clean package -DskipTests");
      expect(result.settings.startCommand).toBe("java -jar target/*.jar");
    });

    it("detects Java Spring Boot Gradle backend", () => {
      fs.writeFileSync(path.join(tempDir, "build.gradle"), 'plugins { id "org.springframework.boot" }');
      fs.writeFileSync(path.join(tempDir, "gradlew"), "#!/bin/sh");

      const analysis = createMockAnalysis(tempDir, {
        category: "backend",
        primaryFramework: "spring-boot",
        frameworks: ["spring-boot"],
        languages: ["java"]
      });

      const result = inferBackendHostingBuildSettings(analysis);
      expect(result.settings.runtime).toBe("java");
      expect(result.settings.packageManager).toBe("gradle");
      expect(result.settings.buildCommand).toBe("./gradlew build -x test");
      expect(result.settings.startCommand).toBe("java -jar build/libs/*.jar");
    });

    it("detects Go service backend", () => {
      fs.writeFileSync(path.join(tempDir, "go.mod"), "module example.com/my-service\n\ngo 1.22\n");
      fs.writeFileSync(path.join(tempDir, "main.go"), "package main\nfunc main() {}\n");

      const analysis = createMockAnalysis(tempDir, {
        category: "backend",
        primaryFramework: "go-service",
        frameworks: ["go-service"],
        languages: ["go"]
      });

      const result = inferBackendHostingBuildSettings(analysis);
      expect(result.settings.runtime).toBe("go");
      expect(result.settings.framework).toBe("go-service");
      expect(result.settings.packageManager).toBe("go");
      expect(result.settings.installCommand).toBe("go mod download");
      expect(result.settings.buildCommand).toBe("go build -o server .");
      expect(result.settings.startCommand).toBe("./server");
    });

    it("detects Docker-based backend and sets build/start to null", () => {
      fs.writeFileSync(path.join(tempDir, "Dockerfile"), "FROM node:20-alpine\nCMD [\"node\", \"server.js\"]\n");

      const analysis = createMockAnalysis(tempDir, {
        category: "backend"
      });

      const result = inferBackendHostingBuildSettings(analysis);
      expect(result.settings.runtime).toBe("docker");
      expect(result.settings.dockerfilePath).toBe("Dockerfile");
      expect(result.settings.buildCommand).toBeNull();
      expect(result.settings.startCommand).toBeNull();
      expect(result.isUncertain).toBe(false);
    });

    it("marks unknown runtime as uncertain and invalid", () => {
      // Empty directory
      const analysis = createMockAnalysis(tempDir, {
        category: "unknown",
        primaryFramework: "unknown",
        frameworks: [],
        languages: []
      });

      const result = inferBackendHostingBuildSettings(analysis);
      expect(result.settings.runtime).toBe("unknown");
      expect(result.isUncertain).toBe(true);
      expect(result.validationError).toContain("Backend runtime could not be determined");
    });
  });

  // --------------------------------------------------------------------------
  // 3. Monorepo Backend Detection & Path Resolution
  // --------------------------------------------------------------------------
  describe("3. Monorepo Backend Detection", () => {
    it("resolves relative root directory for backend in monorepo", () => {
      const apiDir = path.join(tempDir, "apps", "api");
      fs.mkdirSync(apiDir, { recursive: true });
      fs.writeFileSync(
        path.join(apiDir, "package.json"),
        JSON.stringify({
          name: "@repo/api",
          dependencies: { express: "^4.19.0" },
          scripts: { build: "tsc", start: "node dist/index.js" }
        })
      );
      fs.writeFileSync(path.join(apiDir, "server.js"), "const express = require('express');");

      const analysis = createMockAnalysis(tempDir, {
        packageManager: { name: "pnpm", lockfile: "pnpm-lock.yaml", version: null },
        subprojects: [
          {
            name: "@repo/api",
            relativePath: "apps/api",
            category: "backend",
            primaryFramework: "express",
            frameworks: ["express", "nodejs"],
            languages: ["typescript"],
            scripts: { build: "tsc", start: "node dist/index.js" },
            buildScript: "tsc",
            testScript: null,
            inferredOutputDir: null,
            evidence: { confidence: "high", rationale: "subproject match", matchedFiles: [] }
          }
        ]
      });

      const result = inferBackendHostingBuildSettings(analysis);
      expect(result.settings.runtime).toBe("nodejs");
      expect(result.settings.rootDirectory).toBe("apps/api");
      expect(result.settings.startCommand).toBe("pnpm start");
    });
  });

  // --------------------------------------------------------------------------
  // 4. Missing Start Command & Explicit Overrides
  // --------------------------------------------------------------------------
  describe("4. Missing Start Command & Explicit Overrides", () => {
    it("flags missing start command in Node.js package as uncertain", () => {
      fs.writeFileSync(
        path.join(tempDir, "package.json"),
        JSON.stringify({
          name: "no-start-pkg",
          dependencies: { lodash: "^4.17.0" }
          // No start script and no entrypoint file
        })
      );

      const analysis = createMockAnalysis(tempDir, {
        primaryFramework: "nodejs"
      });

      const result = inferBackendHostingBuildSettings(analysis);
      expect(result.settings.runtime).toBe("nodejs");
      expect(result.settings.startCommand).toBeNull();
      expect(result.isUncertain).toBe(true);
      expect(result.validationError).toContain("requires a non-empty startCommand");
    });

    it("preserves explicit build and start commands from railway.json without overwriting", () => {
      fs.writeFileSync(
        path.join(tempDir, "package.json"),
        JSON.stringify({
          name: "railway-override",
          scripts: { start: "node server.js" }
        })
      );
      fs.writeFileSync(
        path.join(tempDir, "railway.json"),
        JSON.stringify({
          build: { buildCommand: "custom-build-cmd" },
          deploy: { startCommand: "custom-start-cmd", healthcheckPath: "/custom-health" }
        })
      );

      const analysis = createMockAnalysis(tempDir);
      const result = inferBackendHostingBuildSettings(analysis);
      expect(result.settings.buildCommand).toBe("custom-build-cmd");
      expect(result.settings.startCommand).toBe("custom-start-cmd");
    });

    it("preserves explicit build and start commands from render.yaml without overwriting", () => {
      fs.writeFileSync(
        path.join(tempDir, "package.json"),
        JSON.stringify({
          name: "render-override",
          scripts: { start: "node server.js" }
        })
      );
      fs.writeFileSync(
        path.join(tempDir, "render.yaml"),
        "services:\n  - type: web\n    buildCommand: render-build-cmd\n    startCommand: render-start-cmd\n"
      );

      const analysis = createMockAnalysis(tempDir);
      const result = inferBackendHostingBuildSettings(analysis);
      expect(result.settings.buildCommand).toBe("render-build-cmd");
      expect(result.settings.startCommand).toBe("render-start-cmd");
    });
  });

  // --------------------------------------------------------------------------
  // 5. Port-Binding Analysis & Warnings
  // --------------------------------------------------------------------------
  describe("5. Port-Binding Analysis", () => {
    it("detects dynamic PORT in Node.js server (process.env.PORT)", () => {
      fs.writeFileSync(
        path.join(tempDir, "server.js"),
        'const port = process.env.PORT || 3000;\napp.listen(port, () => console.log("running"));\n'
      );

      const portEvidence = analyzePortBinding(tempDir);
      expect(portEvidence.isDynamic).toBe(true);
      expect(portEvidence.isLocalhostOnly).toBe(false);
      expect(portEvidence.warnings).toHaveLength(0);
    });

    it("detects dynamic PORT in Python server (os.environ.get('PORT'))", () => {
      fs.writeFileSync(
        path.join(tempDir, "main.py"),
        'import os\nport = int(os.environ.get("PORT", 8000))\nuvicorn.run(app, host="0.0.0.0", port=port)\n'
      );

      const portEvidence = analyzePortBinding(tempDir);
      expect(portEvidence.isDynamic).toBe(true);
      expect(portEvidence.isWildcardBinding).toBe(true);
      expect(portEvidence.isLocalhostOnly).toBe(false);
    });

    it("detects dynamic PORT in Java Spring application.properties", () => {
      const resDir = path.join(tempDir, "src", "main", "resources");
      fs.mkdirSync(resDir, { recursive: true });
      fs.writeFileSync(path.join(resDir, "application.properties"), "server.port=${PORT:8080}\nserver.address=0.0.0.0\n");

      const portEvidence = analyzePortBinding(tempDir);
      expect(portEvidence.isDynamic).toBe(true);
      expect(portEvidence.isWildcardBinding).toBe(true);
      expect(portEvidence.isLocalhostOnly).toBe(false);
    });

    it("flags hardcoded static port without dynamic fallback and generates warning", () => {
      fs.writeFileSync(
        path.join(tempDir, "server.js"),
        'app.listen(8080, () => console.log("listening on 8080"));\n'
      );

      const portEvidence = analyzePortBinding(tempDir);
      expect(portEvidence.configuredPort).toBe(8080);
      expect(portEvidence.isDynamic).toBe(false);
      expect(portEvidence.warnings.some((w) => w.includes("Hardcoded static port 8080 detected"))).toBe(true);
    });

    it("detects localhost-only binding (127.0.0.1) and generates critical warning", () => {
      fs.writeFileSync(
        path.join(tempDir, "server.js"),
        'const port = process.env.PORT || 3000;\napp.listen(port, "127.0.0.1", () => {});\n'
      );

      const portEvidence = analyzePortBinding(tempDir);
      expect(portEvidence.isDynamic).toBe(true);
      expect(portEvidence.isLocalhostOnly).toBe(true);
      expect(portEvidence.warnings.some((w) => w.includes("Localhost-only binding detected"))).toBe(true);

      // In validation: localhost-only produces validation error
      const mockSettings: BackendHostingBuildSettings = {
        runtime: "nodejs",
        framework: "express",
        runtimeVersion: null,
        packageManager: "npm",
        installCommand: "npm install",
        buildCommand: null,
        startCommand: "npm start",
        rootDirectory: null,
        outputDirectory: null,
        dockerfilePath: null,
        portConfig: portEvidence,
        healthCheck: { path: null, confidence: "none", evidence: [] },
        environmentRequirements: [],
        isUncertain: false,
        warnings: portEvidence.warnings
      };
      const validation = validateBackendBuildSettings(mockSettings);
      expect(validation.valid).toBe(false);
      expect(validation.errors.some((e) => e.includes("Localhost-only host binding"))).toBe(true);
    });

    it("detects localhost string binding ('localhost')", () => {
      fs.writeFileSync(
        path.join(tempDir, "server.js"),
        'app.listen(3000, "localhost", () => {});\n'
      );

      const portEvidence = analyzePortBinding(tempDir);
      expect(portEvidence.isLocalhostOnly).toBe(true);
    });

    it("detects wildcard 0.0.0.0 host binding", () => {
      fs.writeFileSync(
        path.join(tempDir, "server.js"),
        'app.listen(3000, "0.0.0.0", () => {});\n'
      );

      const portEvidence = analyzePortBinding(tempDir);
      expect(portEvidence.isWildcardBinding).toBe(true);
      expect(portEvidence.isLocalhostOnly).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  // 6. Health-Check Route Detection & False-Positive Prevention
  // --------------------------------------------------------------------------
  describe("6. Health-Check Route Detection", () => {
    it("detects explicit GET /health route in Express", () => {
      fs.writeFileSync(
        path.join(tempDir, "server.js"),
        'app.get("/health", (req, res) => res.json({ status: "ok" }));\n'
      );

      const result = detectHealthCheckRoute(tempDir);
      expect(result.path).toBe("/health");
      expect(result.confidence).toBe("exact");
      expect(result.evidence[0]).toContain('Found explicit route handler "/health"');
    });

    it("detects explicit GET /healthz route in Fastify", () => {
      fs.writeFileSync(
        path.join(tempDir, "app.js"),
        'fastify.get("/healthz", async (req, reply) => ({ ok: true }));\n'
      );

      const result = detectHealthCheckRoute(tempDir);
      expect(result.path).toBe("/healthz");
      expect(result.confidence).toBe("exact");
    });

    it("detects explicit @Get('/health') in NestJS", () => {
      fs.writeFileSync(
        path.join(tempDir, "health.controller.ts"),
        '@Controller("health")\nexport class HealthController {\n  @Get()\n  check() { return { status: "ok" }; }\n  @Get("/healthz")\n  checkZ() {}\n}\n'
      );

      const result = detectHealthCheckRoute(tempDir);
      expect(result.path).toBe("/healthz");
      expect(result.confidence).toBe("exact");
    });

    it("detects explicit route in Python FastAPI (@app.get('/health'))", () => {
      fs.writeFileSync(
        path.join(tempDir, "main.py"),
        '@app.get("/health")\ndef health():\n    return {"status": "ok"}\n'
      );

      const result = detectHealthCheckRoute(tempDir);
      expect(result.path).toBe("/health");
      expect(result.confidence).toBe("exact");
    });

    it("detects Spring Boot Actuator health endpoint from pom.xml", () => {
      fs.writeFileSync(
        path.join(tempDir, "pom.xml"),
        '<dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-actuator</artifactId></dependency>'
      );

      const result = detectHealthCheckRoute(tempDir);
      expect(result.path).toBe("/actuator/health");
      expect(result.confidence).toBe("exact");
    });

    it("prevents false positive from comment lines containing /health", () => {
      fs.writeFileSync(
        path.join(tempDir, "server.js"),
        '// TODO: add app.get("/health", ...) in the future\n/* app.get("/healthz") */\n# app.get("/health")\napp.get("/users", () => {});\n'
      );

      const result = detectHealthCheckRoute(tempDir);
      expect(result.path).toBeNull();
      expect(result.confidence).toBe("none");
      expect(result.evidence).toHaveLength(0);
    });

    it("prevents false positive from test files containing /health", () => {
      fs.writeFileSync(
        path.join(tempDir, "server.test.ts"),
        'test("GET /health returns 200", () => { request(app).get("/health"); });\n'
      );

      const result = detectHealthCheckRoute(tempDir);
      expect(result.path).toBeNull();
      expect(result.confidence).toBe("none");
    });
  });

  // --------------------------------------------------------------------------
  // 7. Environment Requirements Extraction & Secret Redaction
  // --------------------------------------------------------------------------
  describe("7. Environment Requirements Extraction & Secret Redaction", () => {
    it("extracts environment variable keys without secret values", () => {
      fs.writeFileSync(
        path.join(tempDir, "server.js"),
        'const dbUrl = process.env.DATABASE_URL;\nconst jwt = process.env["JWT_SECRET"];\nconst port = process.env.PORT;\n'
      );
      fs.writeFileSync(
        path.join(tempDir, ".env.example"),
        "STRIPE_API_KEY=sk_test_placeholder\nREDIS_HOST=localhost\n"
      );

      const envs = extractBackendEnvironmentRequirements(tempDir);
      expect(envs).toContain("DATABASE_URL");
      expect(envs).toContain("JWT_SECRET");
      expect(envs).toContain("STRIPE_API_KEY");
      expect(envs).toContain("REDIS_HOST");
      // Standard system env var PORT should be excluded
      expect(envs).not.toContain("PORT");
      // All extracted items must be strictly keys, never values
      for (const key of envs) {
        expect(key).not.toContain("sk_test_placeholder");
        expect(key).not.toContain("=");
      }
    });

    it("never reads or exposes real secret files (.env, .env.local)", () => {
      fs.writeFileSync(path.join(tempDir, ".env"), "REAL_SECRET_PASSWORD=supersecretvalue123\n");
      fs.writeFileSync(path.join(tempDir, "server.js"), "const key = process.env.APP_KEY;\n");

      const envs = extractBackendEnvironmentRequirements(tempDir);
      expect(envs).toContain("APP_KEY");
      // Real secret file .env must not have been read
      expect(envs).not.toContain("REAL_SECRET_PASSWORD");
      for (const key of envs) {
        expect(key).not.toContain("supersecretvalue123");
      }
    });

    it("sanitizes environment variable keys and deduplicates cleanly", () => {
      const sanitized = sanitizeBackendEnvRequirements([
        "  DATABASE_URL  ",
        "DATABASE_URL",
        "REDIS_URL",
        "INVALID-KEY-WITH-DASH",
        "123_STARTS_WITH_NUMBER",
        "API_SECRET_KEY"
      ]);

      expect(sanitized).toEqual(["API_SECRET_KEY", "DATABASE_URL", "REDIS_URL"]);
    });
  });
});
