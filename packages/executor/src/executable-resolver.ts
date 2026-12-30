import fs from "node:fs";
import path from "node:path";
import { LaunchFlowError } from "@launchflow/core";

export const APPROVED_EXECUTABLE_NAMES = new Set([
  "node",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "git"
]);

export interface ExecutableResolutionOptions {
  readonly canonicalProjectRoot: string;
  readonly pathEnv?: string;
  readonly pathextEnv?: string;
  readonly platform?: NodeJS.Platform;
}

/**
 * Safely resolves an executable command to an absolute binary or script path.
 * Enforces an approved binary whitelist or internal project path, and resolves Windows extensions.
 */
export function resolveExecutablePath(
  executable: string,
  options: ExecutableResolutionOptions
): string {
  const platform = options.platform ?? process.platform;
  const isWindows = platform === "win32";
  const pathSeparator = isWindows ? ";" : ":";
  const rawPathEnv = options.pathEnv ?? process.env["PATH"] ?? "";
  const rawPathext = options.pathextEnv ?? process.env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD";
  const pathextList = isWindows
    ? rawPathext.split(";").filter((ext) => ext.length > 0)
    : [""];

  // 1. If executable specifies a relative/local path (contains path separators)
  if (executable.includes("/") || executable.includes("\\")) {
    const candidatePath = path.resolve(options.canonicalProjectRoot, executable);
    const rel = path.relative(options.canonicalProjectRoot, candidatePath);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new LaunchFlowError(
        `Executable path "${executable}" escapes the project root. Local executables must reside inside the project root.`,
        "EXECUTABLE_NOT_FOUND",
        "Specify an approved bare executable name (e.g., pnpm, npm) or a path inside the project root."
      );
    }
    for (const ext of pathextList) {
      const full = ext && !candidatePath.toLowerCase().endsWith(ext.toLowerCase())
        ? `${candidatePath}${ext}`
        : candidatePath;
      if (fs.existsSync(full)) {
        try {
          const stat = fs.statSync(full);
          if (stat.isFile()) {
            return fs.realpathSync.native(full);
          }
        } catch {
          // Continue search
        }
      }
    }
    throw new LaunchFlowError(
      `Project-local executable "${executable}" was not found at "${candidatePath}".`,
      "EXECUTABLE_NOT_FOUND",
      "Ensure the local binary or script exists inside the project."
    );
  }

  // 2. Bare executable name: verify against whitelist
  const normalizedName = executable.toLowerCase();
  const baseName = isWindows && normalizedName.includes(".")
    ? normalizedName.split(".")[0]!
    : normalizedName;

  if (!APPROVED_EXECUTABLE_NAMES.has(baseName)) {
    throw new LaunchFlowError(
      `Executable "${executable}" is not in the approved LaunchFlow execution whitelist (${Array.from(
        APPROVED_EXECUTABLE_NAMES
      ).sort().join(", ")}).`,
      "UNAPPROVED_EXECUTABLE_BLOCKED",
      "Only approved package managers, node, and git can be executed."
    );
  }

  // 3. Search system PATH directories
  const pathDirs = rawPathEnv.split(pathSeparator).filter((dir) => dir.trim().length > 0);

  for (const dir of pathDirs) {
    for (const ext of pathextList) {
      const candidate = path.join(dir, isWindows && !executable.toLowerCase().endsWith(ext.toLowerCase()) ? `${executable}${ext}` : executable);
      try {
        if (fs.existsSync(candidate)) {
          const stat = fs.statSync(candidate);
          if (stat.isFile()) {
            return fs.realpathSync.native(candidate);
          }
        }
      } catch {
        // Continue searching PATH
      }
    }
  }

  throw new LaunchFlowError(
    `Executable "${executable}" was not found on PATH.`,
    "EXECUTABLE_NOT_FOUND",
    `Ensure "${executable}" is installed and available in system PATH.`
  );
}

