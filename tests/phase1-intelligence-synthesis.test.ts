import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  analyzeProject,
  discoverComponents,
  discoverDatabases,
  discoverInfrastructure,
  discoverMonorepoIntelligence,
  discoverProviderIntegrations,
  synthesizeProjectIntelligence
} from "@launchflow/detector";

const tempDirs: string[] = [];

function createFixtureDir(prefix = "launchflow-p1-synth-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(rootDir: string, relativePath: string, content: string): void {
  const fullPath = path.join(rootDir, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, "utf8");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failure in tmp
      }
    }
  }
});

describe("Phase 1 Milestone 1.6 — Evidence Synthesizer & Universal Infrastructure Report", () => {
  // --------------------------------------------------------------------------
  // Scenario 1: Simple React Project
  // --------------------------------------------------------------------------
  it("Scenario 1: synthesizes intelligence for a simple React project", () => {
    const dir = createFixtureDir("simple-react-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "my-react-app",
        version: "1.0.0",
        scripts: { build: "vite build" },
        dependencies: { react: "^18.2.0", "react-dom": "^18.2.0" },
        devDependencies: { vite: "^5.0.0" }
      })
    );

    const report = synthesizeProjectIntelligence(dir, { providerOptions: { skipCliCheck: true } });

    expect(report.schemaVersion).toBe("1.0.0");
    expect(report.summary.primaryFrontend).toBe("react-vite");
    expect(report.summary.primaryBackend).toBe("none");
    expect(report.summary.totalComponents).toBe(1);
    expect(report.summary.detectedDatabases).toHaveLength(0);
    expect(report.components[0]?.role).toBe("frontend");
    expect(report.components[0]?.framework).toBe("react-vite");
  });

  // --------------------------------------------------------------------------
  // Scenario 2: React + Express Project
  // --------------------------------------------------------------------------
  it("Scenario 2: synthesizes multi-component React frontend and Express backend", () => {
    const dir = createFixtureDir("react-express-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "react-express-monorepo",
        workspaces: ["client", "server"]
      })
    );
    writeFile(
      dir,
      "client/package.json",
      JSON.stringify({
        name: "frontend-app",
        scripts: { build: "vite build" },
        dependencies: { react: "^18.2.0", vite: "^5.0.0" }
      })
    );
    writeFile(
      dir,
      "server/package.json",
      JSON.stringify({
        name: "backend-service",
        scripts: { start: "node index.js" },
        dependencies: { express: "^4.19.0" }
      })
    );

    const report = synthesizeProjectIntelligence(dir, { providerOptions: { skipCliCheck: true } });

    expect(report.summary.primaryFrontend).toBe("react-vite");
    expect(report.summary.primaryBackend).toBe("express");
    expect(report.components.some((c) => c.role === "frontend")).toBe(true);
    expect(report.components.some((c) => c.role === "backend")).toBe(true);
  });

  // --------------------------------------------------------------------------
  // Scenario 3: Next.js + PostgreSQL + Prisma
  // --------------------------------------------------------------------------
  it("Scenario 3: synthesizes Next.js with Prisma ORM and PostgreSQL database", () => {
    const dir = createFixtureDir("nextjs-prisma-pg-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "next-fullstack",
        dependencies: { next: "14.2.0", react: "18.3.0", "@prisma/client": "^5.10.0" },
        devDependencies: { prisma: "^5.10.0" }
      })
    );
    writeFile(
      dir,
      "prisma/schema.prisma",
      `datasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n}\n\nmodel User {\n  id Int @id\n}\n`
    );

    const report = synthesizeProjectIntelligence(dir, { providerOptions: { skipCliCheck: true } });

    expect(report.summary.primaryFrontend).toBe("nextjs");
    expect(report.summary.detectedDatabases).toContain("postgresql");
    expect(report.databases).toHaveLength(1);
    expect(report.databases[0]?.databaseType).toBe("postgresql");
    expect(report.databases[0]?.ormOrClients).toContain("prisma");
    expect(report.databases[0]?.connectivity).toBe("unverified");
  });

  // --------------------------------------------------------------------------
  // Scenario 4: Python FastAPI + PostgreSQL + SQLAlchemy
  // --------------------------------------------------------------------------
  it("Scenario 4: synthesizes Python FastAPI service with PostgreSQL and SQLAlchemy", () => {
    const dir = createFixtureDir("py-fastapi-");
    writeFile(
      dir,
      "requirements.txt",
      "fastapi==0.110.0\nuvicorn==0.28.0\nSQLAlchemy==2.0.28\npsycopg2-binary==2.9.9\n"
    );

    const report = synthesizeProjectIntelligence(dir, { providerOptions: { skipCliCheck: true } });

    expect(report.summary.primaryBackend).toBe("fastapi");
    expect(report.summary.detectedDatabases).toContain("postgresql");
    const pg = report.databases.find((d) => d.databaseType === "postgresql");
    expect(pg).toBeDefined();
    expect(pg?.ormOrClients).toContain("sqlalchemy");
  });

  // --------------------------------------------------------------------------
  // Scenario 5: MongoDB + Mongoose
  // --------------------------------------------------------------------------
  it("Scenario 5: synthesizes MongoDB database with Mongoose ODM", () => {
    const dir = createFixtureDir("mongo-mongoose-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "mongo-service",
        dependencies: { express: "^4.18.0", mongoose: "^8.2.0" }
      })
    );

    const report = synthesizeProjectIntelligence(dir, { providerOptions: { skipCliCheck: true } });

    expect(report.summary.detectedDatabases).toContain("mongodb");
    const mongo = report.databases.find((d) => d.databaseType === "mongodb");
    expect(mongo).toBeDefined();
    expect(mongo?.ormOrClients).toContain("mongoose");
  });

  // --------------------------------------------------------------------------
  // Scenario 6: PostgreSQL + Redis Multi-Database Project
  // --------------------------------------------------------------------------
  it("Scenario 6: preserves multiple distinct databases in one project", () => {
    const dir = createFixtureDir("multi-db-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "multi-db-app",
        dependencies: {
          express: "^4.18.0",
          pg: "^8.11.0",
          ioredis: "^5.3.0"
        }
      })
    );

    const report = synthesizeProjectIntelligence(dir, { providerOptions: { skipCliCheck: true } });

    expect(report.summary.detectedDatabases).toContain("postgresql");
    expect(report.summary.detectedDatabases).toContain("redis");
    expect(report.databases.length).toBeGreaterThanOrEqual(2);
  });

  // --------------------------------------------------------------------------
  // Scenario 7: Docker Compose with Multiple Services
  // --------------------------------------------------------------------------
  it("Scenario 7: synthesizes Docker Compose services into infrastructure intelligence", () => {
    const dir = createFixtureDir("docker-compose-multi-");
    writeFile(
      dir,
      "docker-compose.yml",
      `services:\n  web:\n    build: ./client\n    ports:\n      - "3000:3000"\n  api:\n    build: ./server\n    depends_on:\n      - db\n  db:\n    image: postgres:16-alpine\n`
    );

    const report = synthesizeProjectIntelligence(dir, { providerOptions: { skipCliCheck: true } });

    expect(report.infrastructure.docker.hasDockerCompose).toBe(true);
    expect(report.infrastructure.docker.composeFiles).toContain("docker-compose.yml");
  });

  // --------------------------------------------------------------------------
  // Scenario 8: Kubernetes + Helm Project
  // --------------------------------------------------------------------------
  it("Scenario 8: synthesizes Kubernetes manifests and Helm chart intelligence", () => {
    const dir = createFixtureDir("k8s-helm-");
    writeFile(
      dir,
      "k8s/deployment.yaml",
      `apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web-app\nspec:\n  replicas: 3\n`
    );
    writeFile(
      dir,
      "chart/Chart.yaml",
      `apiVersion: v2\nname: web-chart\nversion: 1.0.0\n`
    );

    const report = synthesizeProjectIntelligence(dir, { providerOptions: { skipCliCheck: true } });

    expect(report.infrastructure.kubernetes.detected).toBe(true);
    expect(report.infrastructure.kubernetes.hasHelmChart).toBe(true);
  });

  // --------------------------------------------------------------------------
  // Scenario 9: Supabase / Firebase BaaS Project
  // --------------------------------------------------------------------------
  it("Scenario 9: synthesizes Supabase and Firebase Backend-as-a-Service components", () => {
    const dir = createFixtureDir("baas-project-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "baas-client",
        dependencies: { "@supabase/supabase-js": "^2.39.0", firebase: "^10.8.0" }
      })
    );
    writeFile(dir, "supabase/config.toml", `project_id = "sb_prj_demo"\n`);
    writeFile(dir, "firebase.json", JSON.stringify({ hosting: { public: "dist" } }));

    const report = synthesizeProjectIntelligence(dir, { providerOptions: { skipCliCheck: true } });

    expect(report.baas.some((b) => b.provider === "supabase")).toBe(true);
    expect(report.baas.some((b) => b.provider === "firebase")).toBe(true);
  });

  // --------------------------------------------------------------------------
  // Scenario 10: Turborepo / Nx Monorepo
  // --------------------------------------------------------------------------
  it("Scenario 10: synthesizes Monorepo workspace tooling, tasks, and package graph", () => {
    const dir = createFixtureDir("turborepo-monorepo-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "mono-root",
        private: true,
        workspaces: ["apps/*", "packages/*"]
      })
    );
    writeFile(
      dir,
      "turbo.json",
      JSON.stringify({
        pipeline: {
          build: { dependsOn: ["^build"], outputs: ["dist/**"] },
          test: { dependsOn: ["build"] }
        }
      })
    );
    writeFile(
      dir,
      "apps/web/package.json",
      JSON.stringify({ name: "@mono/web", dependencies: { next: "14.2.0" } })
    );
    writeFile(
      dir,
      "packages/ui/package.json",
      JSON.stringify({ name: "@mono/ui", dependencies: { react: "18.3.0" } })
    );

    const report = synthesizeProjectIntelligence(dir, { providerOptions: { skipCliCheck: true } });

    expect(report.monorepo.isMonorepo).toBe(true);
    expect(report.monorepo.tool).toBe("turborepo");
    expect(report.monorepo.pipelineTasks).toContain("build");
    expect(report.monorepo.pipelineTasks).toContain("test");
  });

  // --------------------------------------------------------------------------
  // Scenario 11: Expo / EAS Mobile Project
  // --------------------------------------------------------------------------
  it("Scenario 11: synthesizes Expo mobile project and EAS integration state", () => {
    const dir = createFixtureDir("expo-eas-synth-");
    writeFile(
      dir,
      "app.json",
      JSON.stringify({
        expo: {
          name: "MobileApp",
          slug: "mobile-app",
          owner: "company",
          extra: { eas: { projectId: "eas-prj-987" } }
        }
      })
    );
    writeFile(dir, "eas.json", JSON.stringify({ build: { production: {} } }));

    const report = synthesizeProjectIntelligence(dir, { providerOptions: { skipCliCheck: true } });

    const eas = report.providers.find((p) => p.provider === "expo-eas");
    expect(eas).toBeDefined();
    expect(eas?.configStatus).toBe("configured");
    expect(eas?.linkage.linked).toBe(true);
    expect(eas?.linkage.remoteProjectId).toBe("eas-prj-987");
  });

  // --------------------------------------------------------------------------
  // Scenario 12: Mixed Web / Backend / Mobile Monorepo
  // --------------------------------------------------------------------------
  it("Scenario 12: accurately classifies components in a complex polyglot monorepo", () => {
    const dir = createFixtureDir("polyglot-mono-");
    writeFile(
      dir,
      "pnpm-workspace.yaml",
      `packages:\n  - 'apps/*'\n  - 'services/*'\n`
    );
    writeFile(
      dir,
      "apps/web/package.json",
      JSON.stringify({ name: "web-client", dependencies: { next: "14.2.0" } })
    );
    writeFile(
      dir,
      "apps/mobile/package.json",
      JSON.stringify({ name: "mobile-app", dependencies: { expo: "51.0.0" } })
    );
    writeFile(
      dir,
      "apps/mobile/app.json",
      JSON.stringify({ expo: { name: "mobile-app" } })
    );
    writeFile(
      dir,
      "services/api/requirements.txt",
      "fastapi==0.110.0\n"
    );

    const report = synthesizeProjectIntelligence(dir, { providerOptions: { skipCliCheck: true } });

    expect(report.components.some((c) => c.role === "frontend")).toBe(true);
    expect(report.components.some((c) => c.role === "mobile")).toBe(true);
    expect(report.components.some((c) => c.role === "backend")).toBe(true);
  });

  // --------------------------------------------------------------------------
  // Scenario 13: Multiple Providers in One Project
  // --------------------------------------------------------------------------
  it("Scenario 13: preserves multiple provider configurations without cross-pollution", () => {
    const dir = createFixtureDir("multi-provider-");
    writeFile(dir, "vercel.json", JSON.stringify({ framework: "nextjs" }));
    writeFile(dir, ".github/workflows/deploy.yml", "name: Deploy\non: push\njobs: {}\n");

    const report = synthesizeProjectIntelligence(dir, { providerOptions: { skipCliCheck: true } });

    const vercel = report.providers.find((p) => p.provider === "vercel");
    const gh = report.providers.find((p) => p.provider === "github-actions");
    const netlify = report.providers.find((p) => p.provider === "netlify");

    expect(vercel?.configStatus).toBe("configured");
    expect(gh?.configStatus).toBe("configured");
    expect(netlify?.configStatus).toBe("missing");
  });

  // --------------------------------------------------------------------------
  // Scenario 14: Missing or Incomplete Configuration
  // --------------------------------------------------------------------------
  it("Scenario 14: emits appropriate gap warnings when configurations are missing", () => {
    const dir = createFixtureDir("missing-cfg-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "missing-cfg-service",
        dependencies: { express: "^4.18.0", pg: "^8.11.0" }
      })
    );

    const report = synthesizeProjectIntelligence(dir, { providerOptions: { skipCliCheck: true } });

    expect(report.gaps.some((g) => g.domain === "cicd")).toBe(true);
    expect(report.gaps.some((g) => g.domain === "infrastructure")).toBe(true);
  });

  // --------------------------------------------------------------------------
  // Scenario 15: Unknown Provider Linkage
  // --------------------------------------------------------------------------
  it("Scenario 15: preserves 'unknown' linkage when local metadata is absent", () => {
    const dir = createFixtureDir("unknown-linkage-");
    writeFile(dir, "vercel.json", JSON.stringify({ framework: "nextjs" }));

    const report = synthesizeProjectIntelligence(dir, { providerOptions: { skipCliCheck: true } });

    const vercel = report.providers.find((p) => p.provider === "vercel");
    expect(vercel?.linkage.linked).toBe("unknown");
    expect(vercel?.linkage.remoteProjectId).toBeNull();
  });

  // --------------------------------------------------------------------------
  // Scenario 16: Conflicting Evidence
  // --------------------------------------------------------------------------
  it("Scenario 16: preserves conflicting configuration signals in provider report", () => {
    const dir = createFixtureDir("conflicted-cfg-");
    writeFile(dir, "railway.json", JSON.stringify({ project: "p1" }));
    writeFile(dir, "railway.toml", `[build]\nbuilder = "nixpacks"\n`);

    const report = synthesizeProjectIntelligence(dir, { providerOptions: { skipCliCheck: true } });

    const rw = report.providers.find((p) => p.provider === "railway");
    expect(rw?.evidence.rationale).toContain("Both railway.json and railway.toml");
  });

  // --------------------------------------------------------------------------
  // Scenario 17: Duplicate Detection Prevention
  // --------------------------------------------------------------------------
  it("Scenario 17: deduplicates repeated detections of the same database or component", () => {
    const dir = createFixtureDir("dedup-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "dedup-test",
        dependencies: { pg: "^8.11.0", "pg-hstore": "^2.3.4" }
      })
    );

    const report = synthesizeProjectIntelligence(dir, { providerOptions: { skipCliCheck: true } });

    const pgInstances = report.databases.filter((d) => d.databaseType === "postgresql");
    expect(pgInstances).toHaveLength(1);
  });

  // --------------------------------------------------------------------------
  // Scenario 18: Secret Redaction
  // --------------------------------------------------------------------------
  it("Scenario 18: strictly avoids exposing secrets or .env values in the intelligence report", () => {
    const dir = createFixtureDir("secret-safe-");
    writeFile(dir, ".env", "DATABASE_URL=postgres://supersecret:password123@prod.db.internal/app\n");
    writeFile(dir, ".env.example", "DATABASE_URL=\n");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({ name: "secret-safe-app", dependencies: { pg: "^8.11.0" } })
    );

    const report = synthesizeProjectIntelligence(dir, { providerOptions: { skipCliCheck: true } });
    const serialized = JSON.stringify(report);

    expect(serialized).not.toContain("supersecret");
    expect(serialized).not.toContain("password123");
    expect(serialized).not.toContain("prod.db.internal");
    expect(report.infrastructure.envConfiguration.envFilesPresent).toContain(".env");
    expect(report.infrastructure.envConfiguration.declaredVariableKeys).toContain("DATABASE_URL");
  });

  // --------------------------------------------------------------------------
  // Scenario 19: Windows Path Normalization
  // --------------------------------------------------------------------------
  it("Scenario 19: normalizes all component and database paths to forward slashes", () => {
    const dir = createFixtureDir("path-norm-");
    writeFile(
      dir,
      "apps/web/package.json",
      JSON.stringify({ name: "web-app", dependencies: { next: "14.2.0" } })
    );

    const report = synthesizeProjectIntelligence(dir, { providerOptions: { skipCliCheck: true } });

    for (const comp of report.components) {
      expect(comp.relativePath).not.toContain("\\");
    }
    for (const db of report.databases) {
      expect(db.relativePath).not.toContain("\\");
    }
  });

  // --------------------------------------------------------------------------
  // Scenario 20: Deterministic Repeated Analysis
  // --------------------------------------------------------------------------
  it("Scenario 20: produces byte-identical serialized intelligence across repeated executions", () => {
    const dir = createFixtureDir("deterministic-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "deterministic-app",
        dependencies: { express: "^4.19.0", pg: "^8.11.0", ioredis: "^5.3.0" }
      })
    );
    writeFile(dir, "docker-compose.yml", `services:\n  app:\n    build: .\n`);

    const report1 = synthesizeProjectIntelligence(dir, { providerOptions: { skipCliCheck: true } });
    const report2 = synthesizeProjectIntelligence(dir, { providerOptions: { skipCliCheck: true } });

    // Compare everything except the timestamp
    const clean1 = { ...report1, analyzedAt: "STATIC_TIME" };
    const clean2 = { ...report2, analyzedAt: "STATIC_TIME" };

    expect(JSON.stringify(clean1)).toBe(JSON.stringify(clean2));
  });

  // --------------------------------------------------------------------------
  // Scenario 21: Legacy ProjectAnalysis Backward Compatibility
  // --------------------------------------------------------------------------
  it("Scenario 21: populates intelligence on analyzeProject() while maintaining all legacy fields", () => {
    const dir = createFixtureDir("legacy-compat-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "legacy-compat-app",
        scripts: { build: "vite build" },
        dependencies: { react: "^18.2.0" },
        devDependencies: { vite: "^5.0.0" }
      })
    );

    const analysis = analyzeProject(dir);

    // Legacy fields preserved
    expect(analysis.projectName).toBe("legacy-compat-app");
    expect(analysis.primaryFramework).toBe("react-vite");
    expect(analysis.frameworks).toContain("react-vite");
    expect(analysis.webReadiness.ready).toBe(true);

    // Intelligence populated cleanly
    expect(analysis.intelligence).toBeDefined();
    expect(analysis.intelligence?.schemaVersion).toBe("1.0.0");
    expect(analysis.intelligence?.summary.primaryFrontend).toBe("react-vite");
    expect(analysis.intelligence?.components).toHaveLength(1);
  });

  // --------------------------------------------------------------------------
  // Scenario 22: Phase 0 Deployment Regression Compatibility
  // --------------------------------------------------------------------------
  it("Scenario 22: preserves existing Phase 0 deployment configs alongside intelligence report", () => {
    const dir = createFixtureDir("phase0-compat-");
    writeFile(dir, "vercel.json", JSON.stringify({ framework: "nextjs" }));
    writeFile(dir, "app.json", JSON.stringify({ expo: { name: "mobile" } }));

    const analysis = analyzeProject(dir);

    expect(analysis.deployments.vercel.detected).toBe(true);
    expect(analysis.deployments.expoEas.detected).toBe(true);
    expect(analysis.intelligence).toBeDefined();
    const vercel = analysis.intelligence?.providers.find((p) => p.provider === "vercel");
    expect(vercel?.configStatus).toBe("configured");
  });
});
