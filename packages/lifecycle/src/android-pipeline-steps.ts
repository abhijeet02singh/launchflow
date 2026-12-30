import {
  WorkflowPlanError,
  type AndroidProvider,
  type AndroidSetupPipelinePlan,
  type WorkflowStepDefinitionInput
} from "@launchflow/core";

/**
 * Normalized Android (Pipeline B) planning input. Contains no Web deployment concepts.
 */
export interface AndroidPipelineStepInput {
  readonly provider: AndroidProvider;
  readonly targetDirectory: string;
  readonly buildProfile: string;
  readonly applicationId: string | null;
  readonly syncReleaseMetadata: boolean;
  readonly publishToGitHubReleases: boolean;
}

function projectRelative(targetDirectory: string, file: string): string {
  const base = targetDirectory.replace(/\\/g, "/").replace(/\/+$/, "");
  return base === "" || base === "." ? file : `${base}/${file}`;
}

/**
 * Builds the declarative 15-step Android release pipeline DAG (explicit release trigger only).
 * Pure function: never inspects the filesystem and never executes anything.
 * Never emits Web deployment steps.
 *
 * Enforces P1 metadata publication ordering:
 * `android-sync-metadata` executes strictly AFTER `android-verify-apk-checksum`
 * and `android-verify-github-release`.
 */
export function buildAndroidWorkflowSteps(
  input: AndroidPipelineStepInput
): WorkflowStepDefinitionInput[] {
  if (input.provider !== "eas") {
    throw new WorkflowPlanError(
      "INVALID_EXECUTION_PLAN",
      `Android provider "${input.provider}" is not implemented and cannot produce an executable Android plan.`,
      { pipelineId: "android", field: "provider" },
      'Use the "eas" Android provider.'
    );
  }

  const workingDirectory = input.targetDirectory || ".";
  const steps: WorkflowStepDefinitionInput[] = [];

  steps.push({
    stepId: "android-prepare-release",
    name: "Prepare Android release",
    description: "Confirm an explicit manual Android release was requested and target directory is present.",
    pipelineId: "android",
    stage: "prepare",
    executorType: "internal-check",
    dependencies: [],
    permissionLevel: "read-only",
    idempotency: "idempotent",
    timeoutMs: 60_000,
    workingDirectory
  });

  steps.push({
    stepId: "android-validate-eas-config",
    name: "Validate EAS configuration",
    description: `Validate app.json and the "${input.buildProfile}" EAS build profile.`,
    pipelineId: "android",
    stage: "validate",
    executorType: "internal-check",
    dependencies: ["android-prepare-release"],
    permissionLevel: "read-only",
    idempotency: "idempotent",
    timeoutMs: 60_000,
    workingDirectory,
    inputs: [
      { name: "appJson", kind: "file", valueOrPath: projectRelative(input.targetDirectory, "app.json"), required: true },
      { name: "easJson", kind: "file", valueOrPath: projectRelative(input.targetDirectory, "eas.json"), required: true }
    ]
  });

  steps.push({
    stepId: "android-verify-version-state",
    name: "Verify Android version state",
    description: "Verify SemVer and positive monotonic Android versionCode before release planning.",
    pipelineId: "android",
    stage: "version",
    executorType: "internal-check",
    dependencies: ["android-validate-eas-config"],
    permissionLevel: "read-only",
    idempotency: "idempotent",
    timeoutMs: 60_000,
    workingDirectory
  });

  steps.push({
    stepId: "android-create-release-plan",
    name: "Create Android release plan",
    description: "Compute deterministic SemVer bump, next versionCode, target tag, and planHash.",
    pipelineId: "android",
    stage: "version",
    executorType: "internal-check",
    dependencies: ["android-verify-version-state"],
    permissionLevel: "read-only",
    idempotency: "idempotent",
    timeoutMs: 60_000,
    workingDirectory
  });

  steps.push({
    stepId: "android-request-approval",
    name: "Verify release approval token",
    description: "Validate explicit operator approval and HMAC-signed ReleaseApprovalToken.",
    pipelineId: "android",
    stage: "version",
    executorType: "internal-check",
    dependencies: ["android-create-release-plan"],
    permissionLevel: "read-only",
    idempotency: "idempotent",
    timeoutMs: 60_000,
    workingDirectory
  });

  steps.push({
    stepId: "android-persist-release-intent",
    name: "Persist pre-trigger release intent",
    description: "Atomically persist PreTriggerReleaseIntent before any local or external mutations.",
    pipelineId: "android",
    stage: "version",
    executorType: "local-file-mutation",
    dependencies: ["android-request-approval"],
    permissionLevel: "local-write",
    idempotency: "conditionally-idempotent",
    timeoutMs: 60_000,
    workingDirectory
  });

  steps.push({
    stepId: "android-bump-version",
    name: "Bump Android version",
    description: "Crash-consistently update package.json version, app.json version, and versionCode.",
    pipelineId: "android",
    stage: "version",
    executorType: "local-file-mutation",
    dependencies: ["android-persist-release-intent"],
    permissionLevel: "local-write",
    idempotency: "conditionally-idempotent",
    timeoutMs: 120_000,
    workingDirectory
  });

  steps.push({
    stepId: "android-eas-build-apk",
    name: "Build Android APK with EAS",
    description: `Build a signed Android APK using the "${input.buildProfile}" EAS profile (Gate 3 controlled).`,
    pipelineId: "android",
    stage: "build",
    executorType: "provider-cli",
    dependencies: ["android-bump-version"],
    permissionLevel: "external-actions",
    idempotency: "non-idempotent",
    timeoutMs: 3_600_000,
    workingDirectory,
    commandSpec: {
      executable: "eas",
      args: ["build", "--platform", "android", "--profile", input.buildProfile, "--non-interactive", "--wait", "--json"]
    },
    requiredEnvVarNames: ["EXPO_TOKEN"],
    outputs: [{ name: "apkArtifact", kind: "metadata-key", valueOrPath: "android.apk.url", required: true }]
  });

  steps.push({
    stepId: "android-download-apk",
    name: "Download signed APK artifact",
    description: "Securely download the EAS APK artifact over HTTPS with SSRF and size protections.",
    pipelineId: "android",
    stage: "package",
    executorType: "internal-check",
    dependencies: ["android-eas-build-apk"],
    permissionLevel: "read-only",
    idempotency: "idempotent",
    timeoutMs: 600_000,
    workingDirectory,
    inputs: [{ name: "apkArtifact", kind: "metadata-key", valueOrPath: "android.apk.url", required: true }],
    outputs: [{ name: "apkLocalFile", kind: "file", valueOrPath: "android.apk.localPath", required: true }]
  });

  steps.push({
    stepId: "android-verify-apk-checksum",
    name: "Verify APK integrity and SHA-256",
    description: "Verify PKZIP structure, AndroidManifest.xml, signature (when available), and streaming SHA-256.",
    pipelineId: "android",
    stage: "package",
    executorType: "internal-check",
    dependencies: ["android-download-apk"],
    permissionLevel: "read-only",
    idempotency: "idempotent",
    timeoutMs: 300_000,
    workingDirectory,
    inputs: [{ name: "apkLocalFile", kind: "file", valueOrPath: "android.apk.localPath", required: true }],
    outputs: [{ name: "apkSha256", kind: "artifact-checksum", valueOrPath: "android.apk.sha256", required: true }]
  });

  let completionDependency = "android-verify-apk-checksum";

  if (input.publishToGitHubReleases) {
    steps.push({
      stepId: "android-create-github-release",
      name: "Create GitHub Release",
      description: "Create or reconcile the GitHub Release for the target version tag (Gate 3 controlled).",
      pipelineId: "android",
      stage: "publish",
      executorType: "github-release",
      dependencies: ["android-verify-apk-checksum"],
      permissionLevel: "external-actions",
      idempotency: "non-idempotent",
      timeoutMs: 300_000,
      workingDirectory,
      requiredEnvVarNames: ["GITHUB_TOKEN"],
      inputs: [{ name: "apkSha256", kind: "artifact-checksum", valueOrPath: "android.apk.sha256", required: true }]
    });

    steps.push({
      stepId: "android-upload-release-assets",
      name: "Upload APK to GitHub Release",
      description: "Idempotently upload the verified APK and SHA-256 checksum to GitHub Releases.",
      pipelineId: "android",
      stage: "publish",
      executorType: "github-release",
      dependencies: ["android-create-github-release"],
      permissionLevel: "external-actions",
      idempotency: "conditionally-idempotent",
      timeoutMs: 600_000,
      workingDirectory,
      requiredEnvVarNames: ["GITHUB_TOKEN"],
      inputs: [{ name: "apkSha256", kind: "artifact-checksum", valueOrPath: "android.apk.sha256", required: true }]
    });

    steps.push({
      stepId: "android-verify-github-release",
      name: "Verify published GitHub Release",
      description: "Verify the GitHub Release and uploaded APK asset state and byte length.",
      pipelineId: "android",
      stage: "publish",
      executorType: "internal-check",
      dependencies: ["android-upload-release-assets"],
      permissionLevel: "read-only",
      idempotency: "idempotent",
      timeoutMs: 120_000,
      workingDirectory,
      requiredEnvVarNames: ["GITHUB_TOKEN"]
    });

    completionDependency = "android-verify-github-release";

    if (input.syncReleaseMetadata) {
      steps.push({
        stepId: "android-sync-metadata",
        name: "Sync landing-page release metadata",
        description: "Atomically update ReleaseDownloadMetadata after verified GitHub Release publication.",
        pipelineId: "android",
        stage: "finalize",
        executorType: "local-file-mutation",
        dependencies: ["android-verify-github-release"],
        permissionLevel: "local-write",
        idempotency: "idempotent",
        timeoutMs: 120_000,
        workingDirectory
      });
      completionDependency = "android-sync-metadata";
    }
  }

  steps.push({
    stepId: "android-release-complete",
    name: "Finalize Android release",
    description: "Persist ReleaseRecord and clear active pre-trigger release intent.",
    pipelineId: "android",
    stage: "finalize",
    executorType: "internal-check",
    dependencies: [completionDependency],
    permissionLevel: "read-only",
    idempotency: "idempotent",
    timeoutMs: 60_000,
    workingDirectory
  });

  return steps;
}

/**
 * Adapts an approved Phase 3 `AndroidSetupPipelinePlan` into an Android planning input.
 */
export function androidStepInputFromSetupPlan(plan: AndroidSetupPipelinePlan): AndroidPipelineStepInput {
  return {
    provider: plan.provider,
    targetDirectory: plan.targetDirectory,
    buildProfile: plan.buildProfile,
    applicationId: plan.applicationId,
    syncReleaseMetadata: plan.syncReleaseMetadata,
    publishToGitHubReleases: plan.publishToGitHubReleases
  };
}
