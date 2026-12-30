import path from "node:path";
import { validateSetupPlan } from "@launchflow/config";
import {
  ALTERNATE_CONFIG_FILENAMES,
  DEFAULT_CONFIG_FILENAME,
  type AndroidProvider,
  type AndroidSetupPipelinePlan,
  type PlannedFileAction,
  type ProjectAnalysis,
  type SetupPlan,
  type SetupPrerequisiteItem,
  type SetupTarget,
  type WebProvider,
  type WebSetupPipelinePlan
} from "@launchflow/core";
import { safeFileExists } from "@launchflow/detector";
import {
  getAndroidProviderSecretsChecklist,
  getWebProviderSecretsChecklist
} from "./provider-catalog.js";

export interface WebPipelineSelectionInput {
  readonly provider: WebProvider;
  readonly providerDisplayName: string;
  readonly deploymentBranch: string;
  readonly buildCommand: string | null;
  readonly outputDirectory: string | null;
  readonly generateGitHubAction: boolean;
}

export interface AndroidPipelineSelectionInput {
  readonly provider: AndroidProvider;
  readonly providerDisplayName: string;
  readonly buildProfile: string;
  readonly publishToGitHubReleases: boolean;
  readonly syncReleaseMetadata: boolean;
  readonly generateGitHubAction: boolean;
}

function buildProjectSummary(analysis: ProjectAnalysis): SetupPlan["projectSummary"] {
  return {
    name: analysis.projectName,
    rootDir: analysis.rootDir,
    category: analysis.category,
    primaryFramework: analysis.primaryFramework,
    frameworks: analysis.frameworks,
    packageManager: analysis.packageManager.name,
    isMonorepo: analysis.packageManager.isMonorepo,
    isGitRepo: analysis.git.isGitRepo,
    currentBranch: analysis.git.currentBranch,
    githubRepo: analysis.git.githubRepo
      ? `${analysis.git.githubRepo.owner}/${analysis.git.githubRepo.repo}`
      : null
  };
}

function detectExistingLaunchFlowConfigFile(rootDir: string): string | null {
  for (const filename of [DEFAULT_CONFIG_FILENAME, ...ALTERNATE_CONFIG_FILENAMES]) {
    if (safeFileExists(path.join(rootDir, filename))) {
      return filename;
    }
  }
  return null;
}

/**
 * Builds an independent Pipeline A (Web) setup plan.
 * Existing provider configuration files are always marked `keep-existing`.
 */
export function buildWebPipelinePlan(
  analysis: ProjectAnalysis,
  input: WebPipelineSelectionInput
): WebSetupPipelinePlan {
  const plannedFiles: PlannedFileAction[] = [];
  const prerequisites: SetupPrerequisiteItem[] = [];
  const requiredCommands: string[] = [];

  // Provider configuration file check (`keep-existing` vs `create`)
  if (input.provider === "vercel") {
    const exists = analysis.deployments.vercel.detected;
    plannedFiles.push({
      path: exists ? (analysis.deployments.vercel.files[0] ?? "vercel.json") : "vercel.json",
      action: exists ? "keep-existing" : "create",
      pipeline: "web",
      purpose: exists
        ? "Preserve existing Vercel configuration file without overwriting."
        : "Configure Vercel build output and SPA/SSR routing."
    });
  } else if (input.provider === "netlify") {
    const exists = analysis.deployments.netlify.detected;
    plannedFiles.push({
      path: exists ? (analysis.deployments.netlify.files[0] ?? "netlify.toml") : "netlify.toml",
      action: exists ? "keep-existing" : "create",
      pipeline: "web",
      purpose: exists
        ? "Preserve existing Netlify configuration file without overwriting."
        : "Configure Netlify build command and publish directory."
    });
  } else if (input.provider === "railway") {
    const exists = analysis.deployments.railway.detected;
    plannedFiles.push({
      path: exists ? (analysis.deployments.railway.files[0] ?? "railway.json") : "railway.json",
      action: exists ? "keep-existing" : "create",
      pipeline: "web",
      purpose: exists
        ? "Preserve existing Railway configuration file without overwriting."
        : "Configure Railway build and start settings."
    });
  } else if (input.provider === "render") {
    const exists = analysis.deployments.render.detected;
    plannedFiles.push({
      path: exists ? (analysis.deployments.render.files[0] ?? "render.yaml") : "render.yaml",
      action: exists ? "keep-existing" : "create",
      pipeline: "web",
      purpose: exists
        ? "Preserve existing Render blueprint file without overwriting."
        : "Configure Render web service / static site blueprint."
    });
  }

  const workflowFile = ".github/workflows/launchflow-web.yml";
  if (input.generateGitHubAction) {
    const workflowExists =
      analysis.deployments.githubActions.workflowFiles.includes(workflowFile) ||
      safeFileExists(path.join(analysis.rootDir, workflowFile));

    plannedFiles.push({
      path: workflowFile,
      action: workflowExists ? "keep-existing" : "create",
      pipeline: "web",
      purpose: workflowExists
        ? "Preserve existing Web GitHub Actions workflow."
        : `Automated Web validation, build, and ${input.providerDisplayName} deployment on push to ${input.deploymentBranch} (strictly isolated from Android releases).`
    });
  }

  if (analysis.webReadiness.lintScript) {
    requiredCommands.push(`${analysis.packageManager.name} run ${analysis.webReadiness.lintScript}`);
  }
  if (analysis.webReadiness.typecheckScript) {
    requiredCommands.push(
      `${analysis.packageManager.name} run ${analysis.webReadiness.typecheckScript}`
    );
  }
  if (analysis.webReadiness.testScript) {
    requiredCommands.push(`${analysis.packageManager.name} run ${analysis.webReadiness.testScript}`);
  }
  if (input.buildCommand) {
    requiredCommands.push(input.buildCommand);
  }

  prerequisites.push({
    id: "web-build-script",
    pipeline: "web",
    description: `Web build command (${input.buildCommand ?? "none"})`,
    status:
      input.buildCommand !== null || analysis.primaryFramework === "static-web"
        ? "satisfied"
        : "action-required",
    ...(input.buildCommand === null && analysis.primaryFramework !== "static-web"
      ? { remediation: 'Add a "build" script to package.json before running Web deployments.' }
      : {})
  });

  prerequisites.push({
    id: "web-git-repo",
    pipeline: "web",
    description: "Git repository and GitHub remote for automated CI/CD workflows",
    status:
      analysis.git.isGitRepo && analysis.git.remoteOriginUrl !== null
        ? "satisfied"
        : "action-required",
    ...(analysis.git.isGitRepo && analysis.git.remoteOriginUrl !== null
      ? {}
      : {
          remediation:
            "Initialize Git (`git init`) and configure a GitHub `origin` remote before enabling GitHub Actions."
        })
  });

  return {
    pipelineId: "web",
    triggerType: "branch-push-or-manual",
    provider: input.provider,
    providerDisplayName: input.providerDisplayName,
    targetDirectory: analysis.webReadiness.targetPath,
    deploymentBranch: input.deploymentBranch,
    buildCommand: input.buildCommand,
    outputDirectory: input.outputDirectory,
    lintScript: analysis.webReadiness.lintScript,
    typecheckScript: analysis.webReadiness.typecheckScript,
    testScript: analysis.webReadiness.testScript,
    generateGitHubAction: input.generateGitHubAction,
    workflowFile,
    plannedFiles,
    requiredCommands,
    prerequisites,
    secretsChecklist: getWebProviderSecretsChecklist(input.provider)
  };
}

/**
 * Builds an independent Pipeline B (Android Production Release) setup plan for Expo/EAS.
 * Existing `app.json` and `eas.json` files are always marked `keep-existing`.
 */
export function buildAndroidPipelinePlan(
  analysis: ProjectAnalysis,
  input: AndroidPipelineSelectionInput
): AndroidSetupPipelinePlan {
  const plannedFiles: PlannedFileAction[] = [];
  const prerequisites: SetupPrerequisiteItem[] = [];
  const requiredCommands: string[] = [];

  const hasAppJson = safeFileExists(path.join(analysis.rootDir, "app.json"));
  plannedFiles.push({
    path: "app.json",
    action: hasAppJson ? "keep-existing" : "create",
    pipeline: "android",
    purpose: hasAppJson
      ? "Preserve existing Expo app.json configuration."
      : "Configure Expo application metadata, version, and Android package name."
  });

  const hasEasJson = analysis.deployments.expoEas.hasEasJson;
  plannedFiles.push({
    path: "eas.json",
    action: hasEasJson ? "keep-existing" : "create",
    pipeline: "android",
    purpose: hasEasJson
      ? "Preserve existing EAS build profile configuration."
      : `Configure EAS "${input.buildProfile}" profile to produce a signed Android APK.`
  });

  const workflowFile = ".github/workflows/launchflow-android-release.yml";
  if (input.generateGitHubAction) {
    const workflowExists =
      analysis.deployments.githubActions.workflowFiles.includes(workflowFile) ||
      safeFileExists(path.join(analysis.rootDir, workflowFile));

    plannedFiles.push({
      path: workflowFile,
      action: workflowExists ? "keep-existing" : "create",
      pipeline: "android",
      purpose: workflowExists
        ? "Preserve existing Android release GitHub Actions workflow."
        : "Explicit Android production APK build, SHA-256 verification, and GitHub Release publication workflow (never triggered by normal website pushes)."
    });
  }

  if (input.syncReleaseMetadata) {
    const manifestPath = "release-metadata.json";
    const manifestExists = safeFileExists(path.join(analysis.rootDir, manifestPath));
    plannedFiles.push({
      path: manifestPath,
      action: manifestExists ? "keep-existing" : "create",
      pipeline: "android",
      purpose:
        "Standardized Android release manifest (version, versionCode, downloadUrl, SHA-256 checksum) for landing pages and in-app updaters."
    });
  }

  requiredCommands.push(
    `npx eas-cli build --platform android --profile ${input.buildProfile} --non-interactive`
  );

  const hasAppId = Boolean(analysis.androidReadiness.applicationId);
  prerequisites.push({
    id: "android-package-name",
    pipeline: "android",
    description: `Android package identifier (${analysis.androidReadiness.applicationId ?? "missing"})`,
    status: hasAppId ? "satisfied" : "action-required",
    ...(hasAppId
      ? {}
      : {
          remediation:
            'Set `expo.android.package` (e.g. "com.company.app") in `app.json` before building an APK.'
        })
  });

  const hasVersion = Boolean(analysis.androidReadiness.versionName);
  prerequisites.push({
    id: "android-version",
    pipeline: "android",
    description: `Semantic version in app.json (${analysis.androidReadiness.versionName ?? "missing"})`,
    status: hasVersion ? "satisfied" : "action-required",
    ...(hasVersion
      ? {}
      : {
          remediation: 'Set `expo.version` (e.g. "1.0.0") in `app.json`.'
        })
  });

  const hasProdProfile =
    analysis.deployments.expoEas.hasEasJson &&
    analysis.deployments.expoEas.profiles.includes(input.buildProfile);
  prerequisites.push({
    id: "android-eas-profile",
    pipeline: "android",
    description: `EAS "${input.buildProfile}" build profile in eas.json`,
    status: hasProdProfile ? "satisfied" : "action-required",
    ...(hasProdProfile
      ? {}
      : {
          remediation: `Ensure \`eas.json\` defines a "${input.buildProfile}" profile with \`"android": { "buildType": "apk" }\`.`
        })
  });

  prerequisites.push({
    id: "android-signing-credentials",
    pipeline: "android",
    description: "Android Keystore signing credentials configured in Expo EAS account (Manual Prerequisite)",
    status: hasProdProfile ? "satisfied" : "action-required",
    remediation:
      "Run `npx eas-cli credentials -p android` once interactively if you have not yet generated or uploaded an Android Keystore."
  });

  return {
    pipelineId: "android",
    triggerType: "explicit-release-only",
    provider: input.provider,
    providerDisplayName: input.providerDisplayName,
    targetDirectory: analysis.androidReadiness.targetPath,
    buildProfile: input.buildProfile,
    artifactType: "apk",
    applicationId: analysis.androidReadiness.applicationId,
    versionName: analysis.androidReadiness.versionName,
    versionCode: analysis.androidReadiness.versionCode,
    publishToGitHubReleases: input.publishToGitHubReleases,
    syncReleaseMetadata: input.syncReleaseMetadata,
    generateGitHubAction: input.generateGitHubAction,
    workflowFile,
    plannedFiles,
    requiredCommands,
    prerequisites,
    secretsChecklist: getAndroidProviderSecretsChecklist(input.provider)
  };
}

/**
 * Creates a validated `cancelled` SetupPlan with zero executable actions.
 */
export function createCancelledSetupPlan(
  analysis: ProjectAnalysis,
  mode: "interactive" | "non-interactive",
  selectedTarget: SetupTarget | null = null
): SetupPlan {
  const candidate: SetupPlan = {
    schemaVersion: "1.0",
    createdAt: new Date().toISOString(),
    status: "cancelled",
    mode,
    projectSummary: buildProjectSummary(analysis),
    selectedTarget,
    requiredWorkflows: [],
    plannedFiles: [],
    requiredCommands: [],
    prerequisites: [],
    secretsChecklist: [],
    warnings: ["Setup wizard was cancelled by the user. No files were created or modified."],
    unsupportedCapabilities: [],
    plannedActions: []
  };
  return validateSetupPlan(candidate);
}

/**
 * Creates a validated `unsupported` SetupPlan with zero executable workflows or actions.
 */
export function createUnsupportedSetupPlan(
  analysis: ProjectAnalysis,
  mode: "interactive" | "non-interactive",
  selectedTarget: SetupTarget | null,
  unsupportedReasons: readonly string[],
  warnings: readonly string[] = []
): SetupPlan {
  const candidate: SetupPlan = {
    schemaVersion: "1.0",
    createdAt: new Date().toISOString(),
    status: "unsupported",
    mode,
    projectSummary: buildProjectSummary(analysis),
    selectedTarget,
    requiredWorkflows: [],
    plannedFiles: [],
    requiredCommands: [],
    prerequisites: [],
    secretsChecklist: [],
    warnings: [
      ...analysis.warnings.map((w) => `[${w.code}] ${w.message}`),
      ...warnings
    ],
    unsupportedCapabilities: [...unsupportedReasons],
    plannedActions: []
  };
  return validateSetupPlan(candidate);
}

/**
 * Combines independent Web and/or Android pipeline plans into a validated `SetupPlan`.
 */
export function assembleSetupPlan(params: {
  readonly analysis: ProjectAnalysis;
  readonly mode: "interactive" | "non-interactive";
  readonly selectedTarget: SetupTarget;
  readonly webPipeline?: WebSetupPipelinePlan;
  readonly androidPipeline?: AndroidSetupPipelinePlan;
  readonly extraWarnings?: readonly string[];
}): SetupPlan {
  const { analysis, mode, selectedTarget, webPipeline, androidPipeline, extraWarnings = [] } =
    params;

  const existingLaunchFlowConfig = detectExistingLaunchFlowConfigFile(analysis.rootDir);
  const sharedConfigAction: PlannedFileAction = {
    path: existingLaunchFlowConfig ?? DEFAULT_CONFIG_FILENAME,
    action: existingLaunchFlowConfig ? "keep-existing" : "create",
    pipeline: "shared",
    purpose: existingLaunchFlowConfig
      ? `Preserve existing ${existingLaunchFlowConfig} file (diffs will be previewed before any update in Phase 4).`
      : "Root LaunchFlow configuration file defining separated Web and Android pipelines."
  };

  const plannedFiles: PlannedFileAction[] = [
    sharedConfigAction,
    ...(webPipeline ? webPipeline.plannedFiles : []),
    ...(androidPipeline ? androidPipeline.plannedFiles : [])
  ];

  const requiredWorkflows: string[] = [];
  if (webPipeline) {
    requiredWorkflows.push(
      `Pipeline A (Web Deployment via ${webPipeline.providerDisplayName} on branch "${webPipeline.deploymentBranch}")`
    );
  }
  if (androidPipeline) {
    requiredWorkflows.push(
      `Pipeline B (Android Production APK Release via ${androidPipeline.providerDisplayName}, manual/explicit release trigger only)`
    );
  }

  const requiredCommands: string[] = [
    ...(webPipeline ? webPipeline.requiredCommands : []),
    ...(androidPipeline ? androidPipeline.requiredCommands : [])
  ];

  const prerequisites: SetupPrerequisiteItem[] = [
    ...(webPipeline ? webPipeline.prerequisites : []),
    ...(androidPipeline ? androidPipeline.prerequisites : [])
  ];

  const secretsChecklist = [
    ...(webPipeline ? webPipeline.secretsChecklist : []),
    ...(androidPipeline ? androidPipeline.secretsChecklist : [])
  ];

  const hasMissingPrereqs = prerequisites.some((p) => p.status === "action-required");
  const status = hasMissingPrereqs ? "incomplete-prerequisites" : "ready";

  const plannedActions: string[] = [
    `[Phase 4 Pending] Snapshot current workspace state before proposing ${plannedFiles.filter((f) => f.action === "create").length} new file(s).`
  ];
  if (webPipeline) {
    plannedActions.push(
      `[Pipeline A — Web] Configure ${webPipeline.providerDisplayName} deployment for "${webPipeline.targetDirectory}" triggered on branch "${webPipeline.deploymentBranch}".`
    );
  }
  if (androidPipeline) {
    plannedActions.push(
      `[Pipeline B — Android] Configure explicit EAS "${androidPipeline.buildProfile}" APK release workflow for "${androidPipeline.targetDirectory}" (never triggered by Web git pushes).`
    );
  }

  const warnings: string[] = [
    ...analysis.warnings.map((w) => `[${w.code}] ${w.message}`),
    ...extraWarnings
  ];

  const candidate: SetupPlan = {
    schemaVersion: "1.0",
    createdAt: new Date().toISOString(),
    status,
    mode,
    projectSummary: buildProjectSummary(analysis),
    selectedTarget,
    ...(webPipeline ? { webPipeline } : {}),
    ...(androidPipeline ? { androidPipeline } : {}),
    requiredWorkflows,
    plannedFiles,
    requiredCommands,
    prerequisites,
    secretsChecklist,
    warnings,
    unsupportedCapabilities: [],
    plannedActions
  };

  return validateSetupPlan(candidate);
}

