import path from "node:path";
import type {
  FrameworkName,
  ProjectAnalysis,
  ProjectAnalysisWarning,
  ProjectCategory,
  WorkspaceSubprojectInfo
} from "@launchflow/core";
import {
  discoverComponents,
  type DiscoverComponentsOptions,
  normalizeRelativePath
} from "./component-scanner.js";
import { detectDeploymentConfigs } from "./deployment-config-detector.js";
import {
  DEFAULT_MAX_SCAN_DEPTH,
  DEFAULT_MAX_VISITED_ENTRIES,
  safeDirectoryExists,
  scanWorkspaceFiles
} from "./file-scanner.js";
import {
  classifyProjectCategory,
  detectFrameworks,
  detectLanguages
} from "./framework-language-detector.js";
import { detectGitRepository } from "./git-detector.js";
import {
  detectPackageManager,
  discoverWorkspaceDirectories,
  inspectPackageJson
} from "./package-manager-detector.js";
import {
  inspectGoManifest,
  inspectJavaManifest,
  inspectPythonManifest,
  parsePipfile,
  parsePyprojectToml,
  parseRequirementsTxt,
  type GoManifestInfo,
  type JavaManifestInfo,
  type PythonManifestInfo
} from "./polyglot-manifest-detector.js";
import {
  discoverDatabases,
  inspectDrizzleConfig,
  inspectPrismaSchema,
  type DiscoverDatabasesResult
} from "./database-detector.js";
import {
  discoverInfrastructure,
  extractEnvironmentTemplateKeys,
  inspectKubernetesYamlContent,
  parseDockerComposeContent,
  parseHelmChartYaml,
  type ComposeFileSummary,
  type ComposeServiceSummary,
  type DetailedInfrastructureReport,
  type HelmChartSummary,
  type KubernetesResourceSummary
} from "./infra-detector.js";
import { discoverMonorepoIntelligence } from "./monorepo-detector.js";
import {
  discoverProviderIntegrations,
  inspectExpoEasReadiness,
  inspectGitHubActionsReadiness,
  inspectNetlifyReadiness,
  inspectRailwayReadiness,
  inspectRenderReadiness,
  inspectVercelReadiness,
  PROVIDER_CLI_MAP,
  SUPPORTED_PROVIDERS,
  type ProviderDetectorOptions,
  type SupportedProviderName
} from "./provider-detector.js";
import {
  checkProviderCli,
  NATIVE_WIN_EXTENSIONS,
  parseCliVersion,
  resolveCliBinary,
  sanitizeCliOutput,
  SHIM_EXTENSIONS,
  type ResolvedCli,
  type SafeCliVerifierOptions
} from "./safe-cli-verifier.js";
import {
  synthesizeProjectIntelligence,
  type SynthesizeProjectIntelligenceOptions
} from "./intelligence-synthesizer.js";
import {
  evaluateAndroidReadiness,
  evaluateWebReadiness,
  inferOutputDirectory
} from "./readiness-evaluator.js";

export const PACKAGE_NAME = "@launchflow/detector" as const;
export const IMPLEMENTED = true as const;

export {
  discoverComponents,
  type DiscoverComponentsOptions,
  normalizeRelativePath,
  discoverDatabases,
  inspectPrismaSchema,
  inspectDrizzleConfig,
  type DiscoverDatabasesResult,
  discoverInfrastructure,
  discoverMonorepoIntelligence,
  parseDockerComposeContent,
  inspectKubernetesYamlContent,
  parseHelmChartYaml,
  extractEnvironmentTemplateKeys,
  type DetailedInfrastructureReport,
  type ComposeServiceSummary,
  type ComposeFileSummary,
  type KubernetesResourceSummary,
  type HelmChartSummary,
  discoverProviderIntegrations,
  inspectVercelReadiness,
  inspectNetlifyReadiness,
  inspectRailwayReadiness,
  inspectRenderReadiness,
  inspectGitHubActionsReadiness,
  inspectExpoEasReadiness,
  type ProviderDetectorOptions,
  type SupportedProviderName,
  SUPPORTED_PROVIDERS,
  PROVIDER_CLI_MAP,
  checkProviderCli,
  resolveCliBinary,
  parseCliVersion,
  sanitizeCliOutput,
  type ResolvedCli,
  type SafeCliVerifierOptions,
  SHIM_EXTENSIONS,
  NATIVE_WIN_EXTENSIONS,
  synthesizeProjectIntelligence,
  type SynthesizeProjectIntelligenceOptions,
  inspectPythonManifest,
  inspectJavaManifest,
  inspectGoManifest,
  parseRequirementsTxt,
  parsePyprojectToml,
  parsePipfile,
  type PythonManifestInfo,
  type JavaManifestInfo,
  type GoManifestInfo
};

export interface AnalyzeProjectOptions {
  readonly maxScanDepth?: number;
  readonly maxVisitedEntries?: number;
  readonly includeIntelligence?: boolean;
}

/**
 * Performs a comprehensive, strictly read-only inspection of a project directory.
 * Never modifies files, installs packages, reads `.env` values, or exposes credentials.
 */
export function analyzeProject(
  targetDir: string,
  options: AnalyzeProjectOptions = {}
): ProjectAnalysis {
  const rootDir = path.resolve(targetDir);
  const warnings: ProjectAnalysisWarning[] = [];

  if (!safeDirectoryExists(rootDir)) {
    return {
      rootDir,
      projectName: path.basename(rootDir) || "unknown",
      analyzedAt: new Date().toISOString(),
      category: "unknown",
      packageManager: {
        name: "unknown",
        lockfile: null,
        isMonorepo: false,
        workspaceGlobs: []
      },
      subprojects: [],
      frameworks: ["unknown"],
      primaryFramework: "unknown",
      languages: [],
      primaryLanguage: "unknown",
      packageJson: {
        exists: false,
        valid: false,
        scripts: {},
        dependencies: [],
        devDependencies: []
      },
      envFilesDetected: [],
      git: {
        gitAvailable: false,
        isGitRepo: false,
        currentBranch: null,
        isClean: null,
        uncommittedChangesCount: 0,
        remoteOriginUrl: null,
        githubRepo: null
      },
      deployments: {
        vercel: { detected: false, files: [] },
        netlify: { detected: false, files: [] },
        render: { detected: false, files: [] },
        railway: { detected: false, files: [] },
        githubActions: { detected: false, workflowFiles: [] },
        expoEas: { detected: false, files: [], hasEasJson: false, profiles: [] },
        androidGradle: { detected: false, files: [], hasGradleWrapper: false }
      },
      webReadiness: {
        applicable: false,
        ready: false,
        targetPath: ".",
        buildScript: null,
        buildCommand: null,
        lintScript: null,
        typecheckScript: null,
        testScript: null,
        inferredOutputDir: null,
        missingPrerequisites: []
      },
      androidReadiness: {
        applicable: false,
        ready: false,
        targetPath: ".",
        providerType: "none",
        appName: null,
        applicationId: null,
        versionName: null,
        versionCode: null,
        signingConfigured: false,
        missingPrerequisites: []
      },
      warnings: [
        {
          code: "DIRECTORY_NOT_FOUND",
          message: `Target directory does not exist or is not accessible: ${rootDir}`,
          suggestion: "Verify the path passed to `--cwd`."
        }
      ]
    };
  }

  // 1. Bounded read-only directory scan
  const scanResult = scanWorkspaceFiles(
    rootDir,
    options.maxScanDepth ?? DEFAULT_MAX_SCAN_DEPTH,
    options.maxVisitedEntries ?? DEFAULT_MAX_VISITED_ENTRIES
  );

  // 2. Inspect root package.json & package manager
  const rootManifest = inspectPackageJson(rootDir);
  if (rootManifest.summary.exists && !rootManifest.readable) {
    warnings.push({
      code: "FILE_READ_PERMISSION_DENIED",
      message: `Could not read root package.json (${rootManifest.summary.parseError ?? "permission denied"}).`,
      suggestion: "Verify filesystem read permissions for the target project directory."
    });
  } else if (rootManifest.summary.exists && !rootManifest.summary.valid) {
    warnings.push({
      code: "MALFORMED_PACKAGE_JSON",
      message: `Root package.json contains invalid JSON (${rootManifest.summary.parseError ?? "parse error"}).`,
      suggestion: "Fix syntax errors in package.json so scripts and dependencies can be analyzed."
    });
  }

  const pmInfo = detectPackageManager(rootDir, rootManifest);

  // 3. Detect existing deployment & CI configurations
  const deploymentOutcome = detectDeploymentConfigs(rootDir);
  warnings.push(...deploymentOutcome.warnings);

  // 4. Inspect monorepo subprojects if applicable
  const subprojects: WorkspaceSubprojectInfo[] = [];
  if (pmInfo.isMonorepo) {
    const workspaceDirs = discoverWorkspaceDirectories(rootDir, pmInfo.workspaceGlobs);
    for (const subDir of workspaceDirs) {
      const relPath = path.relative(rootDir, subDir).split(path.sep).join("/");
      const subManifest = inspectPackageJson(subDir);
      const subScan = scanWorkspaceFiles(subDir, 2, 150);
      const subDeploy = detectDeploymentConfigs(subDir);
      const subFw = detectFrameworks(subDir, subManifest.summary, subDeploy.hasExpoAppConfig);
      const subLang = detectLanguages(subDir, subManifest.summary, subScan.extensionsFound);
      const subCat = classifyProjectCategory(subFw.frameworks);
      const buildScript =
        typeof subManifest.summary.scripts["build"] === "string" ? "build" : null;

      subprojects.push({
        name: subManifest.summary.name ?? path.basename(subDir),
        relativePath: relPath,
        category: subCat,
        primaryFramework: subFw.primaryFramework,
        frameworks: subFw.frameworks,
        languages: subLang.languages,
        scripts: subManifest.summary.scripts,
        buildScript,
        inferredOutputDir: inferOutputDirectory(subFw.primaryFramework, subManifest.summary.scripts)
      });
    }
  }

  // 5. Detect root frameworks & languages (combining monorepo subprojects where appropriate)
  const rootFw = detectFrameworks(
    rootDir,
    rootManifest.summary,
    deploymentOutcome.hasExpoAppConfig
  );
  const rootLang = detectLanguages(rootDir, rootManifest.summary, scanResult.extensionsFound);

  const combinedFrameworks: FrameworkName[] = [...rootFw.frameworks];
  for (const sub of subprojects) {
    for (const fw of sub.frameworks) {
      if (fw !== "unknown" && !combinedFrameworks.includes(fw)) {
        combinedFrameworks.push(fw);
      }
    }
  }
  const effectiveFrameworks: readonly FrameworkName[] =
    combinedFrameworks.length > 1 && combinedFrameworks.includes("unknown")
      ? combinedFrameworks.filter((f) => f !== "unknown")
      : combinedFrameworks;

  const primaryFramework: FrameworkName =
    rootFw.primaryFramework !== "unknown" && rootFw.primaryFramework !== "nodejs"
      ? rootFw.primaryFramework
      : (subprojects.find((s) => s.primaryFramework !== "unknown" && s.primaryFramework !== "nodejs")
          ?.primaryFramework ?? rootFw.primaryFramework);

  // 6. Classify overall project category
  const baseCategory = classifyProjectCategory(effectiveFrameworks);
  const category: ProjectCategory = pmInfo.isMonorepo
    ? baseCategory === "fullstack-mobile" || baseCategory === "web" || baseCategory === "android"
      ? baseCategory
      : "monorepo"
    : baseCategory;

  // 7. Git repository inspection (read-only, credential-safe)
  const gitInfo = detectGitRepository(rootDir);
  if (!gitInfo.gitAvailable) {
    warnings.push({
      code: "GIT_UNAVAILABLE",
      message: "Git CLI is not available on the system PATH.",
      suggestion: "Install Git to enable repository status checks, GitHub Actions, and release tagging."
    });
  } else if (!gitInfo.isGitRepo) {
    warnings.push({
      code: "NOT_A_GIT_REPO",
      message: "This directory is not initialized as a Git repository.",
      suggestion: "Run `git init` and add a GitHub remote before configuring automated CI/CD or releases."
    });
  } else if (!gitInfo.remoteOriginUrl) {
    warnings.push({
      code: "NO_GIT_REMOTE",
      message: "Git repository has no `origin` remote configured.",
      suggestion: "Run `git remote add origin <url>` to link your GitHub repository."
    });
  }

  // 8. Readiness evaluations for Web (Pipeline A) and Android (Pipeline B)
  const webReadiness = evaluateWebReadiness(
    primaryFramework,
    rootManifest.summary,
    pmInfo.name,
    subprojects
  );

  const androidReadiness = evaluateAndroidReadiness(
    rootDir,
    effectiveFrameworks,
    rootManifest.summary,
    deploymentOutcome.configs,
    deploymentOutcome.expoMetadata,
    subprojects
  );

  if (primaryFramework === "unknown" && !rootManifest.summary.exists) {
    warnings.push({
      code: "UNKNOWN_PROJECT_TYPE",
      message: "Could not detect a known web, backend, or Android project structure in this directory.",
      suggestion: "Ensure you are running LaunchFlow from your project root directory."
    });
  }

  if (scanResult.envFilesDetected.length > 0) {
    warnings.push({
      code: "ENV_FILES_PRESENT",
      message: `Detected ${scanResult.envFilesDetected.length} environment file(s) (${scanResult.envFilesDetected.join(", ")}). Their contents were not read for security.`,
      suggestion: "Ensure required environment variables are configured as secrets in your deployment provider and GitHub Actions."
    });
  }

  const projectName =
    rootManifest.summary.name ??
    deploymentOutcome.expoMetadata.appName ??
    (path.basename(rootDir) || "unnamed-project");

  const intelligence =
    options.includeIntelligence !== false
      ? synthesizeProjectIntelligence(rootDir, {
          subprojects,
          componentOptions: {
            ...(options.maxScanDepth !== undefined ? { maxScanDepth: options.maxScanDepth } : {}),
            ...(options.maxVisitedEntries !== undefined ? { maxVisitedEntries: options.maxVisitedEntries } : {})
          }
        })
      : undefined;

  return {
    rootDir,
    projectName,
    analyzedAt: new Date().toISOString(),
    category,
    packageManager: pmInfo,
    subprojects,
    frameworks: effectiveFrameworks,
    primaryFramework,
    languages: rootLang.languages,
    primaryLanguage: rootLang.primaryLanguage,
    packageJson: rootManifest.summary,
    envFilesDetected: scanResult.envFilesDetected,
    git: gitInfo,
    deployments: deploymentOutcome.configs,
    webReadiness,
    androidReadiness,
    warnings,
    ...(intelligence ? { intelligence } : {})
  };
}

export {
  isForbiddenSecretFile,
  safeFileExists,
  safeDirectoryExists,
  safeReadJsonFile,
  safeReadTextFile,
  scanWorkspaceFiles
} from "./file-scanner.js";
export {
  detectPackageManager,
  discoverWorkspaceDirectories,
  inspectPackageJson
} from "./package-manager-detector.js";
export {
  FRAMEWORK_PRIORITY_ORDER,
  classifyProjectCategory,
  detectFrameworks,
  detectLanguages
} from "./framework-language-detector.js";
export { detectGitRepository, parseGitHubOwnerRepo, sanitizeGitRemoteUrl } from "./git-detector.js";
export { detectDeploymentConfigs } from "./deployment-config-detector.js";
export {
  evaluateAndroidReadiness,
  evaluateWebReadiness,
  inferOutputDirectory,
  parseAndroidGradleMetadata
} from "./readiness-evaluator.js";
