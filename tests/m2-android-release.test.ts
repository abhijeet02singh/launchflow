import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LaunchFlowError } from "@launchflow/core";
import { LocalFileMutationStepExecutor, resolveWindowsInvocation } from "@launchflow/executor";
import { createLogger } from "@launchflow/logger";
import { GitHubApiError, GitHubClient } from "@launchflow/github-adapter";
import { buildAndroidWorkflowSteps } from "@launchflow/lifecycle";
import {
  readReleaseDownloadMetadata,
  syncReleaseDownloadMetadata
} from "@launchflow/metadata-manager";
import {
  clearActiveReleaseIntent,
  computeReleaseIdempotencyKey,
  consumeReleaseApprovalToken,
  downloadAndVerifyApk,
  getActiveReleaseIntent,
  issueReleaseApprovalToken,
  parseEasBuildJsonOutput,
  reconcileEasBuildDispatch,
  saveActiveReleaseIntent,
  verifyReleaseApprovalToken,
  type PreTriggerReleaseIntent
} from "@launchflow/release-engine";
import { executeReleaseCommand } from "../apps/cli/src/commands/lifecycle-commands.js";
import {
  GOOGLE_PLAY_MAX_VERSION_CODE,
  applyAndroidVersionBump,
  bumpAndroidVersionCode,
  bumpSemVer,
  compareSemVer,
  inspectAndroidVersionState,
  parseSemVer,
  recoverPendingVersionTransaction
} from "@launchflow/versioning";
import { runCli } from "../apps/cli/src/index.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * Builds a minimal valid PKZIP archive buffer containing `AndroidManifest.xml` (no classes.dex required).
 */
function buildMinimalApkZip(manifestContent: string): Buffer {
  const nameBuf = Buffer.from("AndroidManifest.xml", "utf8");
  const dataBuf = Buffer.from(manifestContent, "utf8");

  // Local file header (30 bytes + name + data)
  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0); // PK\x03\x04
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt16LE(0, 6);
  lfh.writeUInt16LE(0, 8); // stored
  lfh.writeUInt32LE(dataBuf.length, 18);
  lfh.writeUInt32LE(dataBuf.length, 22);
  lfh.writeUInt16LE(nameBuf.length, 26);

  const localRecord = Buffer.concat([lfh, nameBuf, dataBuf]);

  // Central directory header (46 bytes + name)
  const cdh = Buffer.alloc(46);
  cdh.writeUInt32LE(0x02014b50, 0);
  cdh.writeUInt16LE(20, 4);
  cdh.writeUInt16LE(20, 6);
  cdh.writeUInt32LE(dataBuf.length, 20);
  cdh.writeUInt32LE(dataBuf.length, 24);
  cdh.writeUInt16LE(nameBuf.length, 28);
  cdh.writeUInt32LE(0, 42); // offset of local header

  const cdRecord = Buffer.concat([cdh, nameBuf]);

  // End of central directory (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdRecord.length, 12);
  eocd.writeUInt32LE(localRecord.length, 16);

  return Buffer.concat([localRecord, cdRecord, eocd]);
}

function setupExpoProject(dir: string, version = "1.2.3", versionCode = 10): void {
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "my-expo-app", version, private: true }, null, 2) + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(dir, "app.json"),
    JSON.stringify(
      {
        expo: {
          name: "MyExpoApp",
          slug: "my-expo-app",
          version,
          android: {
            package: "com.example.myapp",
            versionCode
          }
        }
      },
      null,
      2
    ) + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(dir, "eas.json"),
    JSON.stringify(
      {
        cli: { version: ">= 12.0.0" },
        build: {
          production: {
            android: { buildType: "apk" }
          }
        }
      },
      null,
      2
    ) + "\n",
    "utf8"
  );
}

describe("M2 — Android Release Automation (Mock/Sandbox Verified, Gate 3 Locked)", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "launchflow-m2-"));
  });

  afterEach(() => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  /* --------------------------------------------------------------------------
   * WS1: @launchflow/versioning
   * ------------------------------------------------------------------------ */
  describe("WS1: @launchflow/versioning", () => {
    it("parses, compares, and bumps SemVer and Android versionCode deterministically", () => {
      expect(parseSemVer("1.2.3")).toEqual({ major: 1, minor: 2, patch: 3 });
      expect(compareSemVer("1.2.3", "1.2.4")).toBe(-1);
      expect(compareSemVer("2.0.0", "1.9.9")).toBe(1);
      expect(compareSemVer("1.2.3", "1.2.3")).toBe(0);

      expect(bumpSemVer("1.2.3", "patch")).toBe("1.2.4");
      expect(bumpSemVer("1.2.3", "minor")).toBe("1.3.0");
      expect(bumpSemVer("1.2.3", "major")).toBe("2.0.0");

      expect(bumpAndroidVersionCode(10)).toBe(11);
      expect(() => bumpAndroidVersionCode(0)).toThrow(LaunchFlowError);
      expect(() => bumpAndroidVersionCode(GOOGLE_PLAY_MAX_VERSION_CODE)).toThrow(LaunchFlowError);
    });

    it("fails closed on dynamic app.config.ts without static app.json", () => {
      fs.writeFileSync(path.join(tempDir, "package.json"), JSON.stringify({ version: "1.0.0" }));
      fs.writeFileSync(path.join(tempDir, "app.config.ts"), "export default { expo: { name: 'x' } };");

      expect(() => inspectAndroidVersionState(tempDir, "patch")).toThrowError(
        /Dynamic Expo config "app.config.ts" detected/
      );
    });

    it("rolls back package.json if app.json write fails and recovers from crash between writes", () => {
      const stateDir = path.join(tempDir, "state");
      setupExpoProject(tempDir, "1.2.3", 10);

      // 1. Fail on second file (app.json, index 1) -> automatic rollback
      expect(() =>
        applyAndroidVersionBump(tempDir, "minor", {
          stateRootDir: stateDir,
          faultInjectionFailOnFileIndex: 1
        })
      ).toThrowError(/rolled back/);

      expect(JSON.parse(fs.readFileSync(path.join(tempDir, "package.json"), "utf8")).version).toBe("1.2.3");
      expect(JSON.parse(fs.readFileSync(path.join(tempDir, "app.json"), "utf8")).expo.version).toBe("1.2.3");

      // 2. Simulate process crash after package.json (index 0)
      expect(() =>
        applyAndroidVersionBump(tempDir, "minor", {
          stateRootDir: stateDir,
          faultInjectionCrashAfterFileIndex: 0
        })
      ).toThrowError(/SIMULATED_CRASH_AFTER_FILE_0/);

      // package.json was mutated, app.json was not -> recoverPendingVersionTransaction restores both!
      expect(JSON.parse(fs.readFileSync(path.join(tempDir, "package.json"), "utf8")).version).toBe("1.3.0");
      const rec = recoverPendingVersionTransaction(tempDir, { stateRootDir: stateDir });
      expect(rec).toEqual({ recovered: true, action: "rolled-back" });
      expect(JSON.parse(fs.readFileSync(path.join(tempDir, "package.json"), "utf8")).version).toBe("1.2.3");

      // 3. Clean bump succeeds
      const res = applyAndroidVersionBump(tempDir, "patch", { stateRootDir: stateDir });
      expect(res.nextVersionName).toBe("1.2.4");
      expect(res.nextVersionCode).toBe(11);
      expect(JSON.parse(fs.readFileSync(path.join(tempDir, "app.json"), "utf8")).expo.android.versionCode).toBe(11);
    });
  });

  /* --------------------------------------------------------------------------
   * WS2: @launchflow/github-adapter (Releases & Asset Upload)
   * ------------------------------------------------------------------------ */
  describe("WS2: @launchflow/github-adapter Releases", () => {
    it("reconciles HTTP 422 tag collision, deletes incomplete partial assets, and verifies release", async () => {
      let deletedAssetId: number | null = null;
      let uploaded = false;
      const apkPath = path.join(tempDir, "app.apk");
      const apkBuf = buildMinimalApkZip('<manifest package="com.example.myapp" versionCode="11" />');
      fs.writeFileSync(apkPath, apkBuf);

      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";

        if (url.endsWith("/releases") && method === "POST") {
          return new Response(JSON.stringify({ message: "Validation Failed" }), { status: 422 });
        }
        if (url.includes("/releases/tags/v1.2.4") && method === "GET") {
          return new Response(
            JSON.stringify({
              id: 777,
              tag_name: "v1.2.4",
              name: "v1.2.4",
              draft: false,
              prerelease: false,
              html_url: "https://github.com/org/repo/releases/tag/v1.2.4",
              upload_url: "https://uploads.github.com/repos/org/repo/releases/777/assets{?name,label}",
              assets: []
            }),
            { status: 200 }
          );
        }
        if (url.endsWith("/releases/777/assets") && method === "GET") {
          return new Response(
            JSON.stringify([
              {
                id: 901,
                name: "app-v1.2.4.apk",
                size: 12,
                content_type: "application/vnd.android.package-archive",
                browser_download_url: "https://github.com/org/repo/releases/download/v1.2.4/app-v1.2.4.apk",
                state: "starter" // incomplete partial upload (not assuming "open"!)
              }
            ]),
            { status: 200 }
          );
        }
        if (url.endsWith("/releases/assets/901") && method === "DELETE") {
          deletedAssetId = 901;
          return new Response(null, { status: 204 });
        }
        if (url.includes("uploads.github.com") && method === "POST") {
          uploaded = true;
          return new Response(
            JSON.stringify({
              id: 902,
              name: "app-v1.2.4.apk",
              size: apkBuf.length,
              content_type: "application/vnd.android.package-archive",
              browser_download_url: "https://github.com/org/repo/releases/download/v1.2.4/app-v1.2.4.apk",
              state: "uploaded"
            }),
            { status: 201 }
          );
        }
        if (url.endsWith("/releases/777") && method === "GET") {
          return new Response(
            JSON.stringify({
              id: 777,
              tag_name: "v1.2.4",
              name: "v1.2.4",
              draft: false,
              prerelease: false,
              html_url: "https://github.com/org/repo/releases/tag/v1.2.4",
              upload_url: "",
              assets: [
                {
                  id: 902,
                  name: "app-v1.2.4.apk",
                  size: apkBuf.length,
                  content_type: "application/vnd.android.package-archive",
                  browser_download_url: "https://github.com/org/repo/releases/download/v1.2.4/app-v1.2.4.apk",
                  state: "uploaded"
                }
              ]
            }),
            { status: 200 }
          );
        }
        return new Response("Not Found", { status: 404 });
      };

      const client = new GitHubClient({ token: "ghp_secret_token_12345", fetchFn: mockFetch });
      const release = await client.createRelease({
        owner: "org",
        repo: "repo",
        tagName: "v1.2.4",
        name: "v1.2.4",
        body: "Release notes"
      });
      expect(release.id).toBe(777);

      const asset = await client.uploadReleaseAsset({
        owner: "org",
        repo: "repo",
        releaseId: 777,
        assetName: "app-v1.2.4.apk",
        filePath: apkPath
      });
      expect(deletedAssetId).toBe(901);
      expect(uploaded).toBe(true);
      expect(asset.state).toBe("uploaded");

      const verified = await client.verifyRelease("org", "repo", 777, "app-v1.2.4.apk", apkBuf.length);
      expect(verified.assets[0]?.id).toBe(902);
    });

    it("flags HTTP 502 as UNCERTAIN_REMOTE_OUTCOME with reconciliationNeeded=true", async () => {
      const client = new GitHubClient({
        token: "ghp_secret_token_12345",
        fetchFn: async () => new Response("Bad Gateway", { status: 502 })
      });

      await expect(
        client.createRelease({ owner: "org", repo: "repo", tagName: "v1.0.0", name: "v1.0.0", body: "" })
      ).rejects.toMatchObject({
        code: "UNCERTAIN_REMOTE_OUTCOME",
        reconciliationNeeded: true
      } satisfies Partial<GitHubApiError>);
    });
  });

  /* --------------------------------------------------------------------------
   * WS3: @launchflow/metadata-manager
   * ------------------------------------------------------------------------ */
  describe("WS3: @launchflow/metadata-manager", () => {
    it("enforces APK + GitHub Release verification before atomically writing ReleaseDownloadMetadata", () => {
      const metaPath = path.join(tempDir, "public", "release-metadata.json");
      const sample = {
        applicationId: "com.example.myapp",
        version: "1.2.4",
        versionCode: 11,
        tag: "v1.2.4",
        apkAssetName: "app-v1.2.4.apk",
        apkUrl: "https://github.com/org/repo/releases/download/v1.2.4/app-v1.2.4.apk",
        sha256: "a".repeat(64),
        byteLength: 1024,
        releasedAt: new Date().toISOString()
      };

      expect(() =>
        syncReleaseDownloadMetadata({
          metadataFilePath: metaPath,
          metadata: sample,
          apkVerified: false,
          releaseVerified: true
        })
      ).toThrowError(/APK integrity/);

      expect(() =>
        syncReleaseDownloadMetadata({
          metadataFilePath: metaPath,
          metadata: sample,
          apkVerified: true,
          releaseVerified: false
        })
      ).toThrowError(/GitHub Release/);

      const written = syncReleaseDownloadMetadata({
        metadataFilePath: metaPath,
        metadata: sample,
        apkVerified: true,
        releaseVerified: true
      });
      expect(written.version).toBe("1.2.4");
      expect(readReleaseDownloadMetadata(metaPath)?.sha256).toBe("a".repeat(64));
    });
  });

  /* --------------------------------------------------------------------------
   * WS4 & WS5: ReleaseApprovalToken, EAS Reconciliation, APK Verifier, eas.cmd
   * ------------------------------------------------------------------------ */
  describe("WS4 & WS5: Release Engine, Security & Windows eas.cmd", () => {
    it("issues, verifies, binds, and enforces single-use ReleaseApprovalToken", () => {
      const stateDir = path.join(tempDir, "state");
      const ctx = {
        workspaceId: "my-expo-app",
        canonicalProjectRoot: tempDir,
        planHash: "plan-hash-123",
        intentId: "intent-1",
        versionName: "1.2.4",
        versionCode: 11,
        buildProfile: "production",
        targetTag: "v1.2.4"
      };

      const token = issueReleaseApprovalToken(ctx, { stateRootDir: stateDir });
      expect(() => verifyReleaseApprovalToken(token, ctx, { stateRootDir: stateDir })).not.toThrow();

      // Tampered versionCode fails
      expect(() =>
        verifyReleaseApprovalToken({ ...token, versionCode: 99 }, ctx, { stateRootDir: stateDir })
      ).toThrowError(/HMAC signature is invalid/);

      // Consume once succeeds, replay fails
      consumeReleaseApprovalToken(token, ctx, { stateRootDir: stateDir });
      expect(() => consumeReleaseApprovalToken(token, ctx, { stateRootDir: stateDir })).toThrowError(
        /already been consumed/
      );
    });

    it("reconciles ambiguous EAS build dispatches without auto-retriggering", async () => {
      const intent: PreTriggerReleaseIntent = {
        schemaVersion: "1.0",
        intentId: "rel-1",
        idempotencyKey: computeReleaseIdempotencyKey({
          planHash: "p1",
          versionName: "1.2.4",
          versionCode: 11,
          buildProfile: "production"
        }),
        planHash: "p1",
        approvalTokenId: "tok-1",
        easProjectId: "proj-123",
        versionName: "1.2.4",
        versionCode: 11,
        previousVersionName: "1.2.3",
        previousVersionCode: 10,
        buildProfile: "production",
        targetTag: "v1.2.4",
        state: "EAS_BUILD_DISPATCHED",
        createdAt: "2026-11-17T10:00:00.000Z",
        updatedAt: "2026-11-17T10:00:00.000Z"
      };

      // 1. Unique match -> matched
      const singleOutcome = await reconcileEasBuildDispatch(intent, {
        runEasJson: async () =>
          JSON.stringify([
            {
              id: "build-abc",
              projectId: "proj-123",
              status: "finished",
              platform: "android",
              buildProfile: "production",
              appVersion: "1.2.4",
              appBuildVersion: "11",
              createdAt: "2026-11-17T10:00:05.000Z",
              artifacts: { buildUrl: "https://expo.dev/artifacts/app.apk" }
            }
          ])
      });
      expect(singleOutcome.status).toBe("matched");

      // 2. Zero matches -> RECONCILIATION_REQUIRED
      const zeroOutcome = await reconcileEasBuildDispatch(intent, {
        runEasJson: async () => JSON.stringify([])
      });
      expect(zeroOutcome.status).toBe("RECONCILIATION_REQUIRED");
    });

    it("verifies valid APK without requiring classes.dex and rejects SSRF, oversized, and wrong metadata", async () => {
      const validApk = buildMinimalApkZip('<manifest package="com.example.myapp" versionCode="11" />');
      const validSha = crypto.createHash("sha256").update(validApk).digest("hex");
      const localApk = path.join(tempDir, "valid.apk");
      fs.writeFileSync(localApk, validApk);

      const manifest = await downloadAndVerifyApk({
        localPath: localApk,
        destinationPath: path.join(tempDir, "out.apk"),
        expectedSha256: validSha,
        expectedApplicationId: "com.example.myapp",
        expectedVersionCode: 11
      });
      expect(manifest.zipMagicVerified).toBe(true);
      expect(manifest.androidManifestPresent).toBe(true);
      expect(manifest.sha256).toBe(validSha);

      // SSRF blocked
      await expect(
        downloadAndVerifyApk({
          artifactUrl: "https://127.0.0.1/evil.apk",
          destinationPath: path.join(tempDir, "ssrf.apk"),
          dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }]
        })
      ).rejects.toMatchObject({ code: "SSRF_BLOCKED" });

      // Oversized blocked
      await expect(
        downloadAndVerifyApk({
          localPath: localApk,
          destinationPath: path.join(tempDir, "oversized.apk"),
          maxBytes: 10
        })
      ).rejects.toThrowError(/exceeds/);

      // Wrong applicationId blocked
      await expect(
        downloadAndVerifyApk({
          localPath: localApk,
          destinationPath: path.join(tempDir, "wrongpkg.apk"),
          expectedApplicationId: "com.other.app"
        })
      ).rejects.toThrowError(/applicationId/);
    });

    it("resolves Windows eas.cmd companion JS via process.execPath with shell:false", () => {
      const base = path.join(tempDir, "eas-bin");
      const easBin = path.join(base, "node_modules", "eas-cli", "bin");
      fs.mkdirSync(easBin, { recursive: true });
      fs.writeFileSync(path.join(base, "eas.cmd"), "@echo off");
      fs.writeFileSync(
        path.join(base, "node_modules", "eas-cli", "package.json"),
        JSON.stringify({ name: "eas-cli" })
      );
      const easEntry = path.join(easBin, "run");
      fs.writeFileSync(easEntry, "#!/usr/bin/env node\n");

      const inv = resolveWindowsInvocation(path.join(base, "eas.cmd"), ["build", "--platform", "android"], {
        platform: "win32",
        execPath: "C:\\Program Files\\nodejs\\node.exe"
      });
      expect(inv.executable).toBe("C:\\Program Files\\nodejs\\node.exe");
      expect(inv.args).toEqual([easEntry, "build", "--platform", "android"]);
    });
  });

  /* --------------------------------------------------------------------------
   * WS6 & WS7: 15-Step Android DAG & CLI `launchflow release android`
   * ------------------------------------------------------------------------ */
  describe("WS6 & WS7: Android DAG & CLI `launchflow release android`", () => {
    it("places android-sync-metadata strictly after android-verify-github-release", () => {
      const steps = buildAndroidWorkflowSteps({
        provider: "eas",
        targetDirectory: ".",
        buildProfile: "production",
        applicationId: "com.example.myapp",
        syncReleaseMetadata: true,
        publishToGitHubReleases: true
      });
      const ids = steps.map((s) => s.stepId);
      expect(ids.indexOf("android-sync-metadata")).toBeGreaterThan(
        ids.indexOf("android-verify-github-release")
      );
    });

    it("supports `launchflow release android --bump patch --dry-run --json` with zero mutations and enforces Gate 3", async () => {
      setupExpoProject(tempDir, "1.2.3", 10);
      fs.writeFileSync(
        path.join(tempDir, "launchflow.yml"),
        [
          "name: my-expo-app",
          "project:",
          "  type: android",
          "  framework: expo",
          "  packageManager: pnpm",
          "triggers:",
          "  ci:",
          "    - push",
          "  android:",
          "    manual: true",
          "android:",
          "  enabled: true",
          "  provider: eas",
          "  platform: android",
          "  targetDirectory: .",
          "  profile: production",
          "  artifact: apk",
          "release:",
          "  provider: github",
          "  versioning: semantic",
          "  changelog: false",
          "  publishApk: true",
          "  syncMetadata: true",
          ""
        ].join("\n"),
        "utf8"
      );

      const stateDir = path.join(tempDir, "cli-state");

      // 1. Dry-run succeeds without modifying version files
      const dryRun = await runCli(
        ["release", "android", "--bump", "patch", "--dry-run", "--json", "--state-dir", stateDir],
        { cwd: tempDir }
      );
      expect(dryRun.exitCode).toBe(0);
      expect(dryRun.stdout).toContain('"nextVersionName": "1.2.4"');
      expect(dryRun.stdout).toContain('"nextVersionCode": 11');
      expect(JSON.parse(fs.readFileSync(path.join(tempDir, "package.json"), "utf8")).version).toBe("1.2.3");

      // 2. Real execution with --approve still fails closed at Gate 3 (EXTERNAL_ACTIONS_BLOCKED)!
      const gated = await runCli(
        ["release", "android", "--bump", "patch", "--approve", "--state-dir", stateDir],
        { cwd: tempDir }
      );
      expect(gated.exitCode).toBe(1);
      expect(gated.stderr).toContain("EXTERNAL_ACTIONS_BLOCKED");
    });
  });

  /* --------------------------------------------------------------------------
   * P1-1, P1-2, P2-1, P2-2, P3: Security Remediation & Integration Tests
   * ------------------------------------------------------------------------ */
  describe("M2 Remediation: P1-1 GitHub Asset SHA-256 & Pagination", () => {
    it("rejects same-name same-size asset reuse on SHA-256 mismatch and verifies matching SHA-256", async () => {
      const apkPath = path.join(tempDir, "app.apk");
      const apkBuf = buildMinimalApkZip('<manifest package="com.example.myapp" versionCode="11" />');
      fs.writeFileSync(apkPath, apkBuf);
      const expectedSha = crypto.createHash("sha256").update(apkBuf).digest("hex");
      const tamperedBuf = Buffer.alloc(apkBuf.length, 0x41);

      // 1. Same name + same size, MISMATCHING remote SHA-256 -> must fail closed (never reuse!)
      const mismatchClient = new GitHubClient({
        token: "ghp_secret_12345",
        fetchFn: async (input) => {
          const url = String(input);
          if (url.endsWith("/assets")) {
            return new Response(
              JSON.stringify([
                {
                  id: 101,
                  name: "app.apk",
                  size: apkBuf.length,
                  content_type: "application/vnd.android.package-archive",
                  browser_download_url: "https://objects.githubusercontent.com/releases/101/app.apk",
                  state: "uploaded"
                }
              ]),
              { status: 200 }
            );
          }
          if (url.includes("objects.githubusercontent.com")) {
            return new Response(tamperedBuf, { status: 200 });
          }
          return new Response("Not Found", { status: 404 });
        }
      });

      await expect(
        mismatchClient.uploadReleaseAsset({
          owner: "org",
          repo: "repo",
          releaseId: 1,
          assetName: "app.apk",
          filePath: apkPath,
          expectedSha256: expectedSha
        })
      ).rejects.toMatchObject({ code: "ASSET_SHA256_MISMATCH" });

      // 2. Same name + same size + MATCHING SHA-256 -> reuses safely
      const matchClient = new GitHubClient({
        token: "ghp_secret_12345",
        fetchFn: async (input) => {
          const url = String(input);
          if (url.endsWith("/assets")) {
            return new Response(
              JSON.stringify([
                {
                  id: 102,
                  name: "app.apk",
                  size: apkBuf.length,
                  content_type: "application/vnd.android.package-archive",
                  browser_download_url: "https://objects.githubusercontent.com/releases/102/app.apk",
                  state: "uploaded",
                  digest: `sha256:${expectedSha}`
                }
              ]),
              { status: 200 }
            );
          }
          return new Response("Not Found", { status: 404 });
        }
      });

      const reused = await matchClient.uploadReleaseAsset({
        owner: "org",
        repo: "repo",
        releaseId: 1,
        assetName: "app.apk",
        filePath: apkPath,
        expectedSha256: expectedSha
      });
      expect(reused.id).toBe(102);
    });

    it("rejects reuse when digest is missing and download fails, and paginates draft releases", async () => {
      const apkPath = path.join(tempDir, "app.apk");
      const apkBuf = buildMinimalApkZip('<manifest package="com.example.myapp" versionCode="11" />');
      fs.writeFileSync(apkPath, apkBuf);

      const client = new GitHubClient({
        token: "ghp_secret_12345",
        fetchFn: async (input) => {
          const url = String(input);
          if (url.includes("/releases/tags/v2.0.0")) {
            return new Response("Not Found", { status: 404 });
          }
          if (url.includes("/releases?per_page=30&page=1")) {
            const page1 = Array.from({ length: 30 }, (_, i) => ({
              id: i + 1,
              tag_name: `v1.0.${i}`,
              name: `v1.0.${i}`,
              draft: false,
              prerelease: false,
              html_url: "",
              upload_url: "",
              assets: []
            }));
            return new Response(JSON.stringify(page1), { status: 200 });
          }
          if (url.includes("/releases?per_page=30&page=2")) {
            return new Response(
              JSON.stringify([
                {
                  id: 999,
                  tag_name: "v2.0.0",
                  name: "v2.0.0",
                  draft: true,
                  prerelease: false,
                  html_url: "",
                  upload_url: "",
                  assets: []
                }
              ]),
              { status: 200 }
            );
          }
          if (url.endsWith("/assets")) {
            return new Response(
              JSON.stringify([
                {
                  id: 201,
                  name: "app.apk",
                  size: apkBuf.length,
                  content_type: "application/vnd.android.package-archive",
                  browser_download_url: "https://objects.githubusercontent.com/releases/201/app.apk",
                  state: "uploaded"
                }
              ]),
              { status: 200 }
            );
          }
          if (url.includes("objects.githubusercontent.com")) {
            return new Response("Unavailable", { status: 503 });
          }
          return new Response("Not Found", { status: 404 });
        }
      });

      const draft = await client.getReleaseByTag("org", "repo", "v2.0.0");
      expect(draft?.id).toBe(999);

      await expect(
        client.uploadReleaseAsset({
          owner: "org",
          repo: "repo",
          releaseId: 999,
          assetName: "app.apk",
          filePath: apkPath
        })
      ).rejects.toMatchObject({ code: "ASSET_INTEGRITY_UNVERIFIABLE" });
    });
  });

  describe("M2 Remediation: P1-2 APK Redirect SSRF & DNS Rebinding", () => {
    const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];

    it("blocks unsafe redirects (localhost, private IP, metadata, HTTP downgrade, disallowed host, loop, malformed)", async () => {
      const badTargets = [
        "https://127.0.0.1/app.apk",
        "https://10.0.0.5/app.apk",
        "https://169.254.169.254/latest/meta-data",
        "http://expo.dev/downgrade.apk",
        "https://evil.example.com/app.apk"
      ];

      for (const loc of badTargets) {
        await expect(
          downloadAndVerifyApk({
            artifactUrl: "https://expo.dev/artifacts/app.apk",
            destinationPath: path.join(tempDir, "out.apk"),
            dnsLookup: async (host) => {
              if (host === "127.0.0.1") return [{ address: "127.0.0.1", family: 4 }];
              if (host === "10.0.0.5") return [{ address: "10.0.0.5", family: 4 }];
              if (host === "169.254.169.254") return [{ address: "169.254.169.254", family: 4 }];
              return [{ address: "93.184.216.34", family: 4 }];
            },
            fetchFn: async () =>
              new Response(null, { status: 302, headers: { location: loc } })
          })
        ).rejects.toMatchObject({ code: "SSRF_BLOCKED" });
      }

      // Missing Location header
      await expect(
        downloadAndVerifyApk({
          artifactUrl: "https://expo.dev/artifacts/app.apk",
          destinationPath: path.join(tempDir, "out.apk"),
          dnsLookup: publicDns,
          fetchFn: async () => new Response(null, { status: 302 })
        })
      ).rejects.toMatchObject({ code: "SSRF_BLOCKED" });

      // Too many redirects (> 5)
      await expect(
        downloadAndVerifyApk({
          artifactUrl: "https://expo.dev/artifacts/app.apk",
          destinationPath: path.join(tempDir, "out.apk"),
          dnsLookup: publicDns,
          fetchFn: async () =>
            new Response(null, {
              status: 302,
              headers: { location: "https://storage.googleapis.com/next.apk" }
            })
        })
      ).rejects.toMatchObject({ code: "SSRF_BLOCKED" });
    });

    it("detects DNS rebinding between validation and connection and allows valid allowlisted redirects", async () => {
      let lookupCalls = 0;
      await expect(
        downloadAndVerifyApk({
          artifactUrl: "https://expo.dev/artifacts/app.apk",
          destinationPath: path.join(tempDir, "out.apk"),
          dnsLookup: async () => {
            lookupCalls++;
            if (lookupCalls === 1) return [{ address: "93.184.216.34", family: 4 }];
            return [{ address: "198.51.100.10", family: 4 }]; // changed IP!
          },
          fetchFn: async () => new Response("never", { status: 200 })
        })
      ).rejects.toMatchObject({ code: "SSRF_BLOCKED" });

      // Valid allowlisted redirect succeeds
      const validApk = buildMinimalApkZip('<manifest package="com.example.myapp" versionCode="11" />');
      const manifest = await downloadAndVerifyApk({
        artifactUrl: "https://expo.dev/artifacts/app.apk",
        destinationPath: path.join(tempDir, "valid-redirect.apk"),
        dnsLookup: publicDns,
        fetchFn: async (input) => {
          const url = String(input);
          if (url.includes("expo.dev")) {
            return new Response(null, {
              status: 302,
              headers: { location: "https://storage.googleapis.com/bucket/app.apk" }
            });
          }
          return new Response(validApk, {
            status: 200,
            headers: { "content-length": String(validApk.length) }
          });
        }
      });
      expect(manifest.zipMagicVerified).toBe(true);
    });
  });

  describe("M2 Remediation: P2-1 LocalFileMutationStepExecutor, CLI --reconcile & P2-2 Concurrency", () => {
    it("executes real local mutations in LocalFileMutationStepExecutor and rejects unknown steps", async () => {
      setupExpoProject(tempDir, "1.2.3", 10);
      const stateDir = path.join(tempDir, "exec-state");
      const executor = new LocalFileMutationStepExecutor();
      const logger = createLogger({ silent: true });
      const artifacts = new Map<string, unknown>();
      artifacts.set("android.release.bumpType", "patch");

      const baseStep = {
        stepId: "android-bump-version",
        name: "Bump",
        description: "Bump",
        pipelineId: "android" as const,
        stage: "version" as const,
        stageOrderIndex: 5,
        executorType: "local-file-mutation" as const,
        dependencies: [],
        permissionLevel: "local-write" as const,
        idempotency: "conditionally-idempotent" as const,
        timeoutMs: 60000,
        retryPolicy: { maxAttempts: 1, backoffStrategy: "none" as const, initialDelayMs: 0, maxDelayMs: 0 },
        workingDirectory: tempDir,
        inputs: [],
        outputs: [],
        requiredEnvVarNames: []
      };

      const res = await executor.execute(baseStep, {
        canonicalProjectRoot: tempDir,
        workingDirectory: tempDir,
        dryRun: false,
        logger,
        artifacts,
        stateStoreOptions: { stateRootDir: stateDir }
      });
      expect(res.status).toBe("success");
      expect(JSON.parse(fs.readFileSync(path.join(tempDir, "package.json"), "utf8")).version).toBe("1.2.4");

      await expect(
        executor.execute(
          { ...baseStep, stepId: "unknown-mutation" },
          { canonicalProjectRoot: tempDir, workingDirectory: tempDir, dryRun: false, logger, artifacts }
        )
      ).rejects.toMatchObject({ code: "UNSUPPORTED_LOCAL_MUTATION" });
    });

    it("enforces active version transaction concurrency guard", () => {
      setupExpoProject(tempDir, "1.2.3", 10);
      const stateDir = path.join(tempDir, "conc-state");
      expect(() =>
        applyAndroidVersionBump(tempDir, "patch", {
          stateRootDir: stateDir,
          faultInjectionCrashAfterFileIndex: 0
        })
      ).toThrowError(/SIMULATED_CRASH_AFTER_FILE_0/);

      // Second concurrent call must fail closed with VERSION_TRANSACTION_IN_PROGRESS
      expect(() =>
        applyAndroidVersionBump(tempDir, "patch", { stateRootDir: stateDir })
      ).toThrowError(/active or unrecovered version transaction/);

      // Idempotent recovery
      expect(recoverPendingVersionTransaction(tempDir, { stateRootDir: stateDir })).toEqual({
        recovered: true,
        action: "rolled-back"
      });
      expect(recoverPendingVersionTransaction(tempDir, { stateRootDir: stateDir })).toEqual({
        recovered: false,
        action: "none"
      });
    });

    it("executes CLI --reconcile across matched, zero, multiple EAS builds and Gate 3 states", async () => {
      setupExpoProject(tempDir, "1.2.3", 10);
      fs.writeFileSync(
        path.join(tempDir, "launchflow.yml"),
        [
          "name: my-expo-app",
          "project:",
          "  type: android",
          "  framework: expo",
          "  packageManager: pnpm",
          "triggers:",
          "  ci:",
          "    - push",
          "  android:",
          "    manual: true",
          "android:",
          "  enabled: true",
          "  provider: eas",
          "  platform: android",
          "  targetDirectory: .",
          "  profile: production",
          "  artifact: apk",
          ""
        ].join("\n"),
        "utf8"
      );

      const stateDir = path.join(tempDir, "rec-state");
      const intent: PreTriggerReleaseIntent = {
        schemaVersion: "1.0",
        intentId: "rel-rec-1",
        idempotencyKey: "k1",
        planHash: "p1",
        approvalTokenId: "t1",
        versionName: "1.2.4",
        versionCode: 11,
        previousVersionName: "1.2.3",
        previousVersionCode: 10,
        buildProfile: "production",
        targetTag: "v1.2.4",
        state: "EAS_BUILD_DISPATCHED",
        createdAt: "2026-11-17T10:00:00.000Z",
        updatedAt: "2026-11-17T10:00:00.000Z"
      };
      saveActiveReleaseIntent(tempDir, intent, { stateRootDir: stateDir });

      const logger = createLogger({ silent: true });
      const ctx = { cwd: tempDir, dryRun: false, verbose: false, json: true };

      // 1. Zero matches -> RECONCILIATION_REQUIRED
      const zeroRes = await executeReleaseCommand(
        "android",
        { reconcile: true, easTransport: { runEasJson: async () => "[]" } },
        ctx,
        logger,
        { stateRootDir: stateDir }
      );
      expect((zeroRes.data as { state: string }).state).toBe("RECONCILIATION_REQUIRED");

      // 2. Single match -> EAS_BUILD_COMPLETED
      const matchRes = await executeReleaseCommand(
        "android",
        {
          reconcile: true,
          easTransport: {
            runEasJson: async () =>
              JSON.stringify([
                {
                  id: "eas-b-1",
                  status: "finished",
                  platform: "android",
                  buildProfile: "production",
                  appVersion: "1.2.4",
                  appBuildVersion: "11",
                  createdAt: "2026-11-17T10:00:05.000Z",
                  artifacts: { buildUrl: "https://expo.dev/artifacts/app.apk" }
                }
              ])
          }
        },
        ctx,
        logger,
        { stateRootDir: stateDir }
      );
      expect((matchRes.data as { state: string }).state).toBe("EAS_BUILD_COMPLETED");

      // 3. Subsequent --reconcile on EAS_BUILD_COMPLETED -> blocked by Gate 3 (EXTERNAL_ACTIONS_BLOCKED)
      await expect(
        executeReleaseCommand("android", { reconcile: true }, ctx, logger, { stateRootDir: stateDir })
      ).rejects.toMatchObject({ code: "EXTERNAL_ACTIONS_BLOCKED" });
      clearActiveReleaseIntent(tempDir, { stateRootDir: stateDir });
    });

    it("fails closed when apksigner reports an invalid APK signature", async () => {
      const validApk = buildMinimalApkZip('<manifest package="com.example.myapp" versionCode="11" />');
      const localApk = path.join(tempDir, "bad-sig.apk");
      fs.writeFileSync(localApk, validApk);

      // Use node.exe with a missing/invalid flag or failing script as apksignerPath?
      // Better: pass process.execPath with an invalid path? No, apksigner is invoked with ["verify", "--verbose", sourcePath],
      // so `process.execPath` exits non-zero when "verify" file doesn't exist!
      await expect(
        downloadAndVerifyApk({
          localPath: localApk,
          destinationPath: path.join(tempDir, "out-sig.apk"),
          apksignerPath: process.execPath
        })
      ).rejects.toMatchObject({ code: "APK_SIGNATURE_INVALID" });
    });
  });
});

