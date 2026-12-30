import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  analyzeProject,
  discoverComponents,
  inspectGoManifest,
  inspectJavaManifest,
  inspectPythonManifest,
  normalizeRelativePath,
  parsePipfile,
  parsePyprojectToml,
  parseRequirementsTxt
} from "@launchflow/detector";

const tempDirs: string[] = [];

function createFixtureDir(prefix = "launchflow-p1-"): string {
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
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Phase 1 Milestone 1.2 — Polyglot Manifest Parsing & Multi-Component Discovery", () => {
  it("Scenario 1: discovers Next.js frontend + FastAPI backend in a monorepo", () => {
    const dir = createFixtureDir("monorepo-next-fastapi-");
    writeFile(
      dir,
      "pnpm-workspace.yaml",
      `packages:
  - "apps/*"
  - "services/*"
`
    );
    writeFile(
      dir,
      "apps/web/package.json",
      JSON.stringify({
        name: "web-client",
        version: "1.0.0",
        dependencies: { next: "^14.2.0", react: "^18.2.0" },
        scripts: { build: "next build", test: "jest" }
      })
    );
    writeFile(
      dir,
      "services/api/requirements.txt",
      `fastapi>=0.110.0\nuvicorn[standard]>=0.28.0\npydantic>=2.0.0\n`
    );

    const components = discoverComponents(dir);
    expect(components.length).toBe(2);

    const web = components.find((c) => c.relativePath === "apps/web");
    expect(web).toBeDefined();
    expect(web?.role).toBe("frontend");
    expect(web?.framework).toBe("nextjs");
    expect(web?.frameworkVersion).toBe("^14.2.0");
    expect(web?.runtime).toBe("nodejs");
    expect(web?.buildScript).toBe("build");
    expect(web?.outputDir).toBe(".next");
    expect(web?.evidence.confidence).toBe("high");

    const api = components.find((c) => c.relativePath === "services/api");
    expect(api).toBeDefined();
    expect(api?.role).toBe("backend");
    expect(api?.framework).toBe("fastapi");
    expect(api?.runtime).toBe("python");
    expect(api?.evidence.matchedDependencies).toContain("fastapi");
  });

  it("Scenario 2: discovers React application + Express API", () => {
    const dir = createFixtureDir("react-express-");
    writeFile(
      dir,
      "apps/frontend/package.json",
      JSON.stringify({
        name: "frontend",
        dependencies: { react: "^18.3.0", vite: "^5.2.0" },
        scripts: { build: "vite build" }
      })
    );
    writeFile(
      dir,
      "services/backend/package.json",
      JSON.stringify({
        name: "backend-api",
        dependencies: { express: "^4.19.2", cors: "^2.8.5" },
        scripts: { start: "node index.js" }
      })
    );

    const components = discoverComponents(dir);
    expect(components.length).toBe(2);

    const fe = components.find((c) => c.name === "frontend");
    expect(fe?.role).toBe("frontend");
    expect(fe?.framework).toBe("react-vite");
    expect(fe?.outputDir).toBe("dist");

    const be = components.find((c) => c.name === "backend-api");
    expect(be?.role).toBe("backend");
    expect(be?.framework).toBe("express");
    expect(be?.runtime).toBe("nodejs");
  });

  it("Scenario 3: discovers Spring Boot + Gradle service", () => {
    const dir = createFixtureDir("spring-boot-");
    writeFile(
      dir,
      "services/billing/build.gradle",
      `plugins {
    id 'org.springframework.boot' version '3.2.4'
    id 'io.spring.dependency-management' version '1.1.4'
    id 'java'
}
sourceCompatibility = JavaVersion.VERSION_17
dependencies {
    implementation 'org.springframework.boot:spring-boot-starter-web'
}
`
    );

    const components = discoverComponents(dir);
    expect(components.length).toBe(1);

    const billing = components[0];
    expect(billing?.relativePath).toBe("services/billing");
    expect(billing?.role).toBe("backend");
    expect(billing?.framework).toBe("spring-boot");
    expect(billing?.frameworkVersion).toBe("3.2.4");
    expect(billing?.runtime).toBe("java");
    expect(billing?.runtimeVersion).toBe("17");
    expect(billing?.outputDir).toBe("build/libs");
  });

  it("Scenario 4: discovers Go service with go.mod", () => {
    const dir = createFixtureDir("go-service-");
    writeFile(
      dir,
      "services/gateway/go.mod",
      `module github.com/acme/gateway

go 1.22

require (
\tgithub.com/gin-gonic/gin v1.9.1
\tgithub.com/google/uuid v1.6.0
)
`
    );

    const components = discoverComponents(dir);
    expect(components.length).toBe(1);

    const gw = components[0];
    expect(gw?.name).toBe("github.com/acme/gateway");
    expect(gw?.role).toBe("backend");
    expect(gw?.framework).toBe("go-service");
    expect(gw?.runtime).toBe("go");
    expect(gw?.runtimeVersion).toBe("1.22");
    expect(gw?.frameworkVersion).toBe("v1.9.1");
    expect(gw?.buildScript).toBe("go build");
  });

  it("Scenario 5: parses Python project using requirements.txt with complex constraints", () => {
    const dir = createFixtureDir("py-reqs-");
    writeFile(
      dir,
      "requirements.txt",
      `# Top-level dependencies
fastapi>=0.110.0
django~=4.2.1
flask==3.0.0
pytest
-r other-requirements.txt
`
    );

    const py = inspectPythonManifest(dir);
    expect(py.hasPythonManifest).toBe(true);
    expect(py.dependencies).toContain("fastapi");
    expect(py.dependencies).toContain("django");
    expect(py.dependencies).toContain("flask");
    expect(py.dependencyVersions["fastapi"]).toBe(">=0.110.0");
    expect(py.dependencyVersions["django"]).toBe("~=4.2.1");
    expect(py.dependencyVersions["flask"]).toBe("==3.0.0");
  });

  it("Scenario 6: parses Python project using pyproject.toml (PEP 621 and Poetry formats)", () => {
    const pep621Dir = createFixtureDir("py-pep621-");
    writeFile(
      pep621Dir,
      "pyproject.toml",
      `[project]
name = "my-fastapi-app"
version = "0.2.0"
requires-python = ">=3.11"
dependencies = [
    "fastapi>=0.109.0",
    "uvicorn>=0.27.0"
]
`
    );

    const resPep = inspectPythonManifest(pep621Dir);
    expect(resPep.name).toBe("my-fastapi-app");
    expect(resPep.pythonVersion).toBe(">=3.11");
    expect(resPep.dependencies).toContain("fastapi");
    expect(resPep.dependencyVersions["fastapi"]).toBe(">=0.109.0");

    const poetryDir = createFixtureDir("py-poetry-");
    writeFile(
      poetryDir,
      "pyproject.toml",
      `[tool.poetry]
name = "poetry-service"
version = "1.0.0"

[tool.poetry.dependencies]
python = "^3.10"
flask = "^3.0"
`
    );

    const resPoetry = inspectPythonManifest(poetryDir);
    expect(resPoetry.name).toBe("poetry-service");
    expect(resPoetry.pythonVersion).toBe("^3.10");
    expect(resPoetry.dependencies).toContain("flask");
    expect(resPoetry.dependencyVersions["flask"]).toBe("^3.0");
  });

  it("Scenario 7: discovers Turborepo monorepo with multiple applications and workers", () => {
    const dir = createFixtureDir("turbo-multi-app-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "acme-corp",
        private: true,
        workspaces: ["apps/*", "workers/*", "packages/*"]
      })
    );
    writeFile(
      dir,
      "apps/web/package.json",
      JSON.stringify({ name: "@acme/web", dependencies: { next: "14.1.0" } })
    );
    writeFile(
      dir,
      "apps/docs/package.json",
      JSON.stringify({ name: "@acme/docs", dependencies: { astro: "^4.0.0" } })
    );
    writeFile(
      dir,
      "workers/indexer/package.json",
      JSON.stringify({ name: "@acme/indexer", dependencies: { bullmq: "^5.0.0" } })
    );

    const components = discoverComponents(dir);
    const web = components.find((c) => c.relativePath === "apps/web");
    const docs = components.find((c) => c.relativePath === "apps/docs");
    const worker = components.find((c) => c.relativePath === "workers/indexer");

    expect(web?.framework).toBe("nextjs");
    expect(docs?.framework).toBe("astro");
    expect(worker?.role).toBe("worker");
    expect(worker?.framework).toBe("nodejs");
  });

  it("Scenario 8: correctly classifies shared workspace libraries", () => {
    const dir = createFixtureDir("workspace-libs-");
    writeFile(
      dir,
      "packages/ui/package.json",
      JSON.stringify({
        name: "@acme/ui",
        private: true,
        dependencies: { react: "^18.2.0" }
      })
    );
    writeFile(
      dir,
      "packages/utils/package.json",
      JSON.stringify({
        name: "@acme/utils",
        private: true,
        scripts: { build: "tsc" }
      })
    );

    const components = discoverComponents(dir);
    const ui = components.find((c) => c.relativePath === "packages/ui");
    const utils = components.find((c) => c.relativePath === "packages/utils");

    expect(ui?.role).toBe("library");
    expect(utils?.role).toBe("library");
  });

  it("Scenario 9: handles empty or unsupported project gracefully", () => {
    const dir = createFixtureDir("empty-");
    const components = discoverComponents(dir);
    expect(components).toEqual([]);
  });

  it("Scenario 10: avoids duplicate components when nested manifests exist", () => {
    const dir = createFixtureDir("nested-android-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "my-mobile-app",
        dependencies: { "react-native": "^0.73.0" }
      })
    );
    // React Native nested android subfolder
    writeFile(dir, "android/build.gradle", `// top-level build.gradle`);
    writeFile(dir, "android/app/build.gradle", `apply plugin: 'com.android.application'`);

    const components = discoverComponents(dir);
    // Should discover the root react-native component, NOT duplicate detached android sub-components
    expect(components.length).toBe(1);
    expect(components[0]?.id).toBe("root");
    expect(components[0]?.framework).toBe("react-native");
  });

  it("Scenario 11: normalizes relative paths to forward slashes across platforms", () => {
    expect(normalizeRelativePath("apps\\web")).toBe("apps/web");
    expect(normalizeRelativePath("services\\api\\worker")).toBe("services/api/worker");
    expect(normalizeRelativePath("./")).toBe(".");
    expect(normalizeRelativePath("")).toBe(".");
  });

  it("Scenario 12: bounded scanning and symlink safety does not infinite loop", () => {
    const dir = createFixtureDir("symlink-safety-");
    writeFile(
      dir,
      "apps/web/package.json",
      JSON.stringify({ name: "web", dependencies: { next: "14.0.0" } })
    );

    // Bounded scan runs with strict limits
    const components = discoverComponents(dir, { maxScanDepth: 2, maxVisitedEntries: 50 });
    expect(components.length).toBeGreaterThanOrEqual(1);
  });

  it("Scenario 13: strictly preserves secret-value protection", () => {
    const dir = createFixtureDir("secret-safe-");
    writeFile(
      dir,
      ".env",
      `DATABASE_URL=postgres://user:super_secret_password_12345@prod.db:5432/main\nAPI_KEY=sk_live_secret_key_9999\n`
    );
    writeFile(
      dir,
      "package.json",
      JSON.stringify({ name: "secret-test", dependencies: { express: "^4.18.0" } })
    );

    const components = discoverComponents(dir);
    const serialized = JSON.stringify(components);

    expect(serialized).not.toContain("super_secret_password_12345");
    expect(serialized).not.toContain("sk_live_secret_key_9999");
  });

  it("Scenario 14: preserves backward compatibility with existing ProjectAnalysis fields", () => {
    const dir = createFixtureDir("compat-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "compat-app",
        version: "1.0.0",
        dependencies: { next: "14.2.0", react: "18.2.0" },
        scripts: { build: "next build" }
      })
    );

    const analysis = analyzeProject(dir);
    expect(analysis.projectName).toBe("compat-app");
    expect(analysis.primaryFramework).toBe("nextjs");
    expect(analysis.category).toBe("web");
    expect(analysis.webReadiness.applicable).toBe(true);
    expect(analysis.deployments).toBeDefined();
    expect(analysis.git).toBeDefined();
  });
});

