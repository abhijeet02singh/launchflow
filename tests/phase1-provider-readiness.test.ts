import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  analyzeProject,
  checkProviderCli,
  discoverProviderIntegrations,
  inspectExpoEasReadiness,
  inspectGitHubActionsReadiness,
  inspectNetlifyReadiness,
  inspectRailwayReadiness,
  inspectRenderReadiness,
  inspectVercelReadiness,
  parseCliVersion,
  resolveCliBinary,
  sanitizeCliOutput
} from "@launchflow/detector";

const tempDirs: string[] = [];

function createFixtureDir(prefix = "launchflow-p1-prov-"): string {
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

describe("Phase 1 Milestone 1.5 — Provider & Platform Readiness (Static & Non-Intrusive)", () => {
  // --------------------------------------------------------------------------
  // Scenario 1: Vercel CLI Detection
  // --------------------------------------------------------------------------
  it("Scenario 1: detects Vercel CLI when present in PATH", () => {
    const dir = createFixtureDir("vercel-cli-");
    const cliStatus = checkProviderCli("vercel", "vercel", {
      customLookup: (name) =>
        name === "vercel"
          ? { found: true, path: "/fake/bin/vercel", isShim: false, extension: null }
          : null,
      customExec: () => ({ stdout: "Vercel CLI 39.3.0\n", stderr: "", status: 0 })
    });

    expect(cliStatus.installed).toBe(true);
    expect(cliStatus.checked).toBe(true);
    expect(cliStatus.binaryVersion).toBe("39.3.0");
    expect(cliStatus.checkError).toBeNull();
  });

  // --------------------------------------------------------------------------
  // Scenario 2: Netlify CLI Detection
  // --------------------------------------------------------------------------
  it("Scenario 2: detects Netlify CLI and extracts version", () => {
    const cliStatus = checkProviderCli("netlify", "netlify", {
      customLookup: (name) =>
        name === "netlify"
          ? { found: true, path: "/fake/bin/netlify", isShim: false, extension: null }
          : null,
      customExec: () => ({ stdout: "netlify-cli/17.37.2 darwin-arm64 node-v20.10.0\n", stderr: "", status: 0 })
    });

    expect(cliStatus.installed).toBe(true);
    expect(cliStatus.binaryVersion).toBe("17.37.2");
    expect(cliStatus.checkError).toBeNull();
  });

  // --------------------------------------------------------------------------
  // Scenario 3: Railway CLI Detection
  // --------------------------------------------------------------------------
  it("Scenario 3: detects Railway CLI and parses version", () => {
    const cliStatus = checkProviderCli("railway", "railway", {
      customLookup: (name) =>
        name === "railway"
          ? { found: true, path: "/fake/bin/railway", isShim: false, extension: null }
          : null,
      customExec: () => ({ stdout: "railway 3.19.0\n", stderr: "", status: 0 })
    });

    expect(cliStatus.installed).toBe(true);
    expect(cliStatus.binaryVersion).toBe("3.19.0");
    expect(cliStatus.checkError).toBeNull();
  });

  // --------------------------------------------------------------------------
  // Scenario 4: Expo/EAS CLI Detection
  // --------------------------------------------------------------------------
  it("Scenario 4: detects EAS CLI from candidate list", () => {
    const dir = createFixtureDir("expo-eas-cli-");
    const state = inspectExpoEasReadiness(dir, {
      customLookup: (name) =>
        name === "eas"
          ? { found: true, path: "/usr/local/bin/eas", isShim: false, extension: null }
          : null,
      customExec: () => ({ stdout: "eas-cli/12.5.0 darwin-arm64 node-v20.10.0\n", stderr: "", status: 0 })
    });

    expect(state.cli.installed).toBe(true);
    expect(state.cli.binaryVersion).toBe("12.5.0");
    expect(state.cli.checkError).toBeNull();
  });

  // --------------------------------------------------------------------------
  // Scenario 5: Native Executable Verification
  // --------------------------------------------------------------------------
  it("Scenario 5: executes native executable with shell: false and extracts semver", () => {
    let receivedArgs: readonly string[] = [];
    const cliStatus = checkProviderCli("gh", "github-actions", {
      customLookup: () => ({ found: true, path: "/usr/bin/gh", isShim: false, extension: null }),
      customExec: (_file, args) => {
        receivedArgs = args;
        return { stdout: "gh version 2.45.0 (2024-03-04)\n", stderr: "", status: 0 };
      }
    });

    expect(receivedArgs).toEqual(["--version"]);
    expect(cliStatus.installed).toBe(true);
    expect(cliStatus.binaryVersion).toBe("2.45.0");
    expect(cliStatus.checkError).toBeNull();
  });

  // --------------------------------------------------------------------------
  // Scenario 6: Windows .cmd and .bat Safety (Never executed)
  // --------------------------------------------------------------------------
  it("Scenario 6: strictly blocks execution of Windows .cmd and .bat command shims", () => {
    let execAttempted = false;
    const cliStatus = checkProviderCli("vercel", "vercel", {
      customLookup: () => ({
        found: true,
        path: "C:\\Program Files\\nodejs\\vercel.cmd",
        isShim: true,
        extension: ".cmd"
      }),
      customExec: () => {
        execAttempted = true;
        return { stdout: "SHOULD NOT BE RUN", stderr: "", status: 0 };
      }
    });

    expect(execAttempted).toBe(false);
    expect(cliStatus.installed).toBe(true);
    expect(cliStatus.binaryVersion).toBeNull();
    expect(cliStatus.authenticated).toBe("unknown");
    expect(cliStatus.checkError).toContain("Command shim detected (.cmd/.bat)");
    expect(cliStatus.checkError).toContain("execution skipped because shell execution is disabled");
  });

  // --------------------------------------------------------------------------
  // Scenario 7: Authentication State Separation
  // --------------------------------------------------------------------------
  it("Scenario 7: strictly separates config presence, CLI installation, auth, and linkage", () => {
    const dir = createFixtureDir("auth-separation-");
    writeFile(dir, "vercel.json", JSON.stringify({ framework: "nextjs" }));
    writeFile(dir, ".vercel/project.json", JSON.stringify({ projectId: "prj_sep_123" }));

    const state = inspectVercelReadiness(dir, {
      customLookup: () => ({ found: true, path: "/fake/bin/vercel", isShim: false, extension: null }),
      customExec: () => ({ stdout: "39.3.0\n", stderr: "", status: 0 })
      // No authChecker passed -> auth cannot be determined safely offline without remote API
    });

    expect(state.configStatus).toBe("configured");
    expect(state.linkage.linked).toBe(true);
    expect(state.cli.installed).toBe(true);
    // Crucial: installed CLI and linked project do NOT imply authenticated!
    expect(state.cli.authenticated).toBe("unknown");
    expect(state.cli.accountIdentity).toBeNull();
  });

  // --------------------------------------------------------------------------
  // Scenario 8: Missing Credentials / Explicit Unauthenticated State
  // --------------------------------------------------------------------------
  it("Scenario 8: reports authenticated: false when credentials are confirmed missing", () => {
    const dir = createFixtureDir("unauth-");
    const state = inspectVercelReadiness(dir, {
      customLookup: () => ({ found: true, path: "/fake/bin/vercel", isShim: false, extension: null }),
      customExec: () => ({ stdout: "39.3.0\n", stderr: "", status: 0 }),
      authChecker: () => ({ authenticated: false, accountIdentity: null })
    });

    expect(state.cli.installed).toBe(true);
    expect(state.cli.authenticated).toBe(false);
    expect(state.cli.accountIdentity).toBeNull();
  });

  // --------------------------------------------------------------------------
  // Scenario 9: Unknown Authentication State
  // --------------------------------------------------------------------------
  it("Scenario 9: reports authenticated: 'unknown' when auth status cannot be determined offline", () => {
    const dir = createFixtureDir("unknown-auth-");
    const state = inspectNetlifyReadiness(dir, {
      customLookup: () => ({ found: true, path: "/fake/bin/netlify", isShim: false, extension: null }),
      customExec: () => ({ stdout: "17.37.2\n", stderr: "", status: 0 })
    });

    expect(state.cli.installed).toBe(true);
    expect(state.cli.authenticated).toBe("unknown");
    expect(state.cli.accountIdentity).toBeNull();
  });

  // --------------------------------------------------------------------------
  // Scenario 10: Vercel Project Linkage Metadata
  // --------------------------------------------------------------------------
  it("Scenario 10: extracts Vercel projectId and orgId from .vercel/project.json", () => {
    const dir = createFixtureDir("vercel-linkage-");
    writeFile(
      dir,
      ".vercel/project.json",
      JSON.stringify({ projectId: "prj_prod_999", orgId: "team_engineering_1" })
    );

    const state = inspectVercelReadiness(dir, { skipCliCheck: true });
    expect(state.linkage.linked).toBe(true);
    expect(state.linkage.remoteProjectId).toBe("prj_prod_999");
    expect(state.linkage.remoteTeamId).toBe("team_engineering_1");
    expect(state.configStatus).toBe("detected-unconfigured");
    expect(state.configFiles).toContain(".vercel/project.json");
  });

  // --------------------------------------------------------------------------
  // Scenario 11: Netlify Linkage Metadata
  // --------------------------------------------------------------------------
  it("Scenario 11: extracts Netlify siteId from .netlify/state.json", () => {
    const dir = createFixtureDir("netlify-linkage-");
    writeFile(dir, ".netlify/state.json", JSON.stringify({ siteId: "site_alpha_456" }));

    const state = inspectNetlifyReadiness(dir, { skipCliCheck: true });
    expect(state.linkage.linked).toBe(true);
    expect(state.linkage.remoteProjectId).toBe("site_alpha_456");
    expect(state.linkage.remoteTeamId).toBeNull();
  });

  // --------------------------------------------------------------------------
  // Scenario 12: Railway Static Linkage Evidence
  // --------------------------------------------------------------------------
  it("Scenario 12: extracts Railway projectId and teamId from .railway/config.json", () => {
    const dir = createFixtureDir("railway-linkage-");
    writeFile(
      dir,
      ".railway/config.json",
      JSON.stringify({ projectId: "rw_proj_789", teamId: "rw_team_core" })
    );

    const state = inspectRailwayReadiness(dir, { skipCliCheck: true });
    expect(state.linkage.linked).toBe(true);
    expect(state.linkage.remoteProjectId).toBe("rw_proj_789");
    expect(state.linkage.remoteTeamId).toBe("rw_team_core");
  });

  // --------------------------------------------------------------------------
  // Scenario 13: Expo/EAS Project Configuration & Linkage
  // --------------------------------------------------------------------------
  it("Scenario 13: extracts EAS projectId and owner from app.json and recognizes eas.json", () => {
    const dir = createFixtureDir("expo-eas-full-");
    writeFile(
      dir,
      "app.json",
      JSON.stringify({
        expo: {
          name: "MobileClient",
          slug: "mobile-client",
          owner: "acme-corp",
          extra: {
            eas: {
              projectId: "eas-uuid-11223344"
            }
          }
        }
      })
    );
    writeFile(
      dir,
      "eas.json",
      JSON.stringify({
        build: {
          production: { android: { buildType: "apk" } }
        }
      })
    );

    const state = inspectExpoEasReadiness(dir, { skipCliCheck: true });
    expect(state.configStatus).toBe("configured");
    expect(state.linkage.linked).toBe(true);
    expect(state.linkage.remoteProjectId).toBe("eas-uuid-11223344");
    expect(state.linkage.remoteTeamId).toBe("acme-corp");
    expect(state.configFiles).toContain("eas.json");
    expect(state.configFiles).toContain("app.json");
  });

  // --------------------------------------------------------------------------
  // Scenario 14: Render Readiness Indicators
  // --------------------------------------------------------------------------
  it("Scenario 14: detects render.yaml configuration while maintaining unknown linkage", () => {
    const dir = createFixtureDir("render-readiness-");
    writeFile(
      dir,
      "render.yaml",
      `services:\n  - type: web\n    name: api-service\n    env: node\n`
    );

    const state = inspectRenderReadiness(dir, { skipCliCheck: true });
    expect(state.configStatus).toBe("configured");
    expect(state.configFiles).toEqual(["render.yaml"]);
    // Render does not maintain local linkage files; remote linkage must remain "unknown"
    expect(state.linkage.linked).toBe("unknown");
    expect(state.linkage.remoteProjectId).toBeNull();
  });

  // --------------------------------------------------------------------------
  // Scenario 15: Missing Provider Configuration
  // --------------------------------------------------------------------------
  it("Scenario 15: reports configStatus: 'missing' and linked: 'unknown' for empty project", () => {
    const dir = createFixtureDir("empty-provider-");
    const providers = discoverProviderIntegrations(dir, { skipCliCheck: true });

    expect(providers).toHaveLength(6);
    for (const p of providers) {
      expect(p.configStatus).toBe("missing");
      expect(p.configFiles).toEqual([]);
      expect(p.linkage.linked).toBe("unknown");
      expect(p.evidence.confidence).toBe("low");
    }
  });

  // --------------------------------------------------------------------------
  // Scenario 16: Unknown Linkage Status (Absence of metadata != unlinked)
  // --------------------------------------------------------------------------
  it("Scenario 16: treats lack of .vercel/project.json as 'unknown' rather than false", () => {
    const dir = createFixtureDir("vercel-unlinked-missing-");
    writeFile(dir, "vercel.json", JSON.stringify({ framework: "vite" }));

    const state = inspectVercelReadiness(dir, { skipCliCheck: true });
    expect(state.configStatus).toBe("configured");
    expect(state.linkage.linked).toBe("unknown");
    expect(state.linkage.remoteProjectId).toBeNull();
  });

  // --------------------------------------------------------------------------
  // Scenario 17: Secret Redaction
  // --------------------------------------------------------------------------
  it("Scenario 17: redacts secret tokens, Bearer headers, and keys from CLI outputs and errors", () => {
    const sensitiveOutput = "Error: Invalid token Bearer secret_live_abcdef123456789012345678 in query key=sk_live_99999999999999999999";
    const sanitized = sanitizeCliOutput(sensitiveOutput);

    expect(sanitized).not.toContain("secret_live_abcdef123456789012345678");
    expect(sanitized).not.toContain("sk_live_99999999999999999999");
    expect(sanitized).toContain("[REDACTED]");
  });

  // --------------------------------------------------------------------------
  // Scenario 18: Timeout and Output Bounds
  // --------------------------------------------------------------------------
  it("Scenario 18: handles CLI timeout gracefully with bounded execution limits", () => {
    const cliStatus = checkProviderCli("vercel", "vercel", {
      customLookup: () => ({ found: true, path: "/fake/bin/vercel", isShim: false, extension: null }),
      customExec: () => {
        const timeoutErr = new Error("Command timed out");
        (timeoutErr as { code?: string }).code = "ETIMEDOUT";
        throw timeoutErr;
      },
      timeoutMs: 1500
    });

    expect(cliStatus.installed).toBe(true);
    expect(cliStatus.binaryVersion).toBeNull();
    expect(cliStatus.authenticated).toBe("unknown");
    expect(cliStatus.checkError).toContain("timed out");
  });

  // --------------------------------------------------------------------------
  // Scenario 19: Backward Compatibility with Milestones 1.1–1.4
  // --------------------------------------------------------------------------
  it("Scenario 19: preserves complete backward compatibility with analyzeProject and Phase 0/1 detectors", () => {
    const dir = createFixtureDir("compat-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "compat-test-app",
        version: "1.0.0",
        scripts: { build: "next build", start: "next start" },
        dependencies: { next: "14.2.0", react: "18.3.0" }
      })
    );
    writeFile(dir, "vercel.json", JSON.stringify({ framework: "nextjs" }));

    const analysis = analyzeProject(dir);

    // Existing fields remain populated and valid
    expect(analysis.projectName).toBe("compat-test-app");
    expect(analysis.primaryFramework).toBe("nextjs");
    expect(analysis.deployments.vercel.detected).toBe(true);
    expect(analysis.webReadiness.ready).toBe(true);

    // Provider inspection can be run alongside without conflict
    const providers = discoverProviderIntegrations(dir, { skipCliCheck: true });
    const vercel = providers.find((p) => p.provider === "vercel");
    expect(vercel).toBeDefined();
    expect(vercel?.configStatus).toBe("configured");
    expect(vercel?.configFiles).toContain("vercel.json");
  });
});

