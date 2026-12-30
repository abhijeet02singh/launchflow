import child_process from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ProviderCliStatus } from "@launchflow/core";

export interface ResolvedCli {
  readonly found: boolean;
  readonly path: string | null;
  readonly isShim: boolean;
  readonly extension: string | null;
}

export interface SafeCliVerifierOptions {
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxBuffer?: number | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly customLookup?: ((cliName: string) => ResolvedCli | null) | undefined;
  readonly customExec?:
    | ((file: string, args: readonly string[]) => { stdout: string; stderr: string; status: number })
    | undefined;
  readonly authChecker?:
    | ((
        provider: string,
        cliPath: string | null,
        isShim: boolean
      ) => {
        readonly authenticated: boolean | "unknown";
        readonly accountIdentity: string | null;
      })
    | undefined;
}

export const SHIM_EXTENSIONS = new Set<string>([".cmd", ".bat"]);
export const NATIVE_WIN_EXTENSIONS = new Set<string>([".exe", ".com"]);

/**
 * Sanitizes and redacts credential tokens, passwords, and API keys from error messages or output.
 */
export function sanitizeCliOutput(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(/(?:Bearer|token|key|secret|password|auth)[:=\s]+["']?([A-Za-z0-9._~+/-]{8,})["']?/gi, (match) => {
      return match.replace(/([A-Za-z0-9._~+/-]{8,})$/, "[REDACTED]");
    })
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "[REDACTED]")
    .replace(/[\r\n\t]+/g, " ")
    .trim();
}

/**
 * Extracts a semver or version string from CLI version output (e.g. "39.3.0", "17.37.2").
 */
export function parseCliVersion(rawOutput: string): string | null {
  if (!rawOutput) return null;
  const cleaned = rawOutput.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, "").trim();

  // Try matching standard semver patterns e.g. "39.3.0", "1.2.3-alpha.1"
  const semverMatch = /(?:cli|version|v)?\s*([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)/i.exec(cleaned);
  if (semverMatch && semverMatch[1]) {
    return semverMatch[1];
  }

  // Fallback: take the first non-empty line capped at 32 characters
  const firstLine = cleaned.split("\n")[0]?.trim();
  if (firstLine && firstLine.length > 0 && firstLine.length <= 32) {
    return firstLine;
  }

  return null;
}

/**
 * Resolves a CLI executable name against PATH and platform extensions safely.
 * Detects whether a native binary (.exe or POSIX executable) or a command shim (.cmd/.bat) is present.
 */
export function resolveCliBinary(cliName: string, options: SafeCliVerifierOptions = {}): ResolvedCli {
  if (options.customLookup) {
    const custom = options.customLookup(cliName);
    if (custom) return custom;
  }

  const platform = options.platform ?? process.platform;
  const isWindows = platform === "win32";
  const env = options.env ?? process.env;

  // Case-insensitive PATH lookup on Windows
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const rawPath = env[pathKey] ?? "";
  const pathSep = isWindows ? ";" : ":";
  const searchDirs = rawPath
    .split(pathSep)
    .map((d) => d.trim())
    .filter((d) => d.length > 0);

  if (isWindows) {
    const pathextKey = Object.keys(env).find((k) => k.toUpperCase() === "PATHEXT") ?? "PATHEXT";
    const rawPathext = env[pathextKey] ?? ".COM;.EXE;.BAT;.CMD";
    const pathexts = rawPathext
      .split(";")
      .map((ext) => ext.trim().toLowerCase())
      .filter((ext) => ext.length > 0);

    let foundShim: { path: string; ext: string } | null = null;

    for (const dir of searchDirs) {
      // 1. Check native binary extensions first (.exe, .com)
      for (const ext of pathexts) {
        if (NATIVE_WIN_EXTENSIONS.has(ext)) {
          const candidate = path.join(dir, `${cliName}${ext}`);
          try {
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
              return {
                found: true,
                path: candidate,
                isShim: false,
                extension: ext
              };
            }
          } catch {
            // Ignore access errors on individual files
          }
        }
      }

      // 2. Check for shims (.cmd, .bat) if no native binary found yet in this directory
      if (!foundShim) {
        for (const ext of pathexts) {
          if (SHIM_EXTENSIONS.has(ext)) {
            const candidate = path.join(dir, `${cliName}${ext}`);
            try {
              if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
                foundShim = { path: candidate, ext };
                break;
              }
            } catch {
              // Ignore access errors
            }
          }
        }
      }
    }

    // If native binary was found, it returned above. If a shim was found, return it.
    if (foundShim) {
      return {
        found: true,
        path: foundShim.path,
        isShim: true,
        extension: foundShim.ext
      };
    }

    return {
      found: false,
      path: null,
      isShim: false,
      extension: null
    };
  }

  // POSIX resolution
  for (const dir of searchDirs) {
    const candidate = path.join(dir, cliName);
    try {
      if (fs.existsSync(candidate)) {
        const ext = path.extname(candidate).toLowerCase();
        if (SHIM_EXTENSIONS.has(ext)) {
          return {
            found: true,
            path: candidate,
            isShim: true,
            extension: ext
          };
        }
        // Verify executable permission
        fs.accessSync(candidate, fs.constants.X_OK);
        return {
          found: true,
          path: candidate,
          isShim: false,
          extension: null
        };
      }
    } catch {
      // Not executable or inaccessible
    }
  }

  return {
    found: false,
    path: null,
    isShim: false,
    extension: null
  };
}

/**
 * Safely verifies a CLI binary without executing shell wrappers or scripts.
 * Adheres strictly to:
 * - Native `.exe` / POSIX binary execution with shell: false.
 * - `.cmd` and `.bat` shims are never executed under no-shell policy.
 * - Bounded execution timeout (default 1500ms) and bounded output buffer (64KB).
 * - Redacted credentials from execution environment.
 */
export function checkProviderCli(
  cliName: string,
  provider: string,
  options: SafeCliVerifierOptions = {}
): ProviderCliStatus {
  const resolved = resolveCliBinary(cliName, options);

  if (!resolved.found || !resolved.path) {
    return {
      checked: true,
      installed: false,
      binaryVersion: null,
      authenticated: "unknown",
      accountIdentity: null,
      checkError: null
    };
  }

  // Windows command script (.cmd / .bat) safety guard: NEVER execute
  if (resolved.isShim) {
    let authStatus: boolean | "unknown" = "unknown";
    let identity: string | null = null;
    if (options.authChecker) {
      const auth = options.authChecker(provider, resolved.path, true);
      authStatus = auth.authenticated;
      identity = auth.accountIdentity;
    }

    return {
      checked: true,
      installed: true,
      binaryVersion: null,
      authenticated: authStatus,
      accountIdentity: identity,
      checkError: "Command shim detected (.cmd/.bat); execution skipped because shell execution is disabled."
    };
  }

  // Native binary verification with shell: false
  const timeoutMs = options.timeoutMs ?? 1500;
  const maxBuffer = options.maxBuffer ?? 64 * 1024;

  if (options.customExec) {
    try {
      const res = options.customExec(resolved.path, ["--version"]);
      if (res.status === 0) {
        const version = parseCliVersion(res.stdout);
        let authStatus: boolean | "unknown" = "unknown";
        let identity: string | null = null;
        if (options.authChecker) {
          const auth = options.authChecker(provider, resolved.path, false);
          authStatus = auth.authenticated;
          identity = auth.accountIdentity;
        }

        return {
          checked: true,
          installed: true,
          binaryVersion: version,
          authenticated: authStatus,
          accountIdentity: identity,
          checkError: null
        };
      }
      return {
        checked: true,
        installed: true,
        binaryVersion: null,
        authenticated: "unknown",
        accountIdentity: null,
        checkError: sanitizeCliOutput(res.stderr || `CLI process exited with code ${res.status}`)
      };
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      return {
        checked: true,
        installed: true,
        binaryVersion: null,
        authenticated: "unknown",
        accountIdentity: null,
        checkError: sanitizeCliOutput(errMsg)
      };
    }
  }

  try {
    // Strip sensitive tokens from execution environment
    const cleanEnv: Record<string, string> = {};
    const srcEnv = options.env ?? process.env;
    for (const [k, v] of Object.entries(srcEnv)) {
      if (!/TOKEN|SECRET|PASSWORD|KEY|AUTH/i.test(k) && typeof v === "string") {
        cleanEnv[k] = v;
      }
    }
    cleanEnv["CI"] = "1";
    cleanEnv["NO_COLOR"] = "1";

    const stdout = child_process.execFileSync(resolved.path, ["--version"], {
      shell: false,
      timeout: timeoutMs,
      maxBuffer: maxBuffer,
      stdio: ["ignore", "pipe", "pipe"],
      env: cleanEnv,
      encoding: "utf-8"
    });

    const version = parseCliVersion(stdout);

    let authStatus: boolean | "unknown" = "unknown";
    let identity: string | null = null;
    if (options.authChecker) {
      const auth = options.authChecker(provider, resolved.path, false);
      authStatus = auth.authenticated;
      identity = auth.accountIdentity;
    }

    return {
      checked: true,
      installed: true,
      binaryVersion: version,
      authenticated: authStatus,
      accountIdentity: identity,
      checkError: null
    };
  } catch (err: unknown) {
    let checkError = "CLI execution failed.";
    if (err && typeof err === "object") {
      const anyErr = err as { code?: string; killed?: boolean; signal?: string; message?: string };
      if (anyErr.code === "ETIMEDOUT" || (anyErr.killed && anyErr.signal === "SIGTERM")) {
        checkError = `CLI version check timed out after ${timeoutMs}ms.`;
      } else if (anyErr.code === "ENOBUFS" || (anyErr.message && anyErr.message.includes("maxBuffer"))) {
        checkError = "CLI output exceeded buffer limit.";
      } else if (anyErr.message) {
        checkError = sanitizeCliOutput(anyErr.message);
      }
    }

    return {
      checked: true,
      installed: true,
      binaryVersion: null,
      authenticated: "unknown",
      accountIdentity: null,
      checkError
    };
  }
}

