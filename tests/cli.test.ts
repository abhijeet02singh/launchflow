import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ProjectAnalysis, SetupPlan, WorkspaceDiffPreview } from "@launchflow/core";
import { runCli } from "@launchflow/cli";
import type {
  ConfirmPromptConfig,
  InputPromptConfig,
  PromptAdapter,
  SelectPromptConfig
} from "@launchflow/setup-engine";

function createTestPromptAdapter(selectAnswers: string[], confirmAnswers: boolean[] = [true]): PromptAdapter {
  const selects = [...selectAnswers];
  const confirms = [...confirmAnswers];
  return {
    async select<TValue extends string>(config: SelectPromptConfig<TValue>): Promise<TValue> {
      const next = selects.shift();
      return (next ?? config.defaultValue ?? config.choices[0]!.value) as TValue;
    },
    async confirm(config: ConfirmPromptConfig): Promise<boolean> {
      const next = confirms.shift();
      return next ?? config.defaultValue ?? true;
    },
    async input(config: InputPromptConfig): Promise<string> {
      return config.defaultValue ?? "";
    }
  };
}

describe("LaunchFlow CLI execution", () => {
  it("displays help output with all required Phase 1–4 commands", async () => {
    const outcome = await runCli(["--help"]);
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toContain("launchflow");
    expect(outcome.stdout).toContain("analyze");
    expect(outcome.stdout).toContain("init");
    expect(outcome.stdout).toContain("plan");
    expect(outcome.stdout).toContain("run");
    expect(outcome.stdout).toContain("release");
    expect(outcome.stdout).toContain("preview");
    expect(outcome.stdout).toContain("apply");
    expect(outcome.stdout).toContain("revert");
    expect(outcome.stdout).toContain("status");
    expect(outcome.stdout).toContain("history");
    expect(outcome.stdout).toContain("doctor");
  });

  it("runs `launchflow analyze` in human-readable mode and `--json` mode without modifying files", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "launchflow-cli-analyze-"));
    try {
      fs.writeFileSync(
        path.join(tempDir, "package.json"),
        JSON.stringify({
          name: "sample-vite-site",
          version: "0.1.0",
          scripts: { build: "vite build", test: "vitest" },
          dependencies: { react: "^18.0.0", vite: "^5.0.0" },
          devDependencies: { typescript: "^5.0.0" }
        }),
        "utf8"
      );

      const humanOutcome = await runCli(["analyze"], { cwd: tempDir });
      expect(humanOutcome.exitCode).toBe(0);
      expect(humanOutcome.result?.command).toBe("analyze");
      expect(humanOutcome.result?.implemented).toBe(true);
      expect(humanOutcome.result?.permissionLevel).toBe("read-only");
      expect(humanOutcome.stdout).toContain("sample-vite-site");
      expect(humanOutcome.stdout).toContain("react-vite");
      expect(humanOutcome.stdout).toContain("Web Pipeline Readiness     : READY");

      const jsonOutcome = await runCli(["--json", "analyze"], { cwd: tempDir });
      expect(jsonOutcome.exitCode).toBe(0);
      const parsed = JSON.parse(jsonOutcome.stdout) as ProjectAnalysis;
      expect(parsed.projectName).toBe("sample-vite-site");
      expect(parsed.primaryFramework).toBe("react-vite");
      expect(parsed.webReadiness.ready).toBe(true);
      expect(parsed.webReadiness.inferredOutputDir).toBe("dist");

      const filesInDir = fs.readdirSync(tempDir);
      expect(filesInDir).toEqual(["package.json"]);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("supports `launchflow init`, `launchflow init web`, `launchflow init android`, and `launchflow init both` in read-only mode", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "launchflow-cli-init-"));
    try {
      fs.writeFileSync(
        path.join(tempDir, "package.json"),
        JSON.stringify({
          name: "hybrid-workspace",
          version: "1.0.0",
          scripts: { build: "vite build" },
          dependencies: {
            expo: "~52.0.0",
            react: "^18.3.0",
            "react-native": "0.76.0",
            vite: "^5.4.0"
          }
        }),
        "utf8"
      );
      fs.writeFileSync(
        path.join(tempDir, "app.json"),
        JSON.stringify({
          expo: {
            name: "Hybrid App",
            version: "1.0.0",
            android: { package: "com.hybrid.app", versionCode: 1 }
          }
        }),
        "utf8"
      );
      fs.writeFileSync(
        path.join(tempDir, "eas.json"),
        JSON.stringify({
          build: { production: { android: { buildType: "apk" } } }
        }),
        "utf8"
      );

      const initInteractive = await runCli(["init"], {
        cwd: tempDir,
        promptAdapter: createTestPromptAdapter(["web", "vercel"], [true])
      });
      expect(initInteractive.exitCode).toBe(0);
      expect(initInteractive.result?.command).toBe("init");
      expect(initInteractive.result?.implemented).toBe(true);
      expect(initInteractive.stdout).toContain("Pipeline A — Website");

      const initWeb = await runCli(
        ["init", "web", "--non-interactive", "--web-provider", "netlify"],
        { cwd: tempDir }
      );
      expect(initWeb.exitCode).toBe(0);
      expect(initWeb.result?.command).toBe("init web");
      expect(initWeb.stdout).toContain("Netlify");

      const initAndroid = await runCli(["init", "android", "--non-interactive"], {
        cwd: tempDir
      });
      expect(initAndroid.exitCode).toBe(0);
      expect(initAndroid.result?.command).toBe("init android");
      expect(initAndroid.stdout).toContain("Pipeline B — Android Production APK Release");

      // Verify `launchflow preview` for Android preserves GitHub Actions `${{ secrets.EXPO_TOKEN }}` intact
      const previewAndroid = await runCli(
        ["preview", "--target", "android", "--android-provider", "eas", "--non-interactive"],
        { cwd: tempDir }
      );
      expect(previewAndroid.exitCode).toBe(0);
      expect(previewAndroid.stdout).toContain("token: ${{ secrets.EXPO_TOKEN }}");
      expect(previewAndroid.stdout).not.toContain("[REDACTED] secrets.EXPO_TOKEN");

      const initBoth = await runCli(
        ["--json", "init", "both", "--non-interactive", "--web-provider", "vercel"],
        { cwd: tempDir }
      );
      expect(initBoth.exitCode).toBe(0);
      expect(initBoth.result?.command).toBe("init both");
      const parsedPlan = JSON.parse(initBoth.stdout) as SetupPlan;
      expect(parsedPlan.selectedTarget).toBe("both");
      expect(parsedPlan.webPipeline?.provider).toBe("vercel");
      expect(parsedPlan.androidPipeline?.provider).toBe("eas");

      expect(fs.readdirSync(tempDir).sort()).toEqual(["app.json", "eas.json", "package.json"]);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("executes the full Phase 4 CLI lifecycle: `preview` (read-only) -> `apply` (approved) -> `status` -> `history` -> `revert` (approved)", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "launchflow-cli-p4-"));
    const tempStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "launchflow-cli-state-"));

    try {
      fs.writeFileSync(
        path.join(tempDir, "package.json"),
        JSON.stringify({
          name: "cli-lifecycle-web",
          version: "1.0.0",
          scripts: { build: "vite build", test: "vitest run" },
          dependencies: { react: "^18.3.0", vite: "^5.4.0" }
        }),
        "utf8"
      );

      // 1. `launchflow preview` in JSON and human mode — zero state or project files created
      const previewJson = await runCli(
        ["--json", "preview", "--target", "web", "--web-provider", "vercel", "--non-interactive"],
        { cwd: tempDir, stateDir: tempStateDir }
      );
      expect(previewJson.exitCode).toBe(0);
      const parsedPreview = JSON.parse(previewJson.stdout) as WorkspaceDiffPreview;
      expect(parsedPreview.summaryCounts.create).toBe(3); // launchflow.yml, vercel.json, .github/workflows/launchflow-web.yml
      expect(fs.readdirSync(tempDir)).toEqual(["package.json"]);
      expect(fs.readdirSync(tempStateDir)).toEqual([]);

      // 2. `launchflow apply` without approval in non-interactive mode must fail safely
      const applyUnapproved = await runCli(
        ["apply", "--target", "web", "--web-provider", "vercel", "--non-interactive"],
        { cwd: tempDir, stateDir: tempStateDir }
      );
      expect(applyUnapproved.exitCode).toBe(1);
      expect(applyUnapproved.stderr).toContain("APPROVAL_REQUIRED");
      expect(fs.readdirSync(tempDir)).toEqual(["package.json"]);

      // 3. `launchflow apply` with interactive approval via PromptAdapter
      const applyApproved = await runCli(
        ["apply", "--target", "web", "--web-provider", "vercel"],
        {
          cwd: tempDir,
          stateDir: tempStateDir,
          promptAdapter: createTestPromptAdapter(["approve"])
        }
      );
      expect(applyApproved.exitCode).toBe(0);
      expect(fs.existsSync(path.join(tempDir, "launchflow.yml"))).toBe(true);
      expect(fs.existsSync(path.join(tempDir, "vercel.json"))).toBe(true);
      expect(fs.existsSync(path.join(tempDir, ".github/workflows/launchflow-web.yml"))).toBe(true);
      // Confirm no `.launchflow` directory was created inside the project
      expect(fs.existsSync(path.join(tempDir, ".launchflow"))).toBe(false);

      // 4. `launchflow status` reports the newly created `launchflow.yml` and 1 snapshot
      const statusOut = await runCli(["status"], { cwd: tempDir, stateDir: tempStateDir });
      expect(statusOut.exitCode).toBe(0);
      expect(statusOut.stdout).toContain("launchflow.yml");
      expect(statusOut.stdout).toContain("Snapshots Stored   : 1");

      // 5. `launchflow history` shows the apply event
      const historyBeforeRevert = await runCli(["history"], {
        cwd: tempDir,
        stateDir: tempStateDir
      });
      expect(historyBeforeRevert.exitCode).toBe(0);
      expect(historyBeforeRevert.stdout).toContain("APPLY");

      // 6. `launchflow revert` with interactive approval restores the workspace to only `package.json`
      const revertApproved = await runCli(["revert"], {
        cwd: tempDir,
        stateDir: tempStateDir,
        promptAdapter: createTestPromptAdapter(["approve"])
      });
      expect(revertApproved.exitCode).toBe(0);
      expect(fs.readdirSync(tempDir)).toEqual(["package.json"]);

      // 7. `launchflow history` now shows both APPLY and REVERT events
      const historyAfterRevert = await runCli(["history"], {
        cwd: tempDir,
        stateDir: tempStateDir
      });
      expect(historyAfterRevert.exitCode).toBe(0);
      expect(historyAfterRevert.stdout).toContain("APPLY");
      expect(historyAfterRevert.stdout).toContain("REVERT");
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
      fs.rmSync(tempStateDir, { recursive: true, force: true });
    }
  });

  it("rejects invalid init and run targets with actionable error output", async () => {
    const invalidInit = await runCli(["init", "ios"]);
    expect(invalidInit.exitCode).toBe(1);
    expect(invalidInit.stderr).toContain("INVALID_INIT_TARGET");

    const invalidRun = await runCli(["run", "production"]);
    expect(invalidRun.exitCode).toBe(1);
    expect(invalidRun.stderr).toContain("INVALID_RUN_TARGET");
  });

  it("supports plan, run, and release scaffolds safely in read-only mode", async () => {
    for (const cmd of ["plan", "run", "release"]) {
      const outcome = await runCli([cmd]);
      expect(outcome.exitCode).toBe(0);
      expect(outcome.result?.command).toBe(cmd);
      expect(outcome.result?.permissionLevel).toBe("read-only");
    }
  });

  it("executes real environment checks in `launchflow doctor`", async () => {
    const outcome = await runCli(["doctor"]);
    expect(outcome.exitCode).toBe(0);
    expect(outcome.result?.command).toBe("doctor");
    expect(outcome.result?.implemented).toBe(true);
    expect(outcome.stdout).toContain("Node.js Runtime");
    expect(outcome.stdout).toContain("Git CLI");
    expect(outcome.stdout).toContain("Workspace Read/Write Access");
  });
});
