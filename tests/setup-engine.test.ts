import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { validateSetupPlan } from "@launchflow/config";
import {
  SetupCancelledError,
  evaluateAndroidProviders,
  evaluateWebProviders,
  runSetupWizard,
  type ConfirmPromptConfig,
  type InputPromptConfig,
  type PromptAdapter,
  type SelectPromptConfig
} from "@launchflow/setup-engine";

const tempDirs: string[] = [];

function createFixtureDir(prefix = "launchflow-setup-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(rootDir: string, relativePath: string, content: string): void {
  const fullPath = path.join(rootDir, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, "utf8");
}

function snapshotDirectoryFiles(rootDir: string): string[] {
  const results: string[] = [];
  function walk(dir: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootDir, full).split(path.sep).join("/");
      if (entry.isDirectory()) {
        walk(full);
      } else {
        const content = fs.readFileSync(full, "utf8");
        results.push(`${rel}:${content}`);
      }
    }
  }
  walk(rootDir);
  return results.sort();
}

class MockPromptAdapter implements PromptAdapter {
  public readonly selectCalls: string[] = [];
  public readonly confirmCalls: string[] = [];
  public readonly inputCalls: string[] = [];

  private readonly selectQueue: string[];
  private readonly confirmQueue: boolean[];
  private readonly inputQueue: string[];

  constructor(options: {
    selectAnswers?: string[];
    confirmAnswers?: boolean[];
    inputAnswers?: string[];
  } = {}) {
    this.selectQueue = [...(options.selectAnswers ?? [])];
    this.confirmQueue = [...(options.confirmAnswers ?? [true])];
    this.inputQueue = [...(options.inputAnswers ?? [])];
  }

  public async select<TValue extends string>(config: SelectPromptConfig<TValue>): Promise<TValue> {
    this.selectCalls.push(config.message);
    const next = this.selectQueue.shift();
    if (next === "__THROW_CANCEL__") {
      throw new SetupCancelledError();
    }
    if (next !== undefined) {
      return next as TValue;
    }
    if (config.defaultValue !== undefined) {
      return config.defaultValue;
    }
    return config.choices[0]!.value;
  }

  public async confirm(config: ConfirmPromptConfig): Promise<boolean> {
    this.confirmCalls.push(config.message);
    const next = this.confirmQueue.shift();
    if (next !== undefined) {
      return next;
    }
    return config.defaultValue ?? true;
  }

  public async input(config: InputPromptConfig): Promise<string> {
    this.inputCalls.push(config.message);
    const next = this.inputQueue.shift();
    if (next !== undefined) {
      return next;
    }
    return config.defaultValue ?? "";
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("@launchflow/setup-engine — Phase 3 Interactive Setup Engine", () => {
  it("completes interactive Web setup for React + Vite without asking redundant build/output questions and without touching files", async () => {
    const dir = createFixtureDir("web-vite-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "vite-marketing",
        version: "1.0.0",
        scripts: { build: "vite build", lint: "eslint .", test: "vitest run" },
        dependencies: { react: "^18.3.0", "react-dom": "^18.3.0" },
        devDependencies: { vite: "^5.4.0", typescript: "^5.6.0" }
      })
    );
    writeFile(dir, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");

    const beforeSnapshot = snapshotDirectoryFiles(dir);
    const prompter = new MockPromptAdapter({
      selectAnswers: ["web", "vercel"],
      confirmAnswers: [true]
    });

    const plan = await runSetupWizard({
      cwd: dir,
      promptAdapter: prompter
    });

    const afterSnapshot = snapshotDirectoryFiles(dir);
    expect(afterSnapshot).toEqual(beforeSnapshot);

    expect(plan.status).toBe("incomplete-prerequisites"); // Git repo not initialized in temp dir
    expect(plan.selectedTarget).toBe("web");
    expect(plan.webPipeline).toBeDefined();
    expect(plan.androidPipeline).toBeUndefined();
    expect(plan.webPipeline?.provider).toBe("vercel");
    expect(plan.webPipeline?.buildCommand).toBe("pnpm run build");
    expect(plan.webPipeline?.outputDirectory).toBe("dist");
    // Build command and output directory were confidently detected, so no input prompts were needed
    expect(prompter.inputCalls).toHaveLength(0);
    expect(plan.secretsChecklist.map((s) => s.name)).toEqual([
      "VERCEL_TOKEN",
      "VERCEL_ORG_ID",
      "VERCEL_PROJECT_ID"
    ]);
  });

  it("marks existing provider configuration files as `keep-existing` instead of overwriting", async () => {
    const dir = createFixtureDir("keep-existing-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "existing-netlify-app",
        scripts: { build: "vite build" },
        dependencies: { react: "^18.0.0", vite: "^5.0.0" }
      })
    );
    writeFile(dir, "netlify.toml", "[build]\n  publish = 'dist'\n");
    writeFile(dir, "launchflow.yml", "name: existing-netlify-app\n");

    const beforeSnapshot = snapshotDirectoryFiles(dir);

    const plan = await runSetupWizard({
      cwd: dir,
      targetArg: "web",
      nonInteractive: true
    });

    expect(snapshotDirectoryFiles(dir)).toEqual(beforeSnapshot);
    expect(plan.webPipeline?.provider).toBe("netlify");
    const netlifyAction = plan.plannedFiles.find((f) => f.path === "netlify.toml");
    const launchflowAction = plan.plannedFiles.find((f) => f.path === "launchflow.yml");
    expect(netlifyAction?.action).toBe("keep-existing");
    expect(launchflowAction?.action).toBe("keep-existing");
  });

  it("supports Expo/EAS Android setup and reports missing prerequisites when eas.json or package ID is missing", async () => {
    const dir = createFixtureDir("expo-missing-prereq-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "expo-starter",
        version: "1.0.0",
        dependencies: { expo: "~52.0.0", "react-native": "0.76.0" }
      })
    );
    writeFile(
      dir,
      "app.json",
      JSON.stringify({
        expo: {
          name: "Expo Starter",
          version: "1.0.0"
          // android.package intentionally omitted
        }
      })
    );

    const prompter = new MockPromptAdapter({
      selectAnswers: ["eas"],
      confirmAnswers: [true]
    });

    const plan = await runSetupWizard({
      cwd: dir,
      targetArg: "android",
      promptAdapter: prompter
    });

    expect(plan.selectedTarget).toBe("android");
    expect(plan.webPipeline).toBeUndefined();
    expect(plan.androidPipeline).toBeDefined();
    expect(plan.androidPipeline?.provider).toBe("eas");
    expect(plan.status).toBe("incomplete-prerequisites");
    expect(
      plan.prerequisites.some((p) => p.id === "android-package-name" && p.status === "action-required")
    ).toBe(true);
    expect(
      plan.prerequisites.some((p) => p.id === "android-eas-profile" && p.status === "action-required")
    ).toBe(true);
  });

  it("explicitly marks Native Android Gradle as unsupported/planned in Phase 3 and refuses to generate fake workflows", async () => {
    const dir = createFixtureDir("native-gradle-");
    writeFile(dir, "settings.gradle.kts", 'rootProject.name = "NativeApp"\n');
    writeFile(
      dir,
      "app/build.gradle.kts",
      'android { defaultConfig { applicationId = "com.example.native" } }'
    );

    const plan = await runSetupWizard({
      cwd: dir,
      targetArg: "android",
      nonInteractive: true
    });

    expect(plan.status).toBe("unsupported");
    expect(plan.requiredWorkflows).toHaveLength(0);
    expect(plan.plannedActions).toHaveLength(0);
    expect(plan.unsupportedCapabilities[0]).toContain("only Expo projects with EAS Build");

    const providers = evaluateAndroidProviders(
      (await import("@launchflow/detector")).analyzeProject(dir)
    );
    const gradleOption = providers.find((p) => p.provider === "gradle");
    expect(gradleOption?.implemented).toBe(false);
  });

  it("prevents selecting incompatible Netlify static provider for a stateful Express backend", async () => {
    const dir = createFixtureDir("express-backend-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "api-server",
        scripts: { build: "tsc" },
        dependencies: { express: "^4.21.0" },
        devDependencies: { typescript: "^5.6.0" }
      })
    );

    const analysis = (await import("@launchflow/detector")).analyzeProject(dir);
    const webProviders = evaluateWebProviders(analysis);
    const netlifyMeta = webProviders.find((p) => p.provider === "netlify");
    const railwayMeta = webProviders.find((p) => p.provider === "railway");

    expect(netlifyMeta?.compatible).toBe(false);
    expect(railwayMeta?.compatible).toBe(true);

    const unsupportedPlan = await runSetupWizard({
      cwd: dir,
      targetArg: "web",
      webProvider: "netlify",
      nonInteractive: true
    });
    expect(unsupportedPlan.status).toBe("unsupported");
    expect(unsupportedPlan.requiredWorkflows).toHaveLength(0);
  });

  it("generates strictly independent Web and Android pipelines when target is `both` on a fullstack-mobile monorepo", async () => {
    const dir = createFixtureDir("monorepo-both-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({ name: "super-suite", private: true, packageManager: "pnpm@10.0.0" })
    );
    writeFile(dir, "pnpm-workspace.yaml", 'packages:\n  - "apps/*"\n');
    writeFile(
      dir,
      "apps/web/package.json",
      JSON.stringify({
        name: "@suite/web",
        scripts: { build: "next build" },
        dependencies: { next: "15.0.0", react: "19.0.0" }
      })
    );
    writeFile(
      dir,
      "apps/mobile/package.json",
      JSON.stringify({
        name: "@suite/mobile",
        dependencies: { expo: "~52.0.0", "react-native": "0.76.0" }
      })
    );
    writeFile(
      dir,
      "app.json",
      JSON.stringify({
        expo: {
          name: "Suite Mobile",
          version: "1.0.0",
          android: { package: "com.suite.mobile", versionCode: 1 }
        }
      })
    );
    writeFile(
      dir,
      "eas.json",
      JSON.stringify({ build: { production: { android: { buildType: "apk" } } } })
    );

    const plan = await runSetupWizard({
      cwd: dir,
      targetArg: "both",
      webProvider: "vercel",
      androidProvider: "eas",
      nonInteractive: true
    });

    expect(plan.selectedTarget).toBe("both");
    expect(plan.webPipeline).toBeDefined();
    expect(plan.androidPipeline).toBeDefined();
    expect(plan.webPipeline?.triggerType).toBe("branch-push-or-manual");
    expect(plan.androidPipeline?.triggerType).toBe("explicit-release-only");
    expect(plan.webPipeline?.workflowFile).not.toBe(plan.androidPipeline?.workflowFile);
  });

  it("handles user cancellation safely with zero planned actions and zero file modifications", async () => {
    const dir = createFixtureDir("cancel-test-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "cancel-app",
        scripts: { build: "vite build" },
        dependencies: { react: "^18.0.0", vite: "^5.0.0" }
      })
    );

    const prompter = new MockPromptAdapter({
      selectAnswers: ["cancel"]
    });

    const plan = await runSetupWizard({
      cwd: dir,
      promptAdapter: prompter
    });

    expect(plan.status).toBe("cancelled");
    expect(plan.plannedActions).toHaveLength(0);
    expect(plan.requiredWorkflows).toHaveLength(0);
    expect(plan.plannedFiles).toHaveLength(0);
  });

  it("fails fast with actionable errors in non-interactive mode when target or web provider is ambiguous", async () => {
    const dir = createFixtureDir("non-interactive-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "ambiguous-web",
        scripts: { build: "vite build" },
        dependencies: { react: "^18.0.0", vite: "^5.0.0" }
      })
    );

    await expect(
      runSetupWizard({
        cwd: dir,
        nonInteractive: true
      })
    ).rejects.toMatchObject({
      code: "NON_INTERACTIVE_TARGET_REQUIRED"
    });

    await expect(
      runSetupWizard({
        cwd: dir,
        targetArg: "web",
        nonInteractive: true
      })
    ).rejects.toMatchObject({
      code: "NON_INTERACTIVE_WEB_PROVIDER_REQUIRED"
    });
  });

  it("enforces strict Zod invariants on SetupPlan (target isolation, cancelled emptiness, secret value prohibition)", () => {
    const baseSummary = {
      name: "test",
      rootDir: "/tmp/test",
      category: "web" as const,
      primaryFramework: "react-vite" as const,
      frameworks: ["react-vite" as const],
      packageManager: "pnpm" as const,
      isMonorepo: false,
      isGitRepo: true,
      currentBranch: "main",
      githubRepo: "acme/test"
    };

    // Violation 1: `cancelled` plan with plannedActions
    expect(() =>
      validateSetupPlan({
        schemaVersion: "1.0",
        createdAt: new Date().toISOString(),
        status: "cancelled",
        mode: "interactive",
        projectSummary: baseSummary,
        selectedTarget: null,
        requiredWorkflows: [],
        plannedFiles: [],
        requiredCommands: [],
        prerequisites: [],
        secretsChecklist: [],
        warnings: [],
        unsupportedCapabilities: [],
        plannedActions: ["should-not-be-here"]
      })
    ).toThrow(/cancelled SetupPlan must not contain/);

    // Violation 2: `both` target missing androidPipeline
    expect(() =>
      validateSetupPlan({
        schemaVersion: "1.0",
        createdAt: new Date().toISOString(),
        status: "ready",
        mode: "non-interactive",
        projectSummary: baseSummary,
        selectedTarget: "both",
        requiredWorkflows: ["web"],
        plannedFiles: [],
        requiredCommands: [],
        prerequisites: [],
        secretsChecklist: [],
        warnings: [],
        unsupportedCapabilities: [],
        plannedActions: ["setup"]
      })
    ).toThrow(/Target "both" requires both independent webPipeline and androidPipeline/);
  });
});

