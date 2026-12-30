import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PINNED_GITHUB_ACTIONS,
  generateConfigBundleFromPlan,
  parseAndValidateLaunchFlowYaml
} from "@launchflow/config";
import {
  buildApplyDiffPreview,
  buildRevertDiffPreview
} from "@launchflow/diff-engine";
import {
  assertPermissionAllowed,
  issueSingleUseApprovalToken,
  validateAndResolveSafeTargetPath,
  verifyAndConsumeApprovalToken
} from "@launchflow/permissions";
import { runSetupWizard } from "@launchflow/setup-engine";
import {
  applyApprovedChanges,
  listWorkspaceSnapshots,
  loadVerifiedSnapshotRecord,
  readWorkspaceHistory,
  recordConsumedApprovalToken,
  resolveWorkspaceStateDir,
  revertSnapshot
} from "@launchflow/snapshot-manager";

const tempDirs: string[] = [];

function createTempDir(prefix = "launchflow-p4-"): string {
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

describe("Phase 4 — Configuration Generation, Diff Preview, Permissions, Apply & Revert Engine", () => {
  it("generates deterministic, byte-identical configurations and SHA-pinned GitHub Actions for Web, Android, and Both", async () => {
    const dir = createTempDir("deterministic-both-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "omni-platform",
        version: "1.0.0",
        scripts: { build: "vite build", lint: "eslint .", test: "vitest run" },
        dependencies: {
          expo: "~52.0.0",
          react: "^18.3.0",
          "react-native": "0.76.0",
          vite: "^5.4.0"
        }
      })
    );
    writeFile(
      dir,
      "app.json",
      JSON.stringify({
        expo: {
          name: "Omni App",
          version: "1.0.0",
          android: { package: "com.omni.app", versionCode: 3 }
        }
      })
    );

    const plan1 = await runSetupWizard({
      cwd: dir,
      targetArg: "both",
      webProvider: "vercel",
      androidProvider: "eas",
      nonInteractive: true
    });
    const plan2 = await runSetupWizard({
      cwd: dir,
      targetArg: "both",
      webProvider: "vercel",
      androidProvider: "eas",
      nonInteractive: true
    });

    const bundle1 = generateConfigBundleFromPlan(plan1);
    const bundle2 = generateConfigBundleFromPlan(plan2);

    expect(bundle1.files).toEqual(bundle2.files);

    const preview1 = buildApplyDiffPreview(bundle1);
    const preview2 = buildApplyDiffPreview(bundle2);
    expect(preview1.planHash).toBe(preview2.planHash);

    // Verify launchflow.yml parses and validates cleanly
    const launchflowFile = bundle1.files.find((f) => f.relativePath === "launchflow.yml");
    expect(launchflowFile).toBeDefined();
    const parsedYaml = parseAndValidateLaunchFlowYaml(launchflowFile!.proposedContent);
    expect(parsedYaml.web?.provider).toBe("vercel");
    expect(parsedYaml.android?.provider).toBe("eas");
    expect(parsedYaml.triggers.android?.manual).toBe(true);

    // Verify GitHub Actions use immutable commit SHAs and strictly separated triggers
    const webWorkflow = bundle1.files.find(
      (f) => f.relativePath === ".github/workflows/launchflow-web.yml"
    );
    const androidWorkflow = bundle1.files.find(
      (f) => f.relativePath === ".github/workflows/launchflow-android-release.yml"
    );

    expect(webWorkflow?.proposedContent).toContain(PINNED_GITHUB_ACTIONS.checkout);
    expect(webWorkflow?.proposedContent).toContain("permissions:\n  contents: read");
    expect(webWorkflow?.proposedContent).not.toContain("EXPO_TOKEN");

    expect(androidWorkflow?.proposedContent).toContain(PINNED_GITHUB_ACTIONS.expoSetup);
    expect(androidWorkflow?.proposedContent).toContain("workflow_dispatch:");
    expect(androidWorkflow?.proposedContent).not.toContain("VERCEL_TOKEN");
  });

  it("enforces path safety: blocks ../ traversal, Windows drive letters, UNC paths, reserved names, ADS, trailing dots/spaces, .env/secret files, and symlink escapes", () => {
    const rootDir = createTempDir("path-safety-");
    const outsideDir = createTempDir("outside-target-");
    writeFile(outsideDir, "secret.txt", "TOP_SECRET");

    // 1. Relative traversal
    expect(() => validateAndResolveSafeTargetPath(rootDir, "../escape.yml")).toThrow(
      /Path traversal/
    );
    expect(() => validateAndResolveSafeTargetPath(rootDir, "sub/../../escape.yml")).toThrow(
      /Path traversal/
    );

    // 2. Drive letter & UNC paths & absolute paths
    expect(() => validateAndResolveSafeTargetPath(rootDir, "C:\\Windows\\System32\\cmd.exe")).toThrow(
      /Absolute, drive-qualified, or UNC/
    );
    expect(() => validateAndResolveSafeTargetPath(rootDir, "\\\\server\\share\\file.yml")).toThrow(
      /Absolute, drive-qualified, or UNC/
    );
    expect(() => validateAndResolveSafeTargetPath(rootDir, "/etc/passwd")).toThrow(
      /Absolute, drive-qualified, or UNC/
    );

    // 3. Windows reserved device names
    expect(() => validateAndResolveSafeTargetPath(rootDir, "CON.yml")).toThrow(
      /reserved Windows device name/
    );
    expect(() => validateAndResolveSafeTargetPath(rootDir, "sub/NUL.json")).toThrow(
      /reserved Windows device name/
    );

    // 4. Protected secret files and .git
    expect(() => validateAndResolveSafeTargetPath(rootDir, ".env")).toThrow(
      /Protected secret/
    );
    expect(() => validateAndResolveSafeTargetPath(rootDir, ".env.production")).toThrow(
      /Protected secret/
    );
    expect(() => validateAndResolveSafeTargetPath(rootDir, "android/release.keystore")).toThrow(
      /Protected secret/
    );
    expect(() => validateAndResolveSafeTargetPath(rootDir, ".git/config")).toThrow(
      /Modifying internal \.git/
    );

    // 5. NTFS Alternate Data Streams (ADS) and Windows trailing dots/spaces (Fix 1 regressions)
    expect(() =>
      validateAndResolveSafeTargetPath(rootDir, "launchflow.yml:hiddenstream")
    ).toThrow(/Colon characters and NTFS Alternate Data Streams/);
    expect(() =>
      validateAndResolveSafeTargetPath(rootDir, ".env:stream")
    ).toThrow(/Colon characters and NTFS Alternate Data Streams/);
    expect(() =>
      validateAndResolveSafeTargetPath(rootDir, "launchflow.yml.")
    ).toThrow(/Ambiguous Windows path segment/);
    expect(() =>
      validateAndResolveSafeTargetPath(rootDir, ".env.")
    ).toThrow(/Ambiguous Windows path segment/);
    expect(() =>
      validateAndResolveSafeTargetPath(rootDir, "subdir /launchflow.yml")
    ).toThrow(/Ambiguous Windows path segment/);

    // 6. Symlink / Junction escape protection
    const linkPath = path.join(rootDir, "linked-dir");
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideDir, linkPath, process.platform === "win32" ? "junction" : "dir");
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    if (symlinkCreated) {
      expect(() => validateAndResolveSafeTargetPath(rootDir, "linked-dir/malicious.yml")).toThrow(
        /Symlink or junction escape blocked/
      );
    }
  });

  it("enforces single-use ApprovalToken lifecycle, validates approvedFiles strictly, blocks replay, and invalidates approval if plan or disk changes", async () => {
    const dir = createTempDir("approval-lifecycle-");
    const stateDir = createTempDir("state-store-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "token-app",
        scripts: { build: "vite build" },
        dependencies: { react: "^18.0.0", vite: "^5.0.0" }
      })
    );

    const plan = await runSetupWizard({
      cwd: dir,
      targetArg: "web",
      webProvider: "netlify",
      nonInteractive: true
    });
    const bundle = generateConfigBundleFromPlan(plan);
    const preview = buildApplyDiffPreview(bundle);

    // 1. External actions permission level is strictly blocked in Phase 4
    expect(() => assertPermissionAllowed("external-actions", "deploy")).toThrow(
      /EXTERNAL_ACTIONS_BLOCKED|strictly blocked/
    );

    // 2. Apply without token fails with APPROVAL_REQUIRED
    expect(() => applyApprovedChanges(bundle, null, { stateRootDir: stateDir })).toThrow(
      /Explicit user approval is required/
    );

    // 3. Rejects tampered approvedFiles (missing, extra, reordered, or modified entry) even if planHash matches
    const baseToken = issueSingleUseApprovalToken(preview);
    expect(() =>
      verifyAndConsumeApprovalToken(
        { ...baseToken, tokenId: "tampered-empty", approvedFiles: [] },
        preview
      )
    ).toThrow(/approvedFiles count/);

    expect(() =>
      verifyAndConsumeApprovalToken(
        {
          ...baseToken,
          tokenId: "tampered-reordered",
          approvedFiles: [...baseToken.approvedFiles].reverse()
        },
        preview
      )
    ).toThrow(/approvedFiles mismatch/);

    expect(() =>
      verifyAndConsumeApprovalToken(
        {
          ...baseToken,
          tokenId: "tampered-entry-hash",
          approvedFiles: baseToken.approvedFiles.map((entry, idx) =>
            idx === 0 ? { ...entry, afterHash: "deadbeef" } : entry
          )
        },
        preview
      )
    ).toThrow(/approvedFiles mismatch/);

    // 4. Issue token, then modify a target file on disk before apply -> token invalidated!
    const tokenInvalidatedByDisk = issueSingleUseApprovalToken(preview);
    writeFile(dir, "netlify.toml", "# unexpected external edit\n");

    const expectedBeforeHashes: Record<string, string | null> = {};
    for (const f of preview.files) {
      expectedBeforeHashes[f.relativePath] = f.before.sha256;
    }

    expect(() =>
      applyApprovedChanges(bundle, tokenInvalidatedByDisk, {
        stateRootDir: stateDir,
        expectedBeforeHashes
      })
    ).toThrow(/modified externally|invalidated/);

    // Remove the external file and issue a fresh token
    fs.unlinkSync(path.join(dir, "netlify.toml"));
    const freshPreview = buildApplyDiffPreview(bundle);
    const validToken = issueSingleUseApprovalToken(freshPreview);

    const report = applyApprovedChanges(bundle, validToken, { stateRootDir: stateDir });
    expect(report.applied).toBe(true);

    // 5. Attempting to replay the same consumed token is rejected with APPROVAL_ALREADY_CONSUMED
    expect(() =>
      verifyAndConsumeApprovalToken(validToken, freshPreview)
    ).toThrow(/already been consumed/);
  });

  it("enforces atomic cross-process token consumption with wx lockfile and recovers from stale locks", async () => {
    const dir = createTempDir("concurrent-token-");
    const stateDir = createTempDir("concurrent-state-");
    writeFile(dir, "package.json", JSON.stringify({ name: "concurrent-app" }));

    const wsStateDir = resolveWorkspaceStateDir(dir, { stateRootDir: stateDir });
    fs.mkdirSync(wsStateDir, { recursive: true });

    // 1. Create a stale lockfile from a non-existent PID and old timestamp -> should be recovered automatically
    const lockPath = path.join(wsStateDir, "consumed-approvals.lock");
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 99999999, createdAt: Date.now() - 60_000 }),
      "utf8"
    );

    recordConsumedApprovalToken(dir, "stale-lock-test-token", { stateRootDir: stateDir });
    expect(fs.existsSync(lockPath)).toBe(false);

    // 2. Spawn two separate OS processes attempting to consume the exact same tokenId simultaneously
    const sharedTokenId = "shared-cross-process-token-123";
    const stateStoreDistUrl = new URL(
      "../packages/snapshot-manager/dist/index.js",
      import.meta.url
    ).href;

    const workerScript = `
      import { recordConsumedApprovalToken } from ${JSON.stringify(stateStoreDistUrl)};
      try {
        recordConsumedApprovalToken(${JSON.stringify(dir)}, ${JSON.stringify(sharedTokenId)}, { stateRootDir: ${JSON.stringify(stateDir)} });
        console.log("SUCCESS");
        process.exit(0);
      } catch (err) {
        console.log("ERROR:" + (err.code || err.message));
        process.exit(2);
      }
    `;

    const runWorker = () =>
      new Promise<{ code: number | null; output: string }>((resolve) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", workerScript], {
          stdio: ["ignore", "pipe", "pipe"]
        });
        let output = "";
        child.stdout.on("data", (chunk: Buffer) => {
          output += chunk.toString();
        });
        child.stderr.on("data", (chunk: Buffer) => {
          output += chunk.toString();
        });
        child.on("close", (code) => resolve({ code, output: output.trim() }));
      });

    const [resA, resB] = await Promise.all([runWorker(), runWorker()]);
    const outcomes = [resA.output, resB.output].sort();

    // Exactly one process must succeed and the other must fail with APPROVAL_ALREADY_CONSUMED
    expect(outcomes).toEqual(["ERROR:APPROVAL_ALREADY_CONSUMED", "SUCCESS"]);
  });

  it("stores snapshots outside the project root by default, supports idempotent apply without consuming no-op tokens, and rolls back on mid-apply or snapshot/history failure", async () => {
    const dir = createTempDir("apply-rollback-");
    const stateDir = createTempDir("user-state-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "atomic-web",
        scripts: { build: "vite build" },
        dependencies: { react: "^18.0.0", vite: "^5.0.0" }
      })
    );
    writeFile(dir, "vercel.json", '{"existing":true}\n');

    const plan = await runSetupWizard({
      cwd: dir,
      targetArg: "web",
      webProvider: "vercel",
      nonInteractive: true
    });
    const bundle = generateConfigBundleFromPlan(plan);

    // 1. Simulate mid-apply file write failure on launchflow.yml after .github/workflows/launchflow-web.yml is written
    const previewForFail = buildApplyDiffPreview(bundle);
    const failToken = issueSingleUseApprovalToken(previewForFail);

    expect(() =>
      applyApprovedChanges(bundle, failToken, {
        stateRootDir: stateDir,
        faultInjectionFailOnPath: "launchflow.yml"
      })
    ).toThrow(/automatically rolled back/);

    expect(fs.existsSync(path.join(dir, ".github/workflows/launchflow-web.yml"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "launchflow.yml"))).toBe(false);
    expect(fs.readFileSync(path.join(dir, "vercel.json"), "utf8")).toBe('{"existing":true}\n');

    // 2. Simulate snapshot persistence failure AFTER all project files are written -> must roll back project files!
    const previewForSnapFail = buildApplyDiffPreview(bundle);
    const snapFailToken = issueSingleUseApprovalToken(previewForSnapFail);

    expect(() =>
      applyApprovedChanges(bundle, snapFailToken, {
        stateRootDir: stateDir,
        faultInjectionFailSnapshotSave: true
      })
    ).toThrow(/Simulated snapshot persistence failure.*automatically rolled back/);

    expect(fs.existsSync(path.join(dir, ".github/workflows/launchflow-web.yml"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "launchflow.yml"))).toBe(false);
    expect(listWorkspaceSnapshots(dir, { stateRootDir: stateDir })).toHaveLength(0);

    // 3. Simulate history persistence failure AFTER project files and snapshot are written -> must roll back project files AND remove orphaned snapshot!
    const previewForHistFail = buildApplyDiffPreview(bundle);
    const histFailToken = issueSingleUseApprovalToken(previewForHistFail);

    expect(() =>
      applyApprovedChanges(bundle, histFailToken, {
        stateRootDir: stateDir,
        faultInjectionFailHistorySave: true
      })
    ).toThrow(/Simulated history persistence failure.*automatically rolled back/);

    expect(fs.existsSync(path.join(dir, ".github/workflows/launchflow-web.yml"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "launchflow.yml"))).toBe(false);
    expect(listWorkspaceSnapshots(dir, { stateRootDir: stateDir })).toHaveLength(0);

    // 4. Now perform a clean apply
    const previewClean = buildApplyDiffPreview(bundle);
    const cleanToken = issueSingleUseApprovalToken(previewClean);
    const applyRes = applyApprovedChanges(bundle, cleanToken, { stateRootDir: stateDir });

    expect(applyRes.applied).toBe(true);
    expect(applyRes.writtenFiles).toEqual([
      ".github/workflows/launchflow-web.yml",
      "launchflow.yml"
    ]);
    expect(applyRes.preservedFiles).toEqual(["vercel.json"]);
    expect(fs.existsSync(path.join(dir, ".launchflow"))).toBe(false);

    // 5. Applying the exact same bundle a second time is an idempotent no-op and does NOT consume the token
    const previewSecond = buildApplyDiffPreview(bundle);
    const secondToken = issueSingleUseApprovalToken(previewSecond);
    const secondRes = applyApprovedChanges(bundle, secondToken, { stateRootDir: stateDir });

    expect(secondRes.applied).toBe(false);
    expect(secondRes.idempotentNoOp).toBe(true);
    expect(secondRes.writtenFiles).toHaveLength(0);

    // Because no actionable changes occurred, `secondToken` was not consumed by the no-op check
    const secondResRepeat = applyApprovedChanges(bundle, secondToken, { stateRootDir: stateDir });
    expect(secondResRepeat.idempotentNoOp).toBe(true);
  });

  it("supports safe revert with rollback journal on mid-revert or history failure, detects external modifications, and detects snapshot corruption", async () => {
    const dir = createTempDir("revert-engine-");
    const stateDir = createTempDir("revert-state-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "revertable-app",
        scripts: { build: "next build", start: "next start" },
        dependencies: { next: "^14.2.0", react: "^18.0.0" }
      })
    );

    const plan = await runSetupWizard({
      cwd: dir,
      targetArg: "web",
      webProvider: "railway",
      nonInteractive: true
    });
    const bundle = generateConfigBundleFromPlan(plan);
    const applyPreview = buildApplyDiffPreview(bundle);
    const applyToken = issueSingleUseApprovalToken(applyPreview);

    const applyReport = applyApprovedChanges(bundle, applyToken, { stateRootDir: stateDir });
    expect(applyReport.snapshotId).toBeTruthy();
    const snapshotId = applyReport.snapshotId!;

    // 1. Modify `launchflow.yml` externally after apply -> revert must detect conflict and refuse to overwrite!
    const originalLaunchFlowYml = fs.readFileSync(path.join(dir, "launchflow.yml"), "utf8");
    fs.writeFileSync(path.join(dir, "launchflow.yml"), "# user customized line\n", "utf8");

    const snapshotRecord = loadVerifiedSnapshotRecord(dir, snapshotId, { stateRootDir: stateDir });
    const conflictingRevertPreview = buildRevertDiffPreview(snapshotRecord);
    expect(conflictingRevertPreview.hasConflicts).toBe(true);
    expect(() => issueSingleUseApprovalToken(conflictingRevertPreview)).toThrow(
      /unresolved file conflicts/
    );

    // 2. Restore `launchflow.yml` to its applied state
    fs.writeFileSync(path.join(dir, "launchflow.yml"), originalLaunchFlowYml, "utf8");
    const cleanRevertPreview = buildRevertDiffPreview(snapshotRecord);
    expect(cleanRevertPreview.hasConflicts).toBe(false);

    // 3. Simulate mid-revert failure on `railway.json` after `.github/workflows/launchflow-web.yml` and `launchflow.yml` were already unlinked
    const revertFailToken = issueSingleUseApprovalToken(cleanRevertPreview);
    expect(() =>
      revertSnapshot(dir, revertFailToken, snapshotId, {
        stateRootDir: stateDir,
        faultInjectionFailOnPath: "railway.json"
      })
    ).toThrow(/Revert failed mid-execution.*automatically rolled back/);

    // Verify revert rollback journal restored `.github/workflows/launchflow-web.yml` and `launchflow.yml`!
    expect(fs.existsSync(path.join(dir, ".github/workflows/launchflow-web.yml"))).toBe(true);
    expect(fs.readFileSync(path.join(dir, "launchflow.yml"), "utf8")).toBe(originalLaunchFlowYml);
    expect(fs.existsSync(path.join(dir, "railway.json"))).toBe(true);

    // 4. Simulate history persistence failure during revert -> must also restore all unlinked files!
    const revertHistFailToken = issueSingleUseApprovalToken(cleanRevertPreview);
    expect(() =>
      revertSnapshot(dir, revertHistFailToken, snapshotId, {
        stateRootDir: stateDir,
        faultInjectionFailHistorySave: true
      })
    ).toThrow(/Simulated history persistence failure.*automatically rolled back/);

    expect(fs.existsSync(path.join(dir, ".github/workflows/launchflow-web.yml"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "launchflow.yml"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "railway.json"))).toBe(true);

    // 5. Now perform a clean approved revert
    const revertToken = issueSingleUseApprovalToken(cleanRevertPreview);
    const revertReport = revertSnapshot(dir, revertToken, snapshotId, { stateRootDir: stateDir });

    expect(revertReport.reverted).toBe(true);
    expect(revertReport.deletedFiles).toEqual([
      ".github/workflows/launchflow-web.yml",
      "launchflow.yml",
      "railway.json"
    ]);
    expect(fs.readdirSync(dir)).toEqual(["package.json"]);

    // 6. Verify original snapshot remains immutable and history has both `apply` and `revert` events
    const stillValidSnapshot = loadVerifiedSnapshotRecord(dir, snapshotId, {
      stateRootDir: stateDir
    });
    expect(stillValidSnapshot.snapshotId).toBe(snapshotId);

    const history = readWorkspaceHistory(dir, { stateRootDir: stateDir });
    expect(history).toHaveLength(2);
    expect(history[0]?.eventType).toBe("apply");
    expect(history[1]?.eventType).toBe("revert");
    expect(history[1]?.snapshotId).toBe(snapshotId);

    // 7. Tamper with the snapshot file on disk and verify CORRUPTED_SNAPSHOT detection
    const snapshotFilePath = path.join(
      revertReport.stateDirectory,
      "snapshots",
      `${snapshotId}.json`
    );
    const rawSnapshotJson = fs.readFileSync(snapshotFilePath, "utf8");
    fs.writeFileSync(
      snapshotFilePath,
      rawSnapshotJson.replace('"selectedTarget": "web"', '"selectedTarget": "android"'),
      "utf8"
    );

    expect(() =>
      loadVerifiedSnapshotRecord(dir, snapshotId, { stateRootDir: stateDir })
    ).toThrow(/integrity verification|CORRUPTED_SNAPSHOT/);
  });
});
