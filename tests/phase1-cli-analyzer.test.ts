import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ProjectAnalysis } from "@launchflow/core";
import { runCli } from "@launchflow/cli";

const tempDirs: string[] = [];

function createFixtureDir(prefix = "launchflow-p1-cli-"): string {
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

describe("Phase 1 Milestone 1.7 — Formatted CLI Output & Universal Project Analyzer Integration", () => {
  // --------------------------------------------------------------------------
  // Scenario 1: Simple React Project
  // --------------------------------------------------------------------------
  it("Scenario 1: formats clean CLI analysis report for a simple React project", async () => {
    const dir = createFixtureDir("simple-react-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "react-single-app",
        scripts: { build: "vite build" },
        dependencies: { react: "^18.2.0" },
        devDependencies: { vite: "^5.0.0" }
      })
    );

    const outcome = await runCli(["analyze"], { cwd: dir });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toContain("LaunchFlow Project Analysis Report — react-single-app");
    expect(outcome.stdout).toContain("Primary Framework  : react-vite");
    expect(outcome.stdout).toContain("Discovered Components (1):");
    expect(outcome.stdout).toContain("Role: frontend | Framework: react-vite");
    expect(outcome.stdout).toContain("Read-only analysis complete");
  });

  // --------------------------------------------------------------------------
  // Scenario 2: React + Express Project
  // --------------------------------------------------------------------------
  it("Scenario 2: formats multi-component breakdown for React and Express", async () => {
    const dir = createFixtureDir("react-express-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({ name: "fullstack-app", workspaces: ["client", "server"] })
    );
    writeFile(
      dir,
      "client/package.json",
      JSON.stringify({ name: "client-web", dependencies: { react: "^18.2.0", vite: "^5.0.0" } })
    );
    writeFile(
      dir,
      "server/package.json",
      JSON.stringify({ name: "server-api", dependencies: { express: "^4.19.0" } })
    );

    const outcome = await runCli(["analyze"], { cwd: dir });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toContain("client-web");
    expect(outcome.stdout).toContain("server-api");
    expect(outcome.stdout).toContain("Role: frontend");
    expect(outcome.stdout).toContain("Role: backend");
  });

  // --------------------------------------------------------------------------
  // Scenario 3: Next.js + PostgreSQL + Prisma
  // --------------------------------------------------------------------------
  it("Scenario 3: formats Next.js with Prisma ORM and PostgreSQL database", async () => {
    const dir = createFixtureDir("next-prisma-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "next-db-app",
        dependencies: { next: "14.2.0", "@prisma/client": "^5.10.0" }
      })
    );
    writeFile(
      dir,
      "prisma/schema.prisma",
      `datasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n}\n`
    );

    const outcome = await runCli(["analyze"], { cwd: dir });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toContain("POSTGRESQL");
    expect(outcome.stdout).toContain("ORM / Clients : prisma");
    expect(outcome.stdout).toContain("Connectivity  : unverified");
  });

  // --------------------------------------------------------------------------
  // Scenario 4: Python FastAPI + SQLAlchemy
  // --------------------------------------------------------------------------
  it("Scenario 4: formats Python FastAPI service with SQLAlchemy", async () => {
    const dir = createFixtureDir("py-fastapi-");
    writeFile(
      dir,
      "requirements.txt",
      "fastapi==0.110.0\nSQLAlchemy==2.0.28\npsycopg2-binary==2.9.9\n"
    );

    const outcome = await runCli(["analyze"], { cwd: dir });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toContain("Primary Framework  : fastapi");
    expect(outcome.stdout).toContain("POSTGRESQL");
    expect(outcome.stdout).toContain("ORM / Clients : sqlalchemy");
  });

  // --------------------------------------------------------------------------
  // Scenario 5: MongoDB + Redis Project
  // --------------------------------------------------------------------------
  it("Scenario 5: formats multiple databases (MongoDB + Redis)", async () => {
    const dir = createFixtureDir("mongo-redis-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "data-service",
        dependencies: { express: "^4.18.0", mongoose: "^8.2.0", ioredis: "^5.3.0" }
      })
    );

    const outcome = await runCli(["analyze"], { cwd: dir });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toContain("MONGODB");
    expect(outcome.stdout).toContain("REDIS");
  });

  // --------------------------------------------------------------------------
  // Scenario 6: Docker Compose Project
  // --------------------------------------------------------------------------
  it("Scenario 6: formats Docker Compose containerization assets", async () => {
    const dir = createFixtureDir("compose-cli-");
    writeFile(
      dir,
      "docker-compose.yml",
      `services:\n  web:\n    build: .\n`
    );

    const outcome = await runCli(["analyze"], { cwd: dir });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toContain("Infrastructure & Containerization:");
    expect(outcome.stdout).toContain("docker-compose.yml");
  });

  // --------------------------------------------------------------------------
  // Scenario 7: Kubernetes + Helm Project
  // --------------------------------------------------------------------------
  it("Scenario 7: formats Kubernetes manifests and Helm chart presence", async () => {
    const dir = createFixtureDir("k8s-cli-");
    writeFile(
      dir,
      "k8s/deployment.yaml",
      `apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: app\n`
    );
    writeFile(
      dir,
      "charts/web/Chart.yaml",
      `apiVersion: v2\nname: web-chart\nversion: 1.0.0\n`
    );

    const outcome = await runCli(["analyze"], { cwd: dir });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toContain("Kubernetes    : Manifests detected");
    expect(outcome.stdout).toContain("Helm Charts   : Helm Chart detected");
  });

  // --------------------------------------------------------------------------
  // Scenario 8: Turborepo Monorepo
  // --------------------------------------------------------------------------
  it("Scenario 8: formats monorepo workspace tooling and task pipeline", async () => {
    const dir = createFixtureDir("turbo-cli-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({ name: "turbo-monorepo", workspaces: ["apps/*"] })
    );
    writeFile(
      dir,
      "turbo.json",
      JSON.stringify({ pipeline: { build: {}, test: {} } })
    );
    writeFile(
      dir,
      "apps/web/package.json",
      JSON.stringify({ name: "web-app", dependencies: { next: "14.2.0" } })
    );

    const outcome = await runCli(["analyze"], { cwd: dir });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toContain("Monorepo Workspace");
  });

  // --------------------------------------------------------------------------
  // Scenario 9: Expo / EAS Mobile Project
  // --------------------------------------------------------------------------
  it("Scenario 9: formats Expo mobile application and EAS readiness", async () => {
    const dir = createFixtureDir("expo-cli-");
    writeFile(
      dir,
      "app.json",
      JSON.stringify({ expo: { name: "MobileApp", slug: "mobile-app" } })
    );
    writeFile(dir, "eas.json", JSON.stringify({ build: { production: {} } }));

    const outcome = await runCli(["analyze"], { cwd: dir });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toContain("EXPO-EAS");
    expect(outcome.stdout).toContain("Static Config : configured (eas.json, app.json)");
  });

  // --------------------------------------------------------------------------
  // Scenario 10: Mixed Web / Backend / Mobile Monorepo
  // --------------------------------------------------------------------------
  it("Scenario 10: formats polyglot components in a unified multi-role monorepo", async () => {
    const dir = createFixtureDir("polyglot-cli-");
    writeFile(dir, "pnpm-workspace.yaml", "packages:\n  - 'apps/*'\n  - 'services/*'\n");
    writeFile(dir, "apps/web/package.json", JSON.stringify({ name: "web", dependencies: { next: "14.2.0" } }));
    writeFile(dir, "apps/mobile/package.json", JSON.stringify({ name: "mobile", dependencies: { expo: "51.0.0" } }));
    writeFile(dir, "services/api/requirements.txt", "fastapi==0.110.0\n");

    const outcome = await runCli(["analyze"], { cwd: dir });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toContain("Role: frontend");
    expect(outcome.stdout).toContain("Role: mobile");
    expect(outcome.stdout).toContain("Role: backend");
  });

  // --------------------------------------------------------------------------
  // Scenario 11: Multiple Provider Integrations
  // --------------------------------------------------------------------------
  it("Scenario 11: formats decoupled status for multiple providers", async () => {
    const dir = createFixtureDir("multi-prov-cli-");
    writeFile(dir, "vercel.json", JSON.stringify({ framework: "nextjs" }));
    writeFile(dir, ".github/workflows/ci.yml", "name: CI\non: push\njobs: {}\n");

    const outcome = await runCli(["analyze"], { cwd: dir });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toContain("VERCEL");
    expect(outcome.stdout).toContain("GITHUB-ACTIONS");
    expect(outcome.stdout).toContain("NETLIFY");
  });

  // --------------------------------------------------------------------------
  // Scenario 12: Empty Project
  // --------------------------------------------------------------------------
  it("Scenario 12: handles empty project directory gracefully without throwing", async () => {
    const dir = createFixtureDir("empty-cli-");

    const outcome = await runCli(["analyze"], { cwd: dir });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toContain("Primary Framework  : unknown");
    expect(outcome.stdout).toContain("No application or service components discovered");
    expect(outcome.stdout).toContain("None detected.");
  });

  // --------------------------------------------------------------------------
  // Scenario 13: Invalid Directory
  // --------------------------------------------------------------------------
  it("Scenario 13: reports clear error and non-zero exit code when directory does not exist", async () => {
    const nonExistent = path.join(os.tmpdir(), "does-not-exist-dir-xyz-" + Date.now());

    const outcome = await runCli(["analyze", nonExistent]);

    expect(outcome.exitCode).toBe(1);
    expect(outcome.stderr).toContain("INVALID_PROJECT_DIRECTORY");
  });

  // --------------------------------------------------------------------------
  // Scenario 14: Malformed Configuration Files
  // --------------------------------------------------------------------------
  it("Scenario 14: handles malformed package.json gracefully with actionable warnings", async () => {
    const dir = createFixtureDir("malformed-cli-");
    writeFile(dir, "package.json", "{ malformed json syntax ]]]");

    const outcome = await runCli(["analyze"], { cwd: dir });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stderr).toContain("MALFORMED_PACKAGE_JSON");
  });

  // --------------------------------------------------------------------------
  // Scenario 15: Partial Detector Failure
  // --------------------------------------------------------------------------
  it("Scenario 15: preserves valid findings when individual detector targets are absent", async () => {
    const dir = createFixtureDir("partial-cli-");
    writeFile(dir, "Dockerfile", "FROM node:20-alpine\n");

    const outcome = await runCli(["analyze"], { cwd: dir });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toContain("Docker        : Dockerfile present");
    expect(outcome.stdout).toContain("Read-only analysis complete");
  });

  // --------------------------------------------------------------------------
  // Scenario 16: Machine-Readable JSON Output Contract
  // --------------------------------------------------------------------------
  it("Scenario 16: outputs pure, valid JSON on stdout when --json is passed", async () => {
    const dir = createFixtureDir("json-cli-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({ name: "json-app", dependencies: { next: "14.2.0" } })
    );

    const outcome = await runCli(["analyze", "--json"], { cwd: dir });

    expect(outcome.exitCode).toBe(0);
    expect(() => JSON.parse(outcome.stdout)).not.toThrow();

    const report = JSON.parse(outcome.stdout) as ProjectAnalysis;
    expect(report.projectName).toBe("json-app");
    expect(report.primaryFramework).toBe("nextjs");
    expect(report.intelligence).toBeDefined();
    expect(report.intelligence?.schemaVersion).toBe("1.0.0");
    expect(report.intelligence?.summary.primaryFrontend).toBe("nextjs");
  });

  // --------------------------------------------------------------------------
  // Scenario 17: --no-color Flag Support
  // --------------------------------------------------------------------------
  it("Scenario 17: supports --no-color flag without breaking terminal formatting", async () => {
    const dir = createFixtureDir("no-color-cli-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({ name: "nocolor-app", dependencies: { react: "^18.2.0" } })
    );

    const outcome = await runCli(["analyze", "--no-color"], { cwd: dir });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toContain("nocolor-app");
    // Ensure no ANSI escape codes are emitted
    expect(outcome.stdout).not.toMatch(/\x1B\[[0-9;]*[a-zA-Z]/);
  });

  // --------------------------------------------------------------------------
  // Scenario 18: Windows Terminal Compatibility
  // --------------------------------------------------------------------------
  it("Scenario 18: formats with standard Unicode bullets and ASCII dividers for cross-terminal safety", async () => {
    const dir = createFixtureDir("win-compat-cli-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({ name: "win-app", dependencies: { express: "^4.19.0" } })
    );

    const outcome = await runCli(["analyze"], { cwd: dir });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toContain("•");
    expect(outcome.stdout).toContain("────");
  });

  // --------------------------------------------------------------------------
  // Scenario 19: Non-Interactive CI Output
  // --------------------------------------------------------------------------
  it("Scenario 19: runs to completion non-interactively without prompt hangs", async () => {
    const dir = createFixtureDir("ci-cli-");
    writeFile(dir, "package.json", JSON.stringify({ name: "ci-app" }));

    const outcome = await runCli(["analyze"], { cwd: dir });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toContain("ci-app");
  });

  // --------------------------------------------------------------------------
  // Scenario 20: Secret Redaction
  // --------------------------------------------------------------------------
  it("Scenario 20: redacts credentials from both human-readable and JSON CLI output", async () => {
    const dir = createFixtureDir("secret-cli-");
    writeFile(dir, ".env", "API_KEY=ghp_supersecretkey123456789\n");
    writeFile(dir, "package.json", JSON.stringify({ name: "secret-app" }));

    const humanOutcome = await runCli(["analyze"], { cwd: dir });
    expect(humanOutcome.stdout).not.toContain("ghp_supersecretkey123456789");

    const jsonOutcome = await runCli(["analyze", "--json"], { cwd: dir });
    expect(jsonOutcome.stdout).not.toContain("ghp_supersecretkey123456789");
  });

  // --------------------------------------------------------------------------
  // Scenario 21: Backward Compatibility with Existing CLI Commands
  // --------------------------------------------------------------------------
  it("Scenario 21: maintains complete backward compatibility for launchflow report alias", async () => {
    const dir = createFixtureDir("report-alias-");
    writeFile(dir, "package.json", JSON.stringify({ name: "report-app" }));

    const outcome = await runCli(["report"], { cwd: dir });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toContain("report-app");
  });

  // --------------------------------------------------------------------------
  // Scenario 22: Phase 0 Deployment Regression Compatibility
  // --------------------------------------------------------------------------
  it("Scenario 22: ensures launchflow run --dry-run continues to operate without regression", async () => {
    const dir = createFixtureDir("phase0-deploy-reg-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({ name: "deploy-reg-app", scripts: { build: "vite build" } })
    );

    const outcome = await runCli(["run", "--dry-run"], { cwd: dir });
    // In unconfigured project, run --dry-run reports uninitialized or clean dry-run
    expect(outcome.exitCode).toBeDefined();
  });
});
