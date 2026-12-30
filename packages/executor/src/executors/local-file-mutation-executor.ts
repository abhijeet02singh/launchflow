import {
  LaunchFlowError,
  type ReleaseBumpType,
  type StepExecutionResult,
  type WorkflowStepDefinition
} from "@launchflow/core";
import {
  syncReleaseDownloadMetadata,
  type SyncReleaseMetadataOptions
} from "@launchflow/metadata-manager";
import {
  saveActiveReleaseIntent,
  type PreTriggerReleaseIntent
} from "@launchflow/release-engine";
import { applyAndroidVersionBump } from "@launchflow/versioning";
import type { StepExecutionContext, StepExecutor } from "../executor-registry.js";

/**
 * Handles M2 local file mutations (`android-persist-release-intent`, `android-bump-version`,
 * `android-sync-metadata`) using M1.3 atomic replacement and crash-recovery primitives.
 * Enforces strict non-mutation in dry-run mode and fails closed on unknown operations or missing payloads.
 */
export class LocalFileMutationStepExecutor implements StepExecutor {
  public readonly executorType = "local-file-mutation" as const;

  public canExecute(step: WorkflowStepDefinition): boolean {
    return step.executorType === "local-file-mutation";
  }

  public async execute(
    step: WorkflowStepDefinition,
    context: StepExecutionContext
  ): Promise<StepExecutionResult> {
    const startTime = Date.now();

    if (context.dryRun) {
      context.logger.info(
        `[dry-run] Local file mutation: ${step.name} (${step.stepId}) - zero file modifications applied.`
      );
      return {
        stepId: step.stepId,
        status: "dry-run",
        durationMs: Date.now() - startTime,
        attempts: 1,
        stdout: `[dry-run] Simulated local file mutation for "${step.stepId}".`
      };
    }

    if (step.stepId === "android-persist-release-intent") {
      const intent = context.artifacts?.get("android.release.intent") as
        | PreTriggerReleaseIntent
        | undefined;
      if (!intent || !intent.intentId || !intent.planHash || !intent.versionName) {
        throw new LaunchFlowError(
          `Step "${step.stepId}" requires a valid "android.release.intent" payload in execution artifacts.`,
          "INVALID_LOCAL_MUTATION_PAYLOAD"
        );
      }

      saveActiveReleaseIntent(context.canonicalProjectRoot, intent, context.stateStoreOptions);
      context.logger.info(`Persisted active Android release intent ${intent.intentId}.`);
      return {
        stepId: step.stepId,
        status: "success",
        durationMs: Date.now() - startTime,
        attempts: 1,
        stdout: `Persisted active release intent "${intent.intentId}".`
      };
    }

    if (step.stepId === "android-bump-version") {
      const bumpType = context.artifacts?.get("android.release.bumpType") as
        | ReleaseBumpType
        | undefined;
      if (bumpType !== "patch" && bumpType !== "minor" && bumpType !== "major") {
        throw new LaunchFlowError(
          `Step "${step.stepId}" requires a valid "android.release.bumpType" ("patch"|"minor"|"major") in execution artifacts.`,
          "INVALID_LOCAL_MUTATION_PAYLOAD"
        );
      }

      const bumpResult = applyAndroidVersionBump(
        context.canonicalProjectRoot,
        bumpType,
        context.stateStoreOptions
      );
      context.artifacts?.set("android.release.versionResult", bumpResult);
      context.logger.info(
        `Bumped Android version: ${bumpResult.previousVersionName} (${bumpResult.previousVersionCode}) -> ${bumpResult.nextVersionName} (${bumpResult.nextVersionCode}).`
      );
      return {
        stepId: step.stepId,
        status: "success",
        durationMs: Date.now() - startTime,
        attempts: 1,
        stdout: `Bumped version to ${bumpResult.nextVersionName} (${bumpResult.nextVersionCode}).`
      };
    }

    if (step.stepId === "android-sync-metadata") {
      const syncOptions = context.artifacts?.get("android.release.metadataSync") as
        | SyncReleaseMetadataOptions
        | undefined;
      if (!syncOptions || !syncOptions.metadataFilePath || !syncOptions.metadata) {
        throw new LaunchFlowError(
          `Step "${step.stepId}" requires a valid "android.release.metadataSync" payload in execution artifacts.`,
          "INVALID_LOCAL_MUTATION_PAYLOAD"
        );
      }

      const written = syncReleaseDownloadMetadata(syncOptions);
      context.logger.info(
        `Synchronized ReleaseDownloadMetadata for ${written.version} (${written.versionCode}).`
      );
      return {
        stepId: step.stepId,
        status: "success",
        durationMs: Date.now() - startTime,
        attempts: 1,
        stdout: `Synchronized release metadata for tag "${written.tag}".`
      };
    }

    throw new LaunchFlowError(
      `Unsupported local-file-mutation step "${step.stepId}".`,
      "UNSUPPORTED_LOCAL_MUTATION"
    );
  }
}
