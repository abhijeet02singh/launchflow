import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  analyzeProject,
  isForbiddenSecretFile,
  parseGitHubOwnerRepo,
  safeReadTextFile,
  sanitizeGitRemoteUrl
} from "@launchflow/detector";

const tempDirs: string[] = [];

function createFixtureDir(prefix = "launchflow-fixture-"): string {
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

describe("@launchflow/detector — Project Analyzer", () => {
  it("detects React + Vite + TypeScript + pnpm + Vercel configuration accurately", () => {
    const dir = createFixtureDir("react-vite-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "acme-web",
        version: "1.2.0",
        scripts: {
          dev: "vite",
          build: "tsc && vite build",
          lint: "eslint .",
          test: "vitest run"
        },
        dependencies: {
          react: "^18.3.1",
          "react-dom": "^18.3.1"
        },
        devDependencies: {
          typescript: "^5.6.0",
          vite: "^5.4.0"
        }
      })
    );
    writeFile(dir, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    writeFile(dir, "tsconfig.json", "{}");
    writeFile(dir, "vercel.json", JSON.stringify({ framework: "vite" }));
    writeFile(dir, "src/App.tsx", "export const App = () => null;");

    const analysis = analyzeProject(dir);

    expect(analysis.projectName).toBe("acme-web");
    expect(analysis.category).toBe("web");
    expect(analysis.primaryFramework).toBe("react-vite");
    expect(analysis.primaryLanguage).toBe("typescript");
    expect(analysis.packageManager.name).toBe("pnpm");
    expect(analysis.packageManager.lockfile).toBe("pnpm-lock.yaml");
    expect(analysis.deployments.vercel.detected).toBe(true);
    expect(analysis.deployments.vercel.files).toContain("vercel.json");
    expect(analysis.webReadiness.applicable).toBe(true);
    expect(analysis.webReadiness.ready).toBe(true);
    expect(analysis.webReadiness.buildCommand).toBe("pnpm run build");
    expect(analysis.webReadiness.inferredOutputDir).toBe("dist");
    expect(analysis.androidReadiness.applicable).toBe(false);
  });

  it("enforces deterministic framework priority: Next.js with React + Vite installed is classified as nextjs, not react-vite", () => {
    const dir = createFixtureDir("nextjs-priority-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "next-portal",
        version: "0.1.0",
        scripts: {
          build: "next build",
          start: "next start"
        },
        dependencies: {
          next: "15.0.0",
          react: "19.0.0",
          "react-dom": "19.0.0"
        },
        devDependencies: {
          vite: "5.0.0",
          typescript: "5.6.0"
        }
      })
    );
    writeFile(dir, "yarn.lock", "# yarn lockfile v1\n");
    writeFile(dir, "netlify.toml", "[build]\n  command = 'yarn build'\n");
    writeFile(dir, ".github/workflows/ci.yml", "name: CI\n");

    const analysis = analyzeProject(dir);

    expect(analysis.primaryFramework).toBe("nextjs");
    expect(analysis.frameworks).not.toContain("react-vite");
    expect(analysis.packageManager.name).toBe("yarn");
    expect(analysis.webReadiness.inferredOutputDir).toBe(".next");
    expect(analysis.deployments.netlify.detected).toBe(true);
    expect(analysis.deployments.githubActions.detected).toBe(true);
    expect(analysis.deployments.githubActions.workflowFiles).toEqual([".github/workflows/ci.yml"]);
  });

  it("detects Expo / React Native Android projects with EAS configuration and missing prerequisites", () => {
    const dir = createFixtureDir("expo-eas-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "mobile-companion",
        version: "2.0.0",
        dependencies: {
          expo: "~52.0.0",
          react: "18.3.1",
          "react-native": "0.76.0"
        }
      })
    );
    writeFile(
      dir,
      "app.json",
      JSON.stringify({
        expo: {
          name: "Mobile Companion",
          version: "2.0.0",
          android: {
            package: "com.acme.companion",
            versionCode: 12
          }
        }
      })
    );
    writeFile(
      dir,
      "eas.json",
      JSON.stringify({
        build: {
          preview: { android: { buildType: "apk" } },
          production: { android: { buildType: "apk" } }
        }
      })
    );

    const analysis = analyzeProject(dir);

    expect(analysis.primaryFramework).toBe("expo");
    expect(analysis.category).toBe("android");
    expect(analysis.deployments.expoEas.detected).toBe(true);
    expect(analysis.deployments.expoEas.hasEasJson).toBe(true);
    expect(analysis.deployments.expoEas.profiles).toEqual(["preview", "production"]);
    expect(analysis.androidReadiness.applicable).toBe(true);
    expect(analysis.androidReadiness.ready).toBe(true);
    expect(analysis.androidReadiness.providerType).toBe("eas");
    expect(analysis.androidReadiness.applicationId).toBe("com.acme.companion");
    expect(analysis.androidReadiness.versionName).toBe("2.0.0");
    expect(analysis.androidReadiness.versionCode).toBe(12);
  });

  it("detects Native Android Gradle (Kotlin) project and reports missing signing config", () => {
    const dir = createFixtureDir("android-gradle-");
    writeFile(dir, "settings.gradle.kts", 'rootProject.name = "NativeReader"\ninclude(":app")\n');
    writeFile(dir, "gradlew", "#!/bin/sh\n");
    writeFile(
      dir,
      "app/build.gradle.kts",
      `
plugins {
    id("com.android.application")
    kotlin("android")
}
android {
    defaultConfig {
        applicationId = "com.example.nativereader"
        versionCode = 5
        versionName = "1.4.2"
    }
}
`
    );
    writeFile(dir, "app/src/main/java/com/example/MainActivity.kt", "class MainActivity {}");

    const analysis = analyzeProject(dir);

    expect(analysis.primaryFramework).toBe("android-gradle");
    expect(analysis.primaryLanguage).toBe("kotlin");
    expect(analysis.deployments.androidGradle.detected).toBe(true);
    expect(analysis.deployments.androidGradle.hasGradleWrapper).toBe(true);
    expect(analysis.androidReadiness.applicable).toBe(true);
    expect(analysis.androidReadiness.providerType).toBe("gradle");
    expect(analysis.androidReadiness.applicationId).toBe("com.example.nativereader");
    expect(analysis.androidReadiness.versionCode).toBe(5);
    expect(analysis.androidReadiness.versionName).toBe("1.4.2");
    expect(analysis.androidReadiness.signingConfigured).toBe(false);
    expect(analysis.androidReadiness.ready).toBe(false);
    expect(analysis.androidReadiness.missingPrerequisites).toContain(
      "Release `signingConfigs` block not detected in Android Gradle configuration"
    );
  });

  it("supports monorepo workspaces and discovers multiple subprojects (web + mobile)", () => {
    const dir = createFixtureDir("monorepo-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "acme-monorepo",
        private: true,
        packageManager: "pnpm@10.0.0"
      })
    );
    writeFile(dir, "pnpm-workspace.yaml", 'packages:\n  - "apps/*"\n  - "packages/*"\n');

    writeFile(
      dir,
      "apps/web/package.json",
      JSON.stringify({
        name: "@acme/web",
        scripts: { build: "vite build" },
        dependencies: { react: "^18.0.0", vite: "^5.0.0" }
      })
    );
    writeFile(
      dir,
      "apps/mobile/package.json",
      JSON.stringify({
        name: "@acme/mobile",
        dependencies: { expo: "~52.0.0", "react-native": "0.76.0" }
      })
    );
    writeFile(
      dir,
      "packages/shared/package.json",
      JSON.stringify({
        name: "@acme/shared",
        devDependencies: { typescript: "^5.0.0" }
      })
    );

    const analysis = analyzeProject(dir);

    expect(analysis.packageManager.isMonorepo).toBe(true);
    expect(analysis.subprojects.length).toBe(3);
    expect(analysis.category).toBe("fullstack-mobile");
    expect(analysis.webReadiness.applicable).toBe(true);
    expect(analysis.webReadiness.targetPath).toBe("apps/web");
    expect(analysis.webReadiness.ready).toBe(true);
    expect(analysis.androidReadiness.applicable).toBe(true);
    expect(analysis.androidReadiness.targetPath).toBe("apps/mobile");
  });

  it("never recursively scans node_modules, .git, or dist and never reads .env secret contents", () => {
    const dir = createFixtureDir("security-scan-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "secure-service",
        dependencies: { express: "^4.21.0" }
      })
    );
    writeFile(dir, ".env", "DATABASE_URL=postgres://admin:supersecret@db.internal:5432/prod\n");
    writeFile(dir, ".env.production", "STRIPE_SECRET_KEY=sk_live_999999999\n");
    writeFile(dir, "release.keystore", "BINARY_KEYSTORE_DATA");
    writeFile(dir, "node_modules/fake-pkg/index.ts", "export const x = 1;");
    writeFile(dir, "dist/bundle.kt", "// compiled artifact");

    expect(isForbiddenSecretFile(path.join(dir, ".env"))).toBe(true);
    expect(isForbiddenSecretFile(path.join(dir, ".env.production"))).toBe(true);
    expect(isForbiddenSecretFile(path.join(dir, "release.keystore"))).toBe(true);
    expect(isForbiddenSecretFile(path.join(dir, ".env.example"))).toBe(false);

    const forbiddenRead = safeReadTextFile(path.join(dir, ".env"));
    expect(forbiddenRead.ok).toBe(false);
    expect(forbiddenRead.content).toBeUndefined();

    const analysis = analyzeProject(dir);
    const serialized = JSON.stringify(analysis);

    expect(serialized).not.toContain("supersecret");
    expect(serialized).not.toContain("sk_live_999999999");
    expect(analysis.envFilesDetected).toEqual([".env", ".env.production"]);
    // Because node_modules/*.ts and dist/*.kt are ignored, neither typescript nor kotlin should be falsely detected
    expect(analysis.languages).toEqual(["javascript"]);
  });

  it("sanitizes embedded credentials from Git remote URLs and parses GitHub owner/repo", () => {
    const rawHttpsWithToken = "https://x-access-token:ghp_1234567890abcdefghijklmnopqrst@github.com/acme-corp/launchflow-app.git";
    const sanitized = sanitizeGitRemoteUrl(rawHttpsWithToken);

    expect(sanitized).toBe("https://github.com/acme-corp/launchflow-app.git");
    expect(sanitized).not.toContain("ghp_");
    expect(sanitized).not.toContain("x-access-token");

    expect(parseGitHubOwnerRepo(sanitized)).toEqual({
      owner: "acme-corp",
      repo: "launchflow-app"
    });

    expect(parseGitHubOwnerRepo("git@github.com:acme-corp/mobile-client.git")).toEqual({
      owner: "acme-corp",
      repo: "mobile-client"
    });
  });

  it("detects live Git repository branch, dirty status, and strips remote credentials", () => {
    const dir = createFixtureDir("git-repo-");
    writeFile(dir, "package.json", JSON.stringify({ name: "git-tested-app" }));

    execSync("git init", { cwd: dir, stdio: "ignore" });
    execSync("git remote add origin https://user:secret_pat_token@github.com/my-org/my-repo.git", {
      cwd: dir,
      stdio: "ignore"
    });

    const analysis = analyzeProject(dir);
    expect(analysis.git.isGitRepo).toBe(true);
    expect(analysis.git.isClean).toBe(false);
    expect(analysis.git.uncommittedChangesCount).toBeGreaterThanOrEqual(1);
    expect(analysis.git.remoteOriginUrl).toBe("https://github.com/my-org/my-repo.git");
    expect(analysis.git.remoteOriginUrl).not.toContain("secret_pat_token");
    expect(analysis.git.githubRepo).toEqual({ owner: "my-org", repo: "my-repo" });
  });

  it("handles malformed package.json and empty directories gracefully without throwing", () => {
    const malformedDir = createFixtureDir("malformed-");
    writeFile(malformedDir, "package.json", "{ invalid json ");
    writeFile(malformedDir, "app.json", "{ broken app json ");

    const malformedAnalysis = analyzeProject(malformedDir);
    expect(malformedAnalysis.packageJson.exists).toBe(true);
    expect(malformedAnalysis.packageJson.valid).toBe(false);
    expect(malformedAnalysis.warnings.some((w) => w.code === "MALFORMED_PACKAGE_JSON")).toBe(true);
    expect(malformedAnalysis.warnings.some((w) => w.code === "MALFORMED_APP_JSON")).toBe(true);

    const emptyDir = createFixtureDir("empty-");
    const emptyAnalysis = analyzeProject(emptyDir);
    expect(emptyAnalysis.primaryFramework).toBe("unknown");
    expect(emptyAnalysis.category).toBe("unknown");
    expect(emptyAnalysis.warnings.some((w) => w.code === "UNKNOWN_PROJECT_TYPE")).toBe(true);
  });

  it("distinguishes unreadable/permission-denied JSON files from malformed JSON syntax", () => {
    const dir = createFixtureDir("unreadable-vs-malformed-");
    // Create a file exceeding the byte cap to simulate a non-syntax read failure in safeReadJsonFile
    const oversizedJson = JSON.stringify({ name: "huge", data: "x".repeat(300 * 1024) });
    writeFile(dir, "package.json", oversizedJson);

    const analysis = analyzeProject(dir);
    expect(analysis.packageJson.exists).toBe(true);
    expect(analysis.packageJson.valid).toBe(false);
    // Should emit FILE_READ_PERMISSION_DENIED / read failure rather than claiming invalid JSON syntax
    expect(analysis.warnings.some((w) => w.code === "FILE_READ_PERMISSION_DENIED")).toBe(true);
    expect(analysis.warnings.some((w) => w.code === "MALFORMED_PACKAGE_JSON")).toBe(false);
  });
});

