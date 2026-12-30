import path from "node:path";
import type { MonorepoWorkspaceIntelligence } from "@launchflow/core";
import {
  discoverWorkspaceDirectories,
  inspectPackageJson,
  parsePnpmWorkspaceGlobs
} from "./package-manager-detector.js";
import {
  safeFileExists,
  safeReadJsonFile
} from "./file-scanner.js";
import { normalizeRelativePath } from "./component-scanner.js";

interface TurboJsonShape {
  tasks?: Record<string, unknown>;
  pipeline?: Record<string, unknown>;
}

interface NxJsonShape {
  targetDefaults?: Record<string, unknown>;
  tasksRunnerOptions?: Record<string, unknown>;
}

/**
 * Discovers and inspects monorepo architecture, tooling (Turborepo, Nx, pnpm), pipeline tasks,
 * and internal inter-package dependencies.
 */
export function discoverMonorepoIntelligence(rootDir: string): MonorepoWorkspaceIntelligence {
  const resolvedRoot = path.resolve(rootDir);

  let isMonorepo = false;
  let tool: "turborepo" | "nx" | "pnpm-workspace" | "lerna" | "npm-yarn-workspaces" | "none" = "none";
  let rootConfigFile: string | null = null;
  const pipelineTasks: string[] = [];

  const rootPkg = inspectPackageJson(resolvedRoot);
  const pnpmGlobs = parsePnpmWorkspaceGlobs(resolvedRoot);

  // 1. Tool Identification
  const hasTurbo = safeFileExists(path.join(resolvedRoot, "turbo.json"));
  const hasNx = safeFileExists(path.join(resolvedRoot, "nx.json"));
  const hasPnpmWorkspace = pnpmGlobs.length > 0;
  const hasLerna = safeFileExists(path.join(resolvedRoot, "lerna.json"));
  const hasNpmWorkspaces = rootPkg.workspacesPatterns.length > 0;

  if (hasTurbo) {
    isMonorepo = true;
    tool = "turborepo";
    rootConfigFile = "turbo.json";

    const turboRes = safeReadJsonFile<TurboJsonShape>(path.join(resolvedRoot, "turbo.json"));
    if (turboRes.valid && turboRes.data) {
      const tasksMap = turboRes.data.tasks ?? turboRes.data.pipeline;
      if (tasksMap && typeof tasksMap === "object") {
        for (const task of Object.keys(tasksMap)) {
          // Clean up task names (e.g. remove "#build" prefix or "^" syntax)
          const cleanTask = task.replace(/^#/, "").split(":")[0];
          if (cleanTask && !pipelineTasks.includes(cleanTask)) {
            pipelineTasks.push(cleanTask);
          }
        }
      }
    }
  } else if (hasNx) {
    isMonorepo = true;
    tool = "nx";
    rootConfigFile = "nx.json";

    const nxRes = safeReadJsonFile<NxJsonShape>(path.join(resolvedRoot, "nx.json"));
    if (nxRes.valid && nxRes.data && nxRes.data.targetDefaults) {
      for (const target of Object.keys(nxRes.data.targetDefaults)) {
        if (!pipelineTasks.includes(target)) {
          pipelineTasks.push(target);
        }
      }
    }
  } else if (hasPnpmWorkspace) {
    isMonorepo = true;
    tool = "pnpm-workspace";
    rootConfigFile = "pnpm-workspace.yaml";
  } else if (hasLerna) {
    isMonorepo = true;
    tool = "lerna";
    rootConfigFile = "lerna.json";
  } else if (hasNpmWorkspaces) {
    isMonorepo = true;
    tool = "npm-yarn-workspaces";
    rootConfigFile = "package.json";
  }

  // 2. Discover packages and map internal workspace dependencies
  const declaredGlobs = Array.from(new Set([...pnpmGlobs, ...rootPkg.workspacesPatterns]));
  if (declaredGlobs.length === 0 && isMonorepo) {
    declaredGlobs.push("apps/*", "packages/*", "services/*", "workers/*");
  }

  const workspaceDirs = discoverWorkspaceDirectories(resolvedRoot, declaredGlobs);
  const discoveredPackages: Array<{
    name: string;
    relativePath: string;
    deps: Set<string>;
  }> = [];

  for (const dir of workspaceDirs) {
    const pkgManifest = inspectPackageJson(dir);
    if (pkgManifest.summary.exists) {
      const name = pkgManifest.summary.name ?? path.basename(dir);
      const relativePath = normalizeRelativePath(path.relative(resolvedRoot, dir));
      const deps = new Set([
        ...pkgManifest.summary.dependencies,
        ...pkgManifest.summary.devDependencies
      ]);
      discoveredPackages.push({ name, relativePath, deps });
    }
  }

  const allPackageNames = new Set(discoveredPackages.map((p) => p.name));
  const packageGraph: Array<{
    name: string;
    relativePath: string;
    internalDependencies: readonly string[];
  }> = [];

  for (const pkg of discoveredPackages) {
    const internalDeps: string[] = [];
    for (const dep of pkg.deps) {
      if (allPackageNames.has(dep) && dep !== pkg.name) {
        internalDeps.push(dep);
      }
    }
    packageGraph.push({
      name: pkg.name,
      relativePath: pkg.relativePath,
      internalDependencies: internalDeps.sort()
    });
  }

  return {
    isMonorepo: isMonorepo || packageGraph.length > 1,
    tool,
    rootConfigFile,
    pipelineTasks: pipelineTasks.sort(),
    packageGraph
  };
}

