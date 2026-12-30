import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { LaunchFlowError } from "@launchflow/core";
import {
  getWindowsProcessIdentity,
  terminateWindowsProcessVerified
} from "@launchflow/snapshot-manager";
import { StreamingSecretRedactor } from "./streaming-redactor.js";

export interface ProcessInvocation {
  readonly executable: string;
  readonly args: readonly string[];
}

export interface WindowsInvocationResolutionOptions {
  readonly platform?: NodeJS.Platform | undefined;
  readonly execPath?: string | undefined;
}

interface CompanionSpec {
  readonly packageName: string;
  readonly entryRelativePath: string;
  readonly label: string;
}

const WINDOWS_COMPANION_SPECS: Readonly<Record<string, CompanionSpec>> = {
  pnpm: {
    packageName: "pnpm",
    entryRelativePath: path.join("bin", "pnpm.cjs"),
    label: "pnpm"
  },
  npm: {
    packageName: "npm",
    entryRelativePath: path.join("bin", "npm-cli.js"),
    label: "npm"
  },
  npx: {
    packageName: "npm",
    entryRelativePath: path.join("bin", "npx-cli.js"),
    label: "npx"
  },
  yarn: {
    packageName: "yarn",
    entryRelativePath: path.join("bin", "yarn.js"),
    label: "yarn"
  },
  eas: {
    packageName: "eas-cli",
    entryRelativePath: path.join("bin", "run"),
    label: "eas-cli"
  }
};

const PNPM_YARN_VALUE_FLAGS = new Set([
  "-C",
  "--dir",
  "--filter",
  "-F",
  "--config",
  "--store-dir",
  "--virtual-store-dir",
  "--cwd",
  "--modules-folder"
]);

const NPM_VALUE_FLAGS = new Set(["-C", "--prefix", "--workspace", "-w", "--userconfig", "--cache"]);

function identifyPackageManagerTool(
  executable: string,
  args: readonly string[]
): { tool: "pnpm" | "npm" | "npx" | "yarn"; effectiveArgs: readonly string[] } | null {
  const exeBase = path.basename(executable).replace(/\.(cmd|bat|exe)$/i, "").toLowerCase();

  if (exeBase === "pnpm") return { tool: "pnpm", effectiveArgs: args };
  if (exeBase === "npm") return { tool: "npm", effectiveArgs: args };
  if (exeBase === "npx") return { tool: "npx", effectiveArgs: args };
  if (exeBase === "yarn" || exeBase === "yarnpkg") return { tool: "yarn", effectiveArgs: args };

  if (exeBase === "corepack") {
    const sub = args[0]?.toLowerCase();
    if (sub === "pnpm") return { tool: "pnpm", effectiveArgs: args.slice(1) };
    if (sub === "yarn" || sub === "yarnpkg") return { tool: "yarn", effectiveArgs: args.slice(1) };
    if (sub === "npm") return { tool: "npm", effectiveArgs: args.slice(1) };
    if (sub === "npx") return { tool: "npx", effectiveArgs: args.slice(1) };
  }

  if (exeBase === "node" || exeBase === "nodejs") {
    const scriptArg = args[0];
    if (!scriptArg) return null;
    const scriptBase = path.basename(scriptArg).toLowerCase();
    if (scriptBase === "pnpm.cjs" || scriptBase === "pnpm.js") {
      return { tool: "pnpm", effectiveArgs: args.slice(1) };
    }
    if (scriptBase === "npm-cli.js") {
      return { tool: "npm", effectiveArgs: args.slice(1) };
    }
    if (scriptBase === "npx-cli.js") {
      return { tool: "npx", effectiveArgs: args.slice(1) };
    }
    if (scriptBase === "yarn.js") {
      return { tool: "yarn", effectiveArgs: args.slice(1) };
    }
    if (scriptBase === "corepack.js") {
      const sub = args[1]?.toLowerCase();
      if (sub === "pnpm") return { tool: "pnpm", effectiveArgs: args.slice(2) };
      if (sub === "yarn" || sub === "yarnpkg") return { tool: "yarn", effectiveArgs: args.slice(2) };
      if (sub === "npm") return { tool: "npm", effectiveArgs: args.slice(2) };
      if (sub === "npx") return { tool: "npx", effectiveArgs: args.slice(2) };
    }
  }

  return null;
}

function findFirstSubcommand(args: readonly string[], valueFlags: ReadonlySet<string>): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      return null;
    }
    if (arg.startsWith("-")) {
      if (!arg.includes("=") && valueFlags.has(arg)) {
        i++; // skip flag's value
      }
      continue;
    }
    return arg.toLowerCase();
  }
  return null;
}

function hasPreSeparatorFlag(args: readonly string[], flags: ReadonlySet<string>): boolean {
  for (const arg of args) {
    if (arg === "--") break;
    if (flags.has(arg)) return true;
  }
  return false;
}

/**
 * Enforces Gate 3 (`EXTERNAL_ACTIONS_BLOCKED`) against remote package download/execution
 * (`npx` without `--no-install`/`--offline`, `pnpm dlx`/`create`, `yarn dlx`/`create`,
 * `npm exec`/`init`/`create`, and equivalent Corepack/Node companion invocations).
 * Enforced identically across Windows, Linux, and macOS.
 */
export function assertGate3PackageExecutionPolicy(
  executable: string,
  args: readonly string[]
): void {
  const identified = identifyPackageManagerTool(executable, args);
  if (!identified) {
    return;
  }

  const { tool, effectiveArgs } = identified;
  const infoFlags = new Set(["--version", "-v", "-V", "--help", "-h"]);
  if (effectiveArgs.length > 0 && infoFlags.has(effectiveArgs[0]!)) {
    return;
  }

  if (tool === "npx") {
    const hasOfflineOrNoInstall = hasPreSeparatorFlag(
      effectiveArgs,
      new Set(["--no-install", "--no", "--offline"])
    );
    const hasYes = hasPreSeparatorFlag(effectiveArgs, new Set(["--yes", "-y"]));
    if (!hasOfflineOrNoInstall || hasYes) {
      throw new LaunchFlowError(
        `Remote npx package execution is blocked while Gate 3 (EXTERNAL_ACTIONS_BLOCKED) is locked. Pass --no-install or --offline without --yes/-y for local package execution.`,
        "EXTERNAL_ACTIONS_BLOCKED",
        "Use locally installed workspace binaries with `npx --no-install <cmd>`."
      );
    }
    return;
  }

  if (tool === "pnpm" || tool === "yarn") {
    const subcommand = findFirstSubcommand(effectiveArgs, PNPM_YARN_VALUE_FLAGS);
    if (subcommand === "dlx" || subcommand === "create") {
      throw new LaunchFlowError(
        `Remote "${tool} ${subcommand}" execution is blocked while Gate 3 (EXTERNAL_ACTIONS_BLOCKED) is locked.`,
        "EXTERNAL_ACTIONS_BLOCKED",
        "Use locally installed workspace dependencies instead of remote package downloads."
      );
    }
    return;
  }

  if (tool === "npm") {
    const subcommand = findFirstSubcommand(effectiveArgs, NPM_VALUE_FLAGS);
    if (subcommand === "init" || subcommand === "create") {
      throw new LaunchFlowError(
        `Remote "npm ${subcommand}" execution is blocked while Gate 3 (EXTERNAL_ACTIONS_BLOCKED) is locked.`,
        "EXTERNAL_ACTIONS_BLOCKED",
        "Use locally installed workspace dependencies instead of remote package downloads."
      );
    }
    if (subcommand === "exec" || subcommand === "x") {
      const hasOfflineOrNo = hasPreSeparatorFlag(
        effectiveArgs,
        new Set(["--no-install", "--no", "--offline"])
      );
      const hasYes = hasPreSeparatorFlag(effectiveArgs, new Set(["--yes", "-y"]));
      if (!hasOfflineOrNo || hasYes) {
        throw new LaunchFlowError(
          `Remote "npm ${subcommand}" execution is blocked while Gate 3 (EXTERNAL_ACTIONS_BLOCKED) is locked. Pass --no-install or --offline without --yes/-y.`,
          "EXTERNAL_ACTIONS_BLOCKED",
          "Use locally installed workspace binaries with --no-install."
        );
      }
    }
  }
}

function verifyContainment(baseDir: string, targetFile: string, label: string): void {
  const rel = path.relative(baseDir, targetFile);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new LaunchFlowError(
      `Resolved ${label} entry point "${targetFile}" escapes package directory "${baseDir}".`,
      "PROCESS_SPAWN_FAILED",
      `Ensure ${label} is properly installed.`
    );
  }
}

function readPackageName(pkgJsonPath: string, label: string): string {
  try {
    const rawPkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as { name?: unknown };
    return typeof rawPkg.name === "string" ? rawPkg.name : "";
  } catch (err: unknown) {
    throw new LaunchFlowError(
      `Failed to parse ${label} package manifest at "${pkgJsonPath}": ${err instanceof Error ? err.message : String(err)}`,
      "PROCESS_SPAWN_FAILED"
    );
  }
}

function resolveCorepackCompanion(
  exeDir: string,
  baseName: string,
  args: readonly string[],
  nodeExe: string
): ProcessInvocation | null {
  if (baseName !== "pnpm" && baseName !== "yarn" && baseName !== "yarnpkg") {
    return null;
  }
  const toolName = baseName === "yarnpkg" ? "yarn" : baseName;
  const corepackDir = path.resolve(exeDir, "node_modules", "corepack");
  const corepackPkgJson = path.resolve(corepackDir, "package.json");
  if (!fs.existsSync(corepackPkgJson)) {
    return null;
  }

  const pkgName = readPackageName(corepackPkgJson, "corepack");
  if (pkgName !== "corepack") {
    return null;
  }

  // Corepack ships per-tool shims in dist/<tool>.js (e.g. dist/pnpm.js, dist/yarn.js)
  // or unified dist/corepack.js
  const toolEntry = path.resolve(corepackDir, "dist", `${toolName}.js`);
  if (fs.existsSync(toolEntry)) {
    verifyContainment(corepackDir, toolEntry, `corepack-${toolName}`);
    return {
      executable: nodeExe,
      args: [toolEntry, ...args]
    };
  }

  const unifiedEntry = path.resolve(corepackDir, "dist", "corepack.js");
  if (fs.existsSync(unifiedEntry)) {
    verifyContainment(corepackDir, unifiedEntry, "corepack");
    return {
      executable: nodeExe,
      args: [unifiedEntry, toolName, ...args]
    };
  }

  return null;
}

/**
 * Safely resolves Windows-specific executable invocation without arbitrary shell execution.
 * When Node.js spawns .cmd/.bat files with shell: false on Windows, it throws EINVAL (CVE-2024-27980).
 * For verified package manager installations (pnpm, npm, npx, yarn Classic, and Corepack),
 * we resolve the verified JavaScript CLI entry point and invoke it directly via process.execPath
 * (node.exe) with shell: false.
 */
export function resolveWindowsInvocation(
  executable: string,
  args: readonly string[],
  options?: WindowsInvocationResolutionOptions
): ProcessInvocation {
  const platform = options?.platform ?? process.platform;
  if (platform !== "win32") {
    return { executable, args };
  }

  const lower = executable.toLowerCase();
  if (!lower.endsWith(".cmd") && !lower.endsWith(".bat")) {
    return { executable, args };
  }

  const rawBaseName = path.basename(executable).replace(/\.(cmd|bat)$/i, "").toLowerCase();
  const baseName = rawBaseName === "yarnpkg" ? "yarn" : rawBaseName;
  const spec = WINDOWS_COMPANION_SPECS[baseName];

  // Explicitly allowlist verified package managers on Windows
  if (!spec) {
    throw new LaunchFlowError(
      `Unsupported Windows batch executable "${executable}". Direct execution of arbitrary .cmd/.bat files with shell: false is blocked.`,
      "PROCESS_SPAWN_FAILED",
      `Only verified package manager and CLI wrappers (pnpm, npm, npx, yarn, eas) are supported on Windows. Use a native binary or configure a supported package manager.`
    );
  }

  const exeDir = path.dirname(executable);
  const nodeExe = options?.execPath ?? process.execPath;
  const pkgDir = path.resolve(exeDir, "node_modules", spec.packageName);
  const pkgJsonPath = path.resolve(pkgDir, "package.json");
  let candidateEntryPoint = path.resolve(pkgDir, spec.entryRelativePath);
  if (spec.packageName === "eas-cli" && !fs.existsSync(candidateEntryPoint)) {
    const altRunJs = path.resolve(pkgDir, "bin", "run.js");
    if (fs.existsSync(altRunJs)) {
      candidateEntryPoint = altRunJs;
    }
  }

  // 1. Verify containment
  verifyContainment(pkgDir, candidateEntryPoint, spec.label);

  // 2. Check standard layout first; if absent, check Corepack layout for pnpm/yarn
  if (!fs.existsSync(pkgJsonPath)) {
    const corepackInvocation = resolveCorepackCompanion(exeDir, rawBaseName, args, nodeExe);
    if (corepackInvocation) {
      return corepackInvocation;
    }

    throw new LaunchFlowError(
      `Cannot resolve ${spec.label} entry point for "${executable}". Expected package manifest at "${pkgJsonPath}" was not found.`,
      "PROCESS_SPAWN_FAILED",
      `Ensure ${spec.label} is installed in system PATH with its companion node_modules directory.`
    );
  }

  // 3. Verify package.json identifies as the expected package
  const pkgName = readPackageName(pkgJsonPath, spec.label);
  if (pkgName !== spec.packageName) {
    throw new LaunchFlowError(
      `Package manifest at "${pkgJsonPath}" does not identify as "${spec.packageName}" (found "${pkgName}").`,
      "PROCESS_SPAWN_FAILED",
      `Verify the integrity of the ${spec.label} installation.`
    );
  }

  // 4. Verify JavaScript entry point file exists
  if (!fs.existsSync(candidateEntryPoint)) {
    throw new LaunchFlowError(
      `${spec.label} JavaScript CLI entry point was not found at "${candidateEntryPoint}".`,
      "PROCESS_SPAWN_FAILED",
      `Ensure ${spec.label} installation contains ${spec.entryRelativePath.replace(/\\/g, "/")}.`
    );
  }

  // 5. Verify realpath containment when both paths exist on disk
  try {
    const realPkgDir = fs.realpathSync(pkgDir);
    const realEntry = fs.realpathSync(candidateEntryPoint);
    verifyContainment(realPkgDir, realEntry, spec.label);
  } catch (err: unknown) {
    if (err instanceof LaunchFlowError) throw err;
    // If realpath fails (e.g. mocked execPath in tests), lexical containment above already passed
  }

  return {
    executable: nodeExe,
    args: [candidateEntryPoint, ...args]
  };
}

export interface ProcessRunOptions {
  readonly executable: string;
  readonly args: readonly string[];
  readonly workingDirectory: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly customSecrets?: readonly string[];
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onStdoutChunk?: (chunk: string) => void;
  readonly onStderrChunk?: (chunk: string) => void;
  readonly maxBufferChars?: number;
  readonly cancellationTimeoutMs?: number;
}

export interface ProcessRunResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
}

export const DEFAULT_MAX_BUFFER_CHARS = 2_000_000;
const TASKKILL_TIMEOUT_MS = 2_000;
const EXIT_WAIT_TIMEOUT_MS = 3_000;
const TERMINATE_PROCESS_TIMEOUT_MS = 2_000;
const STDIO_CLOSE_TIMEOUT_MS = 1_000;

async function runBoundedTaskkill(pid: number, timeoutMs: number): Promise<void> {
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        clearTimeout(t);
        resolve();
      }
    };

    let tk: ChildProcess;
    try {
      tk = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        shell: false,
        stdio: "ignore",
        windowsHide: true
      });
    } catch {
      resolve();
      return;
    }

    const t = setTimeout(() => {
      try {
        tk.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish();
    }, timeoutMs);

    tk.once("close", finish);
    tk.once("error", finish);
  });
}

function waitForEventWithTimeout(emitter: ChildProcess, event: "exit" | "close", timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const onEvent = () => {
      if (!settled) {
        settled = true;
        clearTimeout(t);
        resolve(true);
      }
    };
    const t = setTimeout(() => {
      if (!settled) {
        settled = true;
        emitter.removeListener(event, onEvent);
        resolve(false);
      }
    }, timeoutMs);
    emitter.once(event, onEvent);
  });
}

/**
 * Executes a child process safely using Node.js spawn with shell: false.
 * Redacts secrets from stdout/stderr on the fly using separate StreamingSecretRedactor instances.
 * Uses bounded async cancellation and verifies direct child termination.
 */
export async function runProcess(options: ProcessRunOptions): Promise<ProcessRunResult> {
  const startTime = Date.now();
  const maxBuffer = options.maxBufferChars ?? DEFAULT_MAX_BUFFER_CHARS;
  const secrets = options.customSecrets ?? [];

  // Independent streaming redactors for stdout and stderr
  const stdoutRedactor = new StreamingSecretRedactor(secrets);
  const stderrRedactor = new StreamingSecretRedactor(secrets);

  let accumulatedStdout = "";
  let accumulatedStderr = "";
  let timedOut = false;
  let cancelled = false;
  let child: ChildProcess | null = null;
  let timerId: NodeJS.Timeout | null = null;
  let childExited = false;
  let childClosed = false;
  let cancellationInFlight: Promise<boolean> | null = null;
  let spawnCreationFileTime: string | undefined;

  function appendCapped(current: string, toAdd: string): string {
    const combined = current + toAdd;
    if (combined.length > maxBuffer) {
      return `[...truncated...] ${combined.slice(combined.length - maxBuffer)}`;
    }
    return combined;
  }

  async function terminateAndVerifyChild(cp: ChildProcess): Promise<boolean> {
    if (childExited || cp.pid === undefined) {
      return true;
    }

    const totalBudget = options.cancellationTimeoutMs;
    const exitWaitMs = totalBudget ? Math.min(EXIT_WAIT_TIMEOUT_MS, totalBudget) : EXIT_WAIT_TIMEOUT_MS;
    const termWaitMs = totalBudget ? Math.min(TERMINATE_PROCESS_TIMEOUT_MS, totalBudget) : TERMINATE_PROCESS_TIMEOUT_MS;

    if (process.platform === "win32") {
      // 1. Bounded taskkill (awaited, not fire-and-forget)
      await runBoundedTaskkill(cp.pid, Math.min(TASKKILL_TIMEOUT_MS, exitWaitMs));

      // 2. Await direct child exit
      if (!childExited) {
        await waitForEventWithTimeout(cp, "exit", exitWaitMs);
      }

      // 3. Escalate to handle-pinned TerminateProcess + WaitForSingleObject if still alive
      if (!childExited && cp.pid !== undefined) {
        const res = terminateWindowsProcessVerified(cp.pid, spawnCreationFileTime, termWaitMs);
        if (!res.terminated) {
          return false;
        }
        if (!childExited) {
          await waitForEventWithTimeout(cp, "exit", Math.min(1000, termWaitMs));
        }
      }

      // 4. Wait briefly for stdio close
      if (!childClosed) {
        await waitForEventWithTimeout(cp, "close", STDIO_CLOSE_TIMEOUT_MS);
      }

      return childExited;
    }

    // POSIX bounded cancellation
    try {
      cp.kill("SIGTERM");
    } catch {
      return childExited;
    }

    const exitedGracefully = await waitForEventWithTimeout(cp, "exit", exitWaitMs);
    if (exitedGracefully || childExited) {
      if (!childClosed) {
        await waitForEventWithTimeout(cp, "close", STDIO_CLOSE_TIMEOUT_MS);
      }
      return true;
    }

    try {
      cp.kill("SIGKILL");
    } catch {
      return childExited;
    }

    const exitedForcefully = await waitForEventWithTimeout(cp, "exit", termWaitMs);
    if (!childClosed) {
      await waitForEventWithTimeout(cp, "close", STDIO_CLOSE_TIMEOUT_MS);
    }
    return exitedForcefully || childExited;
  }

  return new Promise<ProcessRunResult>((resolve, reject) => {
    let settled = false;

    const cleanupListeners = (onAbortFn: () => void) => {
      if (timerId) {
        clearTimeout(timerId);
        timerId = null;
      }
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbortFn);
      }
    };

    // Check if already aborted before spawning
    if (options.signal?.aborted) {
      return resolve({
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "",
        durationMs: 0,
        timedOut: false,
        cancelled: true
      });
    }

    try {
      assertGate3PackageExecutionPolicy(options.executable, options.args);
      const invocation = resolveWindowsInvocation(options.executable, options.args);
      assertGate3PackageExecutionPolicy(invocation.executable, invocation.args);
      child = spawn(invocation.executable, [...invocation.args], {
        cwd: options.workingDirectory,
        env: options.env ?? process.env,
        shell: false, // MANDATORY: NEVER true
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });

      if (process.platform === "win32" && child.pid !== undefined) {
        try {
          const identity = getWindowsProcessIdentity(child.pid);
          spawnCreationFileTime = identity.creationTimeFileTime;
        } catch {
          // Best-effort capture immediately after spawn
        }
      }
    } catch (err: unknown) {
      if (err instanceof LaunchFlowError) {
        return reject(err);
      }
      const message = err instanceof Error ? err.message : String(err);
      return reject(
        new LaunchFlowError(
          `Failed to spawn process "${options.executable}": ${message}`,
          "PROCESS_SPAWN_FAILED"
        )
      );
    }

    const triggerBoundedCancellation = (cp: ChildProcess) => {
      if (!cancellationInFlight) {
        cancellationInFlight = terminateAndVerifyChild(cp).then((verified) => {
          if (!verified && !settled) {
            settled = true;
            cleanupListeners(onAbort);
            reject(
              new LaunchFlowError(
                `Failed to verify termination of child process PID ${cp.pid ?? "unknown"} ("${options.executable}") within bounded cancellation timeout.`,
                "TERMINATION_FAILED",
                "Inspect lingering OS processes manually."
              )
            );
          }
          return verified;
        });
      }
    };

    // Abort signal listener
    const onAbort = () => {
      cancelled = true;
      if (child) {
        triggerBoundedCancellation(child);
      }
    };
    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    // Timeout timer
    if (options.timeoutMs && options.timeoutMs > 0) {
      timerId = setTimeout(() => {
        timedOut = true;
        if (child) {
          triggerBoundedCancellation(child);
        }
      }, options.timeoutMs);
    }

    // Stdout streaming
    child.stdout?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const safe = stdoutRedactor.push(text);
      if (safe.length > 0) {
        accumulatedStdout = appendCapped(accumulatedStdout, safe);
        options.onStdoutChunk?.(safe);
      }
    });

    // Stderr streaming
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const safe = stderrRedactor.push(text);
      if (safe.length > 0) {
        accumulatedStderr = appendCapped(accumulatedStderr, safe);
        options.onStderrChunk?.(safe);
      }
    });

    child.on("exit", () => {
      childExited = true;
    });

    child.on("error", (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupListeners(onAbort);
      reject(
        new LaunchFlowError(
          `Child process error for "${options.executable}": ${err.message}`,
          "CHILD_PROCESS_ERROR"
        )
      );
    });

    child.on("close", (exitCode: number | null, signal: NodeJS.Signals | null) => {
      childClosed = true;
      childExited = true;
      if (settled) return;
      settled = true;
      cleanupListeners(onAbort);

      // Flush remaining buffers in both redactors
      const finalStdout = stdoutRedactor.flush();
      if (finalStdout.length > 0) {
        accumulatedStdout = appendCapped(accumulatedStdout, finalStdout);
        options.onStdoutChunk?.(finalStdout);
      }

      const finalStderr = stderrRedactor.flush();
      if (finalStderr.length > 0) {
        accumulatedStderr = appendCapped(accumulatedStderr, finalStderr);
        options.onStderrChunk?.(finalStderr);
      }

      const durationMs = Date.now() - startTime;
      resolve({
        exitCode,
        signal,
        stdout: accumulatedStdout,
        stderr: accumulatedStderr,
        durationMs,
        timedOut,
        cancelled
      });
    });
  });
}
