import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  LaunchFlowError,
  PipelineLockError,
  ProviderError
} from "@launchflow/core";
import {
  assertGate3PackageExecutionPolicy,
  resolveWindowsInvocation,
  runProcess
} from "@launchflow/executor";
import {
  loadOrCreateMasterKey,
  resolveMasterKeyPath,
  saveActivePreTriggerIntent,
  getActivePreTriggerIntent
} from "@launchflow/providers";
import {
  AtomicReplaceError,
  atomicReplaceTarget,
  getWindowsProcessIdentity,
  recoverAtomicReplaceJournal,
  setAtomicReplaceTestHook,
  sha256File,
  verifyProtectedDacl
} from "@launchflow/snapshot-manager";
import {
  CheckpointStore,
  acquirePipelineLock,
  atomicReplaceExistingTarget,
  checkProcessLiveness,
  getProcessCreationIdentity,
  setNativeWindowsReplaceAdapter
} from "@launchflow/workflow-engine";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const isWin32 = process.platform === "win32";

describe("M1.3 — Windows Reliability, Security & Process Execution", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "launchflow-m1-3-"));
    setAtomicReplaceTestHook(null);
    setNativeWindowsReplaceAdapter(null);
  });

  afterEach(() => {
    setAtomicReplaceTestHook(null);
    setNativeWindowsReplaceAdapter(null);
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  /* --------------------------------------------------------------------------
   * WS-1: Native Windows Atomic File Replacement & Journal Recovery
   * ------------------------------------------------------------------------ */
  describe("WS-1: Native Windows Atomic File Replacement", () => {
    it("1. performs real ReplaceFileW replacement on Windows NTFS and cleans up journal/backup", () => {
      const targetPath = path.join(tempDir, "target.json");
      const stagedPath = path.join(tempDir, "staged.json");
      fs.writeFileSync(targetPath, '{"version": 1}', "utf8");
      fs.writeFileSync(stagedPath, '{"version": 2}', "utf8");

      const result = atomicReplaceTarget({ targetPath, stagedPath });

      expect(result.replacedExisting).toBe(true);
      expect(fs.readFileSync(targetPath, "utf8")).toBe('{"version": 2}');
      expect(fs.existsSync(stagedPath)).toBe(false);

      // No leftover .lf_tx_ or .lf_bak_ files
      const remaining = fs.readdirSync(tempDir);
      expect(remaining.filter((f) => f.startsWith(".lf_tx_") || f.startsWith(".lf_bak_"))).toEqual([]);
    });

    it("2. preserves original target when replacement fails (no deletion fallback)", () => {
      if (!isWin32) return;
      const targetPath = path.join(tempDir, "target.txt");
      const stagedPath = path.join(tempDir, "staged.txt");
      fs.writeFileSync(targetPath, "ORIGINAL_CONTENT", "utf8");
      fs.writeFileSync(stagedPath, "NEW_CONTENT", "utf8");

      setAtomicReplaceTestHook({
        replaceFile: () => ({ ok: false, win32ErrorCode: 5 }) // ERROR_ACCESS_DENIED
      });

      expect(() => atomicReplaceTarget({ targetPath, stagedPath })).toThrowError(AtomicReplaceError);
      expect(fs.readFileSync(targetPath, "utf8")).toBe("ORIGINAL_CONTENT");
    });

    it("3. creates backup during ReplaceFileW and cleans up only after COMMITTED", () => {
      if (!isWin32) return;
      const targetPath = path.join(tempDir, "target.txt");
      const stagedPath = path.join(tempDir, "staged.txt");
      fs.writeFileSync(targetPath, "PRE_IMAGE", "utf8");
      fs.writeFileSync(stagedPath, "POST_IMAGE", "utf8");

      let observedBackupPath = "";
      setAtomicReplaceTestHook({
        replaceFile: (t, s, b) => {
          observedBackupPath = b;
          fs.renameSync(t, b);
          fs.renameSync(s, t);
          return { ok: true };
        }
      });

      const res = atomicReplaceTarget({ targetPath, stagedPath });
      expect(res.replacedExisting).toBe(true);
      expect(observedBackupPath).toContain(".lf_bak_");
      expect(fs.existsSync(observedBackupPath)).toBe(false);
      expect(fs.readFileSync(targetPath, "utf8")).toBe("POST_IMAGE");
    });

    it("4. handles Win32 Error 1175 (ERROR_UNABLE_TO_REMOVE_REPLACED) safely", () => {
      if (!isWin32) return;
      const targetPath = path.join(tempDir, "locked.txt");
      const stagedPath = path.join(tempDir, "staged.txt");
      fs.writeFileSync(targetPath, "INTACT_ORIGINAL", "utf8");
      fs.writeFileSync(stagedPath, "STAGED", "utf8");

      setAtomicReplaceTestHook({
        replaceFile: () => ({ ok: false, win32ErrorCode: 1175 })
      });

      try {
        atomicReplaceTarget({ targetPath, stagedPath });
        expect.fail("Expected AtomicReplaceError");
      } catch (err) {
        expect(err).toBeInstanceOf(AtomicReplaceError);
        const ae = err as AtomicReplaceError;
        expect(ae.replaceErrorCode).toBe("REPLACE_TARGET_LOCKED");
        expect(ae.win32ErrorCode).toBe(1175);
        expect(ae.recoveryState).toBe("ABORTED_SAFE");
      }
      expect(fs.readFileSync(targetPath, "utf8")).toBe("INTACT_ORIGINAL");
    });

    it("5. handles Win32 Error 1176 (ERROR_UNABLE_TO_MOVE_REPLACEMENT) safely", () => {
      if (!isWin32) return;
      const targetPath = path.join(tempDir, "target1176.txt");
      const stagedPath = path.join(tempDir, "staged1176.txt");
      fs.writeFileSync(targetPath, "INTACT_1176", "utf8");
      fs.writeFileSync(stagedPath, "STAGED_1176", "utf8");

      setAtomicReplaceTestHook({
        replaceFile: () => ({ ok: false, win32ErrorCode: 1176 })
      });

      try {
        atomicReplaceTarget({ targetPath, stagedPath });
        expect.fail("Expected AtomicReplaceError");
      } catch (err) {
        expect(err).toBeInstanceOf(AtomicReplaceError);
        const ae = err as AtomicReplaceError;
        expect(ae.replaceErrorCode).toBe("REPLACE_STAGED_MOVE_FAILED");
        expect(ae.win32ErrorCode).toBe(1176);
        expect(ae.recoveryState).toBe("ABORTED_SAFE");
      }
      expect(fs.readFileSync(targetPath, "utf8")).toBe("INTACT_1176");
    });

    it("6. recovers from Win32 Error 1177 via non-clobbering MoveFileExW(backup, target, 0)", () => {
      if (!isWin32) return;
      const targetPath = path.join(tempDir, "target1177.txt");
      const stagedPath = path.join(tempDir, "staged1177.txt");
      fs.writeFileSync(targetPath, "ORIGINAL_1177", "utf8");
      fs.writeFileSync(stagedPath, "STAGED_1177", "utf8");

      setAtomicReplaceTestHook({
        replaceFile: (t, _s, b) => {
          // Error 1177: target was moved to backup, staged failed to move to target
          fs.renameSync(t, b);
          return { ok: false, win32ErrorCode: 1177 };
        }
      });

      try {
        atomicReplaceTarget({ targetPath, stagedPath });
        expect.fail("Expected AtomicReplaceError");
      } catch (err) {
        expect(err).toBeInstanceOf(AtomicReplaceError);
        const ae = err as AtomicReplaceError;
        expect(ae.replaceErrorCode).toBe("REPLACE_FAILED_ROLLED_BACK");
        expect(ae.win32ErrorCode).toBe(1177);
        expect(ae.recoveryState).toBe("ROLLED_BACK");
      }
      expect(fs.existsSync(targetPath)).toBe(true);
      expect(fs.readFileSync(targetPath, "utf8")).toBe("ORIGINAL_1177");
    });

    it("7. recovers journal after simulated crashes (SWAP_COMPLETED, BACKUP_CLEANUP_INTENT, torn EOF)", () => {
      if (!isWin32) return;
      const targetPath = path.join(tempDir, "crash.txt");
      const stagedPath = path.join(tempDir, "staged-crash.txt");
      fs.writeFileSync(targetPath, "PRE_CRASH", "utf8");
      fs.writeFileSync(stagedPath, "POST_CRASH", "utf8");

      setAtomicReplaceTestHook({ simulateCrashAfterState: "BACKUP_CLEANUP_INTENT" });
      expect(() => atomicReplaceTarget({ targetPath, stagedPath })).toThrow(/SIMULATED_CRASH_AFTER_BACKUP_CLEANUP_INTENT/);
      setAtomicReplaceTestHook(null);

      const journalFile = fs.readdirSync(tempDir).find((f) => f.endsWith(".journal"))!;
      expect(journalFile).toBeDefined();
      const journalPath = path.join(tempDir, journalFile);

      // Append a torn trailing EOF line to simulate crash mid-write
      fs.appendFileSync(journalPath, '{"seq":4,"state":"COMMI', "utf8");

      const rec = recoverAtomicReplaceJournal(journalPath, { ignoreProcessLiveness: true });
      expect(rec.recoveredState).toBe("COMMITTED");
      expect(rec.journalRemoved).toBe(true);
      expect(fs.existsSync(journalPath)).toBe(false);
      expect(fs.readFileSync(targetPath, "utf8")).toBe("POST_CRASH");
    });

    it("8. halts in RECOVERY_REQUIRED on backup hash mismatch and preserves forensic evidence", () => {
      if (!isWin32) return;
      const targetPath = path.join(tempDir, "bak-mismatch.txt");
      const stagedPath = path.join(tempDir, "staged-bm.txt");
      fs.writeFileSync(targetPath, "PRE_BM", "utf8");
      fs.writeFileSync(stagedPath, "POST_BM", "utf8");

      setAtomicReplaceTestHook({
        replaceFile: (t, s, b) => {
          fs.renameSync(t, b);
          fs.renameSync(s, t);
          // Corrupt backup
          fs.writeFileSync(b, "CORRUPTED_BACKUP", "utf8");
          return { ok: true };
        }
      });

      try {
        atomicReplaceTarget({ targetPath, stagedPath });
        expect.fail("Expected RECOVERY_REQUIRED");
      } catch (err) {
        expect(err).toBeInstanceOf(AtomicReplaceError);
        const ae = err as AtomicReplaceError;
        expect(ae.replaceErrorCode).toBe("RECOVERY_REQUIRED");
        expect(ae.recoveryState).toBe("RECOVERY_REQUIRED");
        expect(ae.backupPath && fs.existsSync(ae.backupPath)).toBe(true);
        expect(ae.journalPath && fs.existsSync(ae.journalPath)).toBe(true);
      }
    });

    it("9. halts in RECOVERY_REQUIRED on target hash mismatch and preserves forensic evidence", () => {
      if (!isWin32) return;
      const targetPath = path.join(tempDir, "tgt-mismatch.txt");
      const stagedPath = path.join(tempDir, "staged-tm.txt");
      fs.writeFileSync(targetPath, "PRE_TM", "utf8");
      fs.writeFileSync(stagedPath, "POST_TM", "utf8");

      setAtomicReplaceTestHook({
        replaceFile: (t, s, b) => {
          fs.renameSync(t, b);
          fs.renameSync(s, t);
          // Corrupt target
          fs.writeFileSync(t, "TAMPERED_TARGET", "utf8");
          return { ok: true };
        }
      });

      try {
        atomicReplaceTarget({ targetPath, stagedPath });
        expect.fail("Expected RECOVERY_REQUIRED");
      } catch (err) {
        expect(err).toBeInstanceOf(AtomicReplaceError);
        const ae = err as AtomicReplaceError;
        expect(ae.replaceErrorCode).toBe("RECOVERY_REQUIRED");
        expect(ae.recoveryState).toBe("RECOVERY_REQUIRED");
        expect(ae.backupPath && fs.existsSync(ae.backupPath)).toBe(true);
        expect(ae.journalPath && fs.existsSync(ae.journalPath)).toBe(true);
      }
    });

    it("10. validates same-volume requirement and rejects UNC/junction paths", () => {
      if (!isWin32) return;
      const stagedPath = path.join(tempDir, "staged-vol.txt");
      fs.writeFileSync(stagedPath, "data", "utf8");

      // 10a. Reject UNC network share paths
      expect(() =>
        atomicReplaceTarget({
          targetPath: "\\\\127.0.0.1\\nonexistent-share\\file.txt",
          stagedPath
        })
      ).toThrowError(AtomicReplaceError);

      // 10b. Reject real NTFS junction reparse points
      const junctionDir = path.join(tempDir, "junction-dir");
      const targetInJunction = path.join(junctionDir, "file.txt");
      const realSubDir = path.join(tempDir, "real-sub");
      fs.mkdirSync(realSubDir);
      fs.symlinkSync(realSubDir, junctionDir, "junction");

      try {
        atomicReplaceTarget({ targetPath: targetInJunction, stagedPath });
        expect.fail("Expected VOLUME_IDENTITY_UNVERIFIED");
      } catch (err) {
        expect(err).toBeInstanceOf(AtomicReplaceError);
        expect((err as AtomicReplaceError).replaceErrorCode).toBe("VOLUME_IDENTITY_UNVERIFIED");
      }
    });
  });

  /* --------------------------------------------------------------------------
   * WS-2: Call Site Integrations
   * ------------------------------------------------------------------------ */
  describe("WS-2: Critical File-Writing Call Sites", () => {
    it("11. updates CheckpointStore latest.json atomically across multiple generations on NTFS", () => {
      const gen1 = CheckpointStore.saveGeneration({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        runId: "run-1",
        generation: 1,
        lastAppliedJournalSequence: 1,
        status: "in-progress",
        planHash: "plan-a",
        stepRecords: [],
        stepResults: {}
      });
      expect(gen1.generation).toBe(1);

      const gen2 = CheckpointStore.saveGeneration({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        runId: "run-1",
        generation: 2,
        lastAppliedJournalSequence: 2,
        status: "completed",
        planHash: "plan-a",
        stepRecords: [],
        stepResults: {}
      });
      expect(gen2.generation).toBe(2);

      const latest = CheckpointStore.readAdvisoryLatest(tempDir, "web");
      expect(latest).toEqual({ runId: "run-1", generation: 2 });
    });

    it("12. updates lock heartbeat atomically without unlink-then-rename", async () => {
      const handle = await acquirePipelineLock({
        canonicalProjectRoot: tempDir,
        pipelineId: "web",
        runId: "run-hb",
        ttlMs: 5000,
        heartbeatIntervalMs: 50
      });

      const initialHeartbeat = handle.lease.heartbeatAt;
      await new Promise((r) => setTimeout(r, 150));

      const leasePath = path.join(handle.lockDir, "lease.json");
      const updated = JSON.parse(fs.readFileSync(leasePath, "utf8")) as {
        heartbeatAt: string;
        processCreationTime?: string;
      };
      expect(Date.parse(updated.heartbeatAt)).toBeGreaterThanOrEqual(Date.parse(initialHeartbeat));
      if (isWin32) {
        expect(updated.processCreationTime).toBeDefined();
      }

      handle.release();
    });

    it("persists deployment-store active intent atomically on Windows NTFS", () => {
      const stateDir = path.join(tempDir, "state");
      saveActivePreTriggerIntent(
        tempDir,
        {
          schemaVersion: "1.0",
          intentId: "intent-1",
          provider: "vercel",
          environment: "preview",
          requestFingerprint: "fp-1",
          createdAt: new Date().toISOString()
        },
        { stateRootDir: stateDir }
      );
      saveActivePreTriggerIntent(
        tempDir,
        {
          schemaVersion: "1.0",
          intentId: "intent-2",
          provider: "vercel",
          environment: "staging",
          requestFingerprint: "fp-2",
          createdAt: new Date().toISOString()
        },
        { stateRootDir: stateDir }
      );

      const loaded = getActivePreTriggerIntent(tempDir, { stateRootDir: stateDir });
      expect(loaded?.intentId).toBe("intent-2");
    });
  });

  /* --------------------------------------------------------------------------
   * WS-4: Windows Security (DACL) & Process Identity (FILETIME)
   * ------------------------------------------------------------------------ */
  describe("WS-4: Windows Security & Process Identity", () => {
    it("13. detects PID reuse via FILETIME creation timestamp mismatch", () => {
      if (!isWin32) return;
      const actualId = getWindowsProcessIdentity(process.pid);
      expect(actualId.status).toBe("alive");
      expect(actualId.creationTimeFileTime).toBeDefined();

      // Matching FILETIME -> alive
      expect(
        checkProcessLiveness(process.pid, os.hostname(), {
          expectedCreationTime: actualId.creationTimeFileTime
        })
      ).toBe("alive");

      // Mismatched FILETIME (simulating PID reuse) -> dead
      expect(
        checkProcessLiveness(process.pid, os.hostname(), {
          expectedCreationTime: "1234567890"
        })
      ).toBe("dead");
    });

    it("14. enforces and verifies protected NTFS DACL on master.key and preserves existing key on failure", () => {
      if (!isWin32) return;
      const stateRoot = path.join(tempDir, "sec-state");
      const key = loadOrCreateMasterKey({ stateRootDir: stateRoot });
      expect(key.length).toBe(64);

      const keyPath = resolveMasterKeyPath({ stateRootDir: stateRoot });
      const verification = verifyProtectedDacl(keyPath, false);
      expect(verification.valid).toBe(true);
      expect(verification.protectedDacl).toBe(true);
      expect(verification.aceCount).toBe(2);

      // Verify existing key is preserved if reading/malformed fails
      fs.writeFileSync(keyPath, "SHORT", "utf8");
      expect(() => loadOrCreateMasterKey({ stateRootDir: stateRoot })).toThrow(ProviderError);
      // Key file was NOT deleted or overwritten
      expect(fs.readFileSync(keyPath, "utf8")).toBe("SHORT");
    });
  });

  /* --------------------------------------------------------------------------
   * WS-3 & WS-5: Companion Resolution, Shell Injection & Bounded Cancellation
   * ------------------------------------------------------------------------ */
  describe("WS-3 & WS-5: Package Manager Companions & Bounded Cancellation", () => {
    it("15. resolves npm.cmd companion entry point (bin/npm-cli.js)", () => {
      const base = path.join(tempDir, "nodejs");
      const npmBin = path.join(base, "node_modules", "npm", "bin");
      fs.mkdirSync(npmBin, { recursive: true });
      fs.writeFileSync(path.join(base, "npm.cmd"), "@echo off");
      fs.writeFileSync(path.join(base, "node_modules", "npm", "package.json"), JSON.stringify({ name: "npm" }));
      const npmCli = path.join(npmBin, "npm-cli.js");
      fs.writeFileSync(npmCli, "// npm");

      const inv = resolveWindowsInvocation(path.join(base, "npm.cmd"), ["run", "test"], {
        platform: "win32",
        execPath: "C:\\Program Files\\nodejs\\node.exe"
      });
      expect(inv.executable).toBe("C:\\Program Files\\nodejs\\node.exe");
      expect(inv.args).toEqual([npmCli, "run", "test"]);
    });

    it("16. resolves pnpm.cmd companion entry point (bin/pnpm.cjs)", () => {
      const base = path.join(tempDir, "pnpm-dir");
      const pnpmBin = path.join(base, "node_modules", "pnpm", "bin");
      fs.mkdirSync(pnpmBin, { recursive: true });
      fs.writeFileSync(path.join(base, "pnpm.cmd"), "@echo off");
      fs.writeFileSync(path.join(base, "node_modules", "pnpm", "package.json"), JSON.stringify({ name: "pnpm" }));
      const pnpmCjs = path.join(pnpmBin, "pnpm.cjs");
      fs.writeFileSync(pnpmCjs, "// pnpm");

      const inv = resolveWindowsInvocation(path.join(base, "pnpm.cmd"), ["build"], {
        platform: "win32",
        execPath: "C:\\node.exe"
      });
      expect(inv.args).toEqual([pnpmCjs, "build"]);
    });

    it("17. resolves npx.cmd companion entry point (bin/npx-cli.js)", () => {
      const base = path.join(tempDir, "npx-dir");
      const npmBin = path.join(base, "node_modules", "npm", "bin");
      fs.mkdirSync(npmBin, { recursive: true });
      fs.writeFileSync(path.join(base, "npx.cmd"), "@echo off");
      fs.writeFileSync(path.join(base, "node_modules", "npm", "package.json"), JSON.stringify({ name: "npm" }));
      const npxCli = path.join(npmBin, "npx-cli.js");
      fs.writeFileSync(npxCli, "// npx");

      const inv = resolveWindowsInvocation(path.join(base, "npx.cmd"), ["--no-install", "tsc"], {
        platform: "win32",
        execPath: "C:\\node.exe"
      });
      expect(inv.args).toEqual([npxCli, "--no-install", "tsc"]);
    });

    it("18. resolves Yarn Classic and Corepack companion entry points", () => {
      const yarnBase = path.join(tempDir, "yarn-classic");
      const yarnBin = path.join(yarnBase, "node_modules", "yarn", "bin");
      fs.mkdirSync(yarnBin, { recursive: true });
      fs.writeFileSync(path.join(yarnBase, "yarn.cmd"), "@echo off");
      fs.writeFileSync(path.join(yarnBase, "node_modules", "yarn", "package.json"), JSON.stringify({ name: "yarn" }));
      const yarnJs = path.join(yarnBin, "yarn.js");
      fs.writeFileSync(yarnJs, "// yarn");

      const invYarn = resolveWindowsInvocation(path.join(yarnBase, "yarn.cmd"), ["install"], {
        platform: "win32",
        execPath: "C:\\node.exe"
      });
      expect(invYarn.args).toEqual([yarnJs, "install"]);

      // Corepack layout
      const cpBase = path.join(tempDir, "corepack-base");
      const cpDist = path.join(cpBase, "node_modules", "corepack", "dist");
      fs.mkdirSync(cpDist, { recursive: true });
      fs.writeFileSync(path.join(cpBase, "pnpm.cmd"), "@echo off");
      fs.writeFileSync(
        path.join(cpBase, "node_modules", "corepack", "package.json"),
        JSON.stringify({ name: "corepack" })
      );
      const cpPnpm = path.join(cpDist, "pnpm.js");
      fs.writeFileSync(cpPnpm, "// corepack pnpm");

      const invCp = resolveWindowsInvocation(path.join(cpBase, "pnpm.cmd"), ["--version"], {
        platform: "win32",
        execPath: "C:\\node.exe"
      });
      expect(invCp.args).toEqual([cpPnpm, "--version"]);
    });

    it("19. prevents shell injection with spaces in paths and shell metacharacters in args", async () => {
      const spacedDir = path.join(tempDir, "dir with spaces");
      const npmBin = path.join(spacedDir, "node_modules", "npm", "bin");
      fs.mkdirSync(npmBin, { recursive: true });
      const npmCmd = path.join(spacedDir, "npm.cmd");
      fs.writeFileSync(npmCmd, "@echo off");
      fs.writeFileSync(path.join(spacedDir, "node_modules", "npm", "package.json"), JSON.stringify({ name: "npm" }));
      const npmCli = path.join(npmBin, "npm-cli.js");
      fs.writeFileSync(npmCli, "console.log(JSON.stringify(process.argv.slice(2)));");

      const res = await runProcess({
        executable: isWin32 ? npmCmd : process.execPath,
        args: isWin32
          ? ["hello & echo INJECTED", "| calc.exe"]
          : [npmCli, "hello & echo INJECTED", "| calc.exe"],
        workingDirectory: tempDir
      });

      expect(res.exitCode).toBe(0);
      expect(JSON.parse(res.stdout.trim())).toEqual(["hello & echo INJECTED", "| calc.exe"]);
    });

    it("20. performs bounded process cancellation and awaits termination", async () => {
      const ac = new AbortController();
      const script = path.join(tempDir, "sleep.js");
      fs.writeFileSync(script, "setTimeout(() => {}, 30000);", "utf8");

      const runPromise = runProcess({
        executable: process.execPath,
        args: [script],
        workingDirectory: tempDir,
        signal: ac.signal,
        cancellationTimeoutMs: 2000
      });

      setTimeout(() => ac.abort(), 150);

      const res = await runPromise;
      expect(res.cancelled).toBe(true);
      expect(res.durationMs).toBeLessThan(8000);
    });

    it("21. enforces Gate 3 (EXTERNAL_ACTIONS_BLOCKED) on remote npx/dlx/corepack while allowing local execution", async () => {
      // Blocked remote invocations (both Windows .cmd and POSIX bare commands)
      const blockedCases: Array<[string, string[]]> = [
        ["npx", ["create-next-app@latest", "my-app"]],
        ["C:\\nodejs\\npx.cmd", ["-y", "cowsay", "hi"]],
        ["npx", ["--no-install", "-y", "cowsay"]],
        ["pnpm", ["dlx", "create-vite"]],
        ["C:\\npm\\pnpm.cmd", ["--dir", "apps/web", "dlx", "prisma"]],
        ["yarn", ["dlx", "create-react-app"]],
        ["corepack", ["pnpm", "dlx", "typescript"]],
        ["node", ["C:\\nodejs\\node_modules\\corepack\\dist\\corepack.js", "pnpm", "dlx", "foo"]],
        ["node", ["C:\\nodejs\\node_modules\\npm\\bin\\npx-cli.js", "remote-pkg"]],
        ["npm", ["exec", "remote-pkg"]],
        ["npm", ["init", "react-app"]]
      ];

      for (const [exe, args] of blockedCases) {
        try {
          assertGate3PackageExecutionPolicy(exe, args);
          expect.fail(`Expected EXTERNAL_ACTIONS_BLOCKED for ${exe} ${args.join(" ")}`);
        } catch (err) {
          expect(err).toBeInstanceOf(LaunchFlowError);
          expect((err as LaunchFlowError).code).toBe("EXTERNAL_ACTIONS_BLOCKED");
        }
      }

      // Allowed local invocations
      expect(() => assertGate3PackageExecutionPolicy("npx", ["--no-install", "tsc", "--noEmit"])).not.toThrow();
      expect(() => assertGate3PackageExecutionPolicy("npx", ["--offline", "vitest", "run"])).not.toThrow();
      expect(() => assertGate3PackageExecutionPolicy("pnpm", ["run", "build"])).not.toThrow();
      expect(() => assertGate3PackageExecutionPolicy("pnpm", ["--filter", "web", "test"])).not.toThrow();
      expect(() => assertGate3PackageExecutionPolicy("npm", ["exec", "--no-install", "tsc"])).not.toThrow();
      expect(() => assertGate3PackageExecutionPolicy("corepack", ["pnpm", "--version"])).not.toThrow();

      // Verify runProcess itself rejects before spawning
      await expect(
        runProcess({
          executable: "pnpm",
          args: ["dlx", "cowsay", "hi"],
          workingDirectory: tempDir
        })
      ).rejects.toThrowError(/EXTERNAL_ACTIONS_BLOCKED|Gate 3/);
    });
  });
});

