import fs from "node:fs";
import path from "node:path";
import type { PackageJsonSummary, PackageManagerName } from "@launchflow/core";
import { safeFileExists, safeReadJsonFile, safeReadTextFile } from "./file-scanner.js";

export interface RawPackageJson {
  name?: unknown;
  version?: unknown;
  private?: unknown;
  packageManager?: unknown;
  workspaces?: unknown;
  scripts?: unknown;
  dependencies?: unknown;
  devDependencies?: unknown;
}

export interface ParsedPackageManifest {
  readonly summary: PackageJsonSummary;
  readonly readable: boolean;
  readonly errorCode?: string;
  readonly packageManagerField: string | null;
  readonly workspacesPatterns: readonly string[];
}

export function inspectPackageJson(dirPath: string): ParsedPackageManifest {
  const pkgPath = path.join(dirPath, "package.json");
  const jsonResult = safeReadJsonFile<RawPackageJson>(pkgPath);

  if (!jsonResult.exists) {
    return {
      summary: {
        exists: false,
        valid: false,
        scripts: {},
        dependencies: [],
        devDependencies: []
      },
      readable: false,
      packageManagerField: null,
      workspacesPatterns: []
    };
  }

  if (!jsonResult.valid || !jsonResult.data || typeof jsonResult.data !== "object") {
    return {
      summary: {
        exists: true,
        valid: false,
        scripts: {},
        dependencies: [],
        devDependencies: [],
        ...(jsonResult.error ? { parseError: jsonResult.error } : {})
      },
      readable: jsonResult.readable,
      ...(jsonResult.errorCode ? { errorCode: jsonResult.errorCode } : {}),
      packageManagerField: null,
      workspacesPatterns: []
    };
  }

  const raw = jsonResult.data;
  const scripts: Record<string, string> = {};
  if (raw.scripts && typeof raw.scripts === "object" && !Array.isArray(raw.scripts)) {
    for (const [k, v] of Object.entries(raw.scripts)) {
      if (typeof v === "string") {
        scripts[k] = v;
      }
    }
  }

  const dependencies =
    raw.dependencies && typeof raw.dependencies === "object" && !Array.isArray(raw.dependencies)
      ? Object.keys(raw.dependencies).sort()
      : [];

  const devDependencies =
    raw.devDependencies &&
    typeof raw.devDependencies === "object" &&
    !Array.isArray(raw.devDependencies)
      ? Object.keys(raw.devDependencies).sort()
      : [];

  const workspacesPatterns: string[] = [];
  if (Array.isArray(raw.workspaces)) {
    for (const item of raw.workspaces) {
      if (typeof item === "string") {
        workspacesPatterns.push(item);
      }
    }
  } else if (
    raw.workspaces &&
    typeof raw.workspaces === "object" &&
    "packages" in raw.workspaces &&
    Array.isArray((raw.workspaces as { packages?: unknown }).packages)
  ) {
    for (const item of (raw.workspaces as { packages: unknown[] }).packages) {
      if (typeof item === "string") {
        workspacesPatterns.push(item);
      }
    }
  }

  return {
    summary: {
      exists: true,
      valid: true,
      ...(typeof raw.name === "string" ? { name: raw.name } : {}),
      ...(typeof raw.version === "string" ? { version: raw.version } : {}),
      ...(typeof raw.private === "boolean" ? { private: raw.private } : {}),
      scripts,
      dependencies,
      devDependencies
    },
    readable: true,
    packageManagerField: typeof raw.packageManager === "string" ? raw.packageManager : null,
    workspacesPatterns
  };
}

/**
 * Extracts workspace glob patterns from `pnpm-workspace.yaml` if present.
 */
export function parsePnpmWorkspaceGlobs(rootDir: string): readonly string[] {
  const workspaceYamlPath = path.join(rootDir, "pnpm-workspace.yaml");
  if (!safeFileExists(workspaceYamlPath)) {
    return [];
  }

  const readRes = safeReadTextFile(workspaceYamlPath);
  if (!readRes.ok || !readRes.content) {
    return [];
  }

  const globs: string[] = [];
  const lines = readRes.content.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    const match = /^-\s*["']?([^"'\s#]+)["']?/.exec(trimmed);
    if (match && match[1]) {
      globs.push(match[1]);
    }
  }
  return globs;
}

export interface DetectedPackageManagerInfo {
  readonly name: PackageManagerName;
  readonly lockfile: string | null;
  readonly isMonorepo: boolean;
  readonly workspaceGlobs: readonly string[];
}

/**
 * Detects package manager (`pnpm`, `npm`, `yarn`, `bun`, or `unknown`) and monorepo workspace config.
 */
export function detectPackageManager(
  rootDir: string,
  manifest: ParsedPackageManifest
): DetectedPackageManagerInfo {
  const pnpmGlobs = parsePnpmWorkspaceGlobs(rootDir);
  const workspaceGlobs = Array.from(new Set([...pnpmGlobs, ...manifest.workspacesPatterns]));

  const lockfiles: ReadonlyArray<{ file: string; pm: PackageManagerName }> = [
    { file: "pnpm-lock.yaml", pm: "pnpm" },
    { file: "yarn.lock", pm: "yarn" },
    { file: "bun.lockb", pm: "bun" },
    { file: "bun.lock", pm: "bun" },
    { file: "package-lock.json", pm: "npm" },
    { file: "npm-shrinkwrap.json", pm: "npm" }
  ];

  let detectedLockfile: string | null = null;
  let lockfilePm: PackageManagerName | null = null;

  for (const candidate of lockfiles) {
    if (safeFileExists(path.join(rootDir, candidate.file))) {
      detectedLockfile = candidate.file;
      lockfilePm = candidate.pm;
      break;
    }
  }

  let pmFromField: PackageManagerName | null = null;
  if (manifest.packageManagerField) {
    const prefix = manifest.packageManagerField.split("@")[0]?.trim().toLowerCase();
    if (prefix === "pnpm" || prefix === "npm" || prefix === "yarn" || prefix === "bun") {
      pmFromField = prefix;
    }
  }

  let resolvedPm: PackageManagerName = "unknown";
  if (pmFromField) {
    resolvedPm = pmFromField;
  } else if (lockfilePm) {
    resolvedPm = lockfilePm;
  } else if (pnpmGlobs.length > 0) {
    resolvedPm = "pnpm";
  } else if (manifest.summary.exists) {
    resolvedPm = "npm";
  }

  return {
    name: resolvedPm,
    lockfile: detectedLockfile,
    isMonorepo: workspaceGlobs.length > 0,
    workspaceGlobs
  };
}

function hasAnyProjectManifest(dirPath: string): boolean {
  return (
    safeFileExists(path.join(dirPath, "package.json")) ||
    safeFileExists(path.join(dirPath, "build.gradle")) ||
    safeFileExists(path.join(dirPath, "build.gradle.kts")) ||
    safeFileExists(path.join(dirPath, "pom.xml")) ||
    safeFileExists(path.join(dirPath, "pyproject.toml")) ||
    safeFileExists(path.join(dirPath, "requirements.txt")) ||
    safeFileExists(path.join(dirPath, "Pipfile")) ||
    safeFileExists(path.join(dirPath, "go.mod")) ||
    safeFileExists(path.join(dirPath, "pubspec.yaml"))
  );
}

/**
 * Resolves workspace glob patterns (such as `apps/*`, `packages/*`) into concrete subproject directories.
 */
export function discoverWorkspaceDirectories(
  rootDir: string,
  workspaceGlobs: readonly string[]
): readonly string[] {
  const discovered = new Set<string>();

  for (const pattern of workspaceGlobs) {
    const normalized = pattern.replace(/\\/g, "/").replace(/\/+$/, "");
    if (normalized.startsWith("!")) {
      continue;
    }

    if (normalized.endsWith("/*") || normalized.endsWith("/**")) {
      const parentRel = normalized.replace(/\/\*\*?$/, "");
      const parentAbs = path.join(rootDir, parentRel);
      try {
        const entries = fs.readdirSync(parentAbs, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          if (entry.isDirectory() && !entry.name.startsWith(".")) {
            const candidateDir = path.join(parentAbs, entry.name);
            if (hasAnyProjectManifest(candidateDir)) {
              discovered.add(candidateDir);
            }
          }
        }
      } catch {
        // Parent folder does not exist yet
      }
    } else {
      const directAbs = path.join(rootDir, normalized);
      if (hasAnyProjectManifest(directAbs)) {
        discovered.add(directAbs);
      }
    }
  }

  return Array.from(discovered);
}
