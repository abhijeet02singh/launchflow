import {
  ANDROID_PROVIDERS,
  LaunchFlowError,
  WEB_PROVIDERS,
  isInitTarget,
  type AndroidProvider,
  type AndroidSetupPipelinePlan,
  type ProjectAnalysis,
  type SetupPlan,
  type SetupTarget,
  type WebProvider,
  type WebSetupPipelinePlan
} from "@launchflow/core";
import { analyzeProject } from "@launchflow/detector";
import {
  assembleSetupPlan,
  buildAndroidPipelinePlan,
  buildWebPipelinePlan,
  createCancelledSetupPlan,
  createUnsupportedSetupPlan
} from "./plan-builder.js";
import {
  InquirerPromptAdapter,
  SetupCancelledError,
  isInteractiveEnvironment,
  type PromptAdapter
} from "./prompt-adapter.js";
import {
  evaluateAndroidProviders,
  evaluateTargetCompatibility,
  evaluateWebProviders,
  resolveEffectiveAndroidFramework
} from "./provider-catalog.js";

export interface SetupWizardOptions {
  readonly cwd: string;
  readonly targetArg?: string;
  readonly nonInteractive?: boolean;
  readonly webProvider?: string;
  readonly androidProvider?: string;
  readonly deploymentBranch?: string;
  readonly buildCommand?: string;
  readonly outputDirectory?: string;
  readonly promptAdapter?: PromptAdapter;
  readonly precomputedAnalysis?: ProjectAnalysis;
}

function isWebProvider(value: string): value is WebProvider {
  return (WEB_PROVIDERS as readonly string[]).includes(value);
}

function isAndroidProvider(value: string): value is AndroidProvider {
  return (ANDROID_PROVIDERS as readonly string[]).includes(value);
}

/**
 * Runs the read-only Project-Aware Setup Engine (`launchflow init`).
 * Adapts questions to the detected project, enforces compatibility rules,
 * keeps Web and Android pipelines independent, and NEVER modifies files on disk.
 */
export async function runSetupWizard(options: SetupWizardOptions): Promise<SetupPlan> {
  if (options.targetArg !== undefined && !isInitTarget(options.targetArg)) {
    throw new LaunchFlowError(
      `Invalid initialization target "${options.targetArg}". Allowed targets: web, android, both`,
      "INVALID_INIT_TARGET",
      "Use `launchflow init`, `launchflow init web`, `launchflow init android`, or `launchflow init both`."
    );
  }

  if (options.webProvider !== undefined && !isWebProvider(options.webProvider)) {
    throw new LaunchFlowError(
      `Invalid web provider "${options.webProvider}". Allowed providers: ${WEB_PROVIDERS.join(", ")}`,
      "INVALID_WEB_PROVIDER",
      `Pass one of: ${WEB_PROVIDERS.join(", ")}`
    );
  }

  if (options.androidProvider !== undefined && !isAndroidProvider(options.androidProvider)) {
    throw new LaunchFlowError(
      `Invalid android provider "${options.androidProvider}". Allowed providers: ${ANDROID_PROVIDERS.join(", ")}`,
      "INVALID_ANDROID_PROVIDER",
      `Pass one of: ${ANDROID_PROVIDERS.join(", ")}`
    );
  }

  const analysis = options.precomputedAnalysis ?? analyzeProject(options.cwd);
  const interactiveAllowed =
    options.nonInteractive === true
      ? false
      : options.promptAdapter !== undefined
        ? true
        : isInteractiveEnvironment();

  const mode: "interactive" | "non-interactive" = interactiveAllowed
    ? "interactive"
    : "non-interactive";

  const prompter: PromptAdapter = options.promptAdapter ?? new InquirerPromptAdapter();
  const targetCompat = evaluateTargetCompatibility(analysis);

  try {
    // 1. Resolve Target (`web` | `android` | `both`)
    let selectedTarget: SetupTarget;

    if (options.targetArg) {
      selectedTarget = options.targetArg;
    } else if (!interactiveAllowed) {
      // Non-interactive mode: never hang or silently guess when target is ambiguous
      throw new LaunchFlowError(
        "Cannot run `launchflow init` without a target in non-interactive / CI mode.",
        "NON_INTERACTIVE_TARGET_REQUIRED",
        `Specify an explicit target (e.g. \`launchflow init ${targetCompat.recommendedTarget ?? "web"} --non-interactive\`) and provider flags.`
      );
    } else {
      const targetChoice = await prompter.select<SetupTarget | "cancel">({
        message: `What would you like to configure for "${analysis.projectName}" (detected: ${analysis.primaryFramework})?`,
        ...(targetCompat.recommendedTarget ? { defaultValue: targetCompat.recommendedTarget } : {}),
        choices: [
          {
            value: "web",
            name: `Website / Web Application${targetCompat.recommendedTarget === "web" ? " (Recommended)" : ""}`,
            description: targetCompat.webReason
          },
          {
            value: "android",
            name: `Android Application Release${targetCompat.recommendedTarget === "android" ? " (Recommended)" : ""}`,
            description: targetCompat.androidReason
          },
          {
            value: "both",
            name: `Both (Independent Web & Android Pipelines)${targetCompat.recommendedTarget === "both" ? " (Recommended)" : ""}`,
            description:
              "Configures Pipeline A (Web) and Pipeline B (Android) as two strictly separated workflows."
          },
          {
            value: "cancel",
            name: "Cancel setup",
            description: "Exit without creating a setup plan."
          }
        ]
      });

      if (targetChoice === "cancel") {
        return createCancelledSetupPlan(analysis, mode, null);
      }
      selectedTarget = targetChoice;
    }

    // 2. Verify Target Compatibility against detected project structure
    const needsWeb = selectedTarget === "web" || selectedTarget === "both";
    const needsAndroid = selectedTarget === "android" || selectedTarget === "both";

    if (needsWeb && !targetCompat.webSupported) {
      return createUnsupportedSetupPlan(
        analysis,
        mode,
        selectedTarget,
        [
          `Target "${selectedTarget}" requires a Web/Server project, but ${targetCompat.webReason}`
        ],
        ["Web setup blocked because no compatible web framework or build target was detected."]
      );
    }

    if (needsAndroid && !targetCompat.androidSupported) {
      return createUnsupportedSetupPlan(
        analysis,
        mode,
        selectedTarget,
        [
          `Target "${selectedTarget}" requires an Android project, but ${targetCompat.androidReason}`
        ],
        ["Android setup blocked because no Expo, React Native, or Android Gradle project was detected."]
      );
    }

    // 3. Configure Independent Pipeline A: Web (if selectedTarget is `web` or `both`)
    let webPipeline: WebSetupPipelinePlan | undefined;
    if (needsWeb) {
      const webOptions = evaluateWebProviders(analysis);
      const compatibleWebOptions = webOptions.filter((o) => o.compatible && o.implemented);

      let chosenWebProvider: WebProvider;

      if (options.webProvider) {
        const match = webOptions.find((o) => o.provider === options.webProvider);
        if (!match || !match.compatible || !match.implemented) {
          return createUnsupportedSetupPlan(
            analysis,
            mode,
            selectedTarget,
            [
              `Web provider "${options.webProvider}" is not compatible with this project: ${match?.reason ?? "unknown provider"}`
            ]
          );
        }
        chosenWebProvider = match.provider;
      } else if (!interactiveAllowed) {
        // In non-interactive mode, only auto-select if an existing provider config is already present in the repo;
        // otherwise require explicit --web-provider so we never silently guess production hosting.
        const existingProvider = compatibleWebOptions.find((o) => o.existingConfigDetected);
        if (!existingProvider) {
          throw new LaunchFlowError(
            "Web deployment provider is ambiguous in non-interactive mode because no existing provider config was found.",
            "NON_INTERACTIVE_WEB_PROVIDER_REQUIRED",
            `Pass \`--web-provider <provider>\` (compatible options: ${compatibleWebOptions.map((o) => o.provider).join(", ")}).`
          );
        }
        chosenWebProvider = existingProvider.provider;
      } else {
        const recommendedWeb =
          compatibleWebOptions.find((o) => o.recommended) ?? compatibleWebOptions[0];
        const providerChoice = await prompter.select<WebProvider | "cancel">({
          message: "Select a Web deployment provider (Pipeline A):",
          ...(recommendedWeb ? { defaultValue: recommendedWeb.provider } : {}),
          choices: [
            ...webOptions.map((opt) => ({
              value: opt.provider,
              name: `${opt.displayName}${opt.existingConfigDetected ? " [Existing Config Detected]" : opt.recommended ? " (Recommended)" : ""}`,
              description: `${opt.summary} — ${opt.reason}`,
              ...(opt.compatible && opt.implemented ? {} : { disabled: opt.reason })
            })),
            {
              value: "cancel" as const,
              name: "Cancel setup",
              description: "Exit setup without changes"
            }
          ]
        });

        if (providerChoice === "cancel") {
          return createCancelledSetupPlan(analysis, mode, selectedTarget);
        }
        chosenWebProvider = providerChoice;
      }

      const selectedWebMeta = webOptions.find((o) => o.provider === chosenWebProvider)!;

      // Smart question skipping: do not prompt for buildCommand or outputDirectory if already confidently detected
      let buildCommand = options.buildCommand ?? analysis.webReadiness.buildCommand;
      if (!buildCommand && analysis.primaryFramework !== "static-web" && interactiveAllowed) {
        const enteredBuild = await prompter.input({
          message: "No build script was detected in package.json. Enter your web build command:",
          defaultValue: `${analysis.packageManager.name} run build`
        });
        buildCommand = enteredBuild.trim() || null;
      }

      let outputDirectory = options.outputDirectory ?? analysis.webReadiness.inferredOutputDir;
      if (!outputDirectory && interactiveAllowed) {
        const enteredOut = await prompter.input({
          message: "Enter the web build output directory:",
          defaultValue: "dist"
        });
        outputDirectory = enteredOut.trim() || "dist";
      }

      const deploymentBranch =
        options.deploymentBranch ?? analysis.git.currentBranch ?? "main";

      webPipeline = buildWebPipelinePlan(analysis, {
        provider: chosenWebProvider,
        providerDisplayName: selectedWebMeta.displayName,
        deploymentBranch,
        buildCommand,
        outputDirectory,
        generateGitHubAction: true
      });
    }

    // 4. Configure Independent Pipeline B: Android (if selectedTarget is `android` or `both`)
    let androidPipeline: AndroidSetupPipelinePlan | undefined;
    if (needsAndroid) {
      const androidOptions = evaluateAndroidProviders(analysis);
      const androidFw = resolveEffectiveAndroidFramework(analysis);

      if (options.androidProvider) {
        const match = androidOptions.find((o) => o.provider === options.androidProvider);
        if (!match || !match.implemented) {
          return createUnsupportedSetupPlan(
            analysis,
            mode,
            selectedTarget,
            [
              `Android provider "${options.androidProvider}" is not implemented in Phase 3: ${match?.reason ?? "unsupported provider"}`
            ],
            [
              "LaunchFlow never generates fake or incomplete Android release pipelines for unimplemented providers."
            ]
          );
        }
        if (!match.compatible) {
          return createUnsupportedSetupPlan(
            analysis,
            mode,
            selectedTarget,
            [`Android provider "${options.androidProvider}" is not compatible: ${match.reason}`]
          );
        }
      }

      // If project is Native Android Gradle or bare React Native without Expo, block safely
      if (androidFw !== "expo") {
        return createUnsupportedSetupPlan(
          analysis,
          mode,
          selectedTarget,
          [
            `Detected "${androidFw ?? "unknown"}" Android project. In Phase 3, only Expo projects with EAS Build ("eas") are implemented; Native Android Gradle automation is planned for a future phase.`
          ],
          [
            "Native Gradle APK signing and release automation is marked as planned/unsupported in Phase 3."
          ]
        );
      }

      let chosenAndroidProvider: AndroidProvider = "eas";

      if (interactiveAllowed && !options.androidProvider) {
        const choice = await prompter.select<AndroidProvider | "cancel">({
          message: "Select an Android production release provider (Pipeline B):",
          defaultValue: "eas",
          choices: [
            ...androidOptions.map((opt) => ({
              value: opt.provider,
              name: `${opt.displayName}${opt.existingConfigDetected ? " [Existing Config Detected]" : opt.recommended ? " (Recommended)" : ""}`,
              description: `${opt.summary} — ${opt.reason}`,
              ...(opt.compatible && opt.implemented ? {} : { disabled: opt.reason })
            })),
            {
              value: "cancel" as const,
              name: "Cancel setup",
              description: "Exit setup without changes"
            }
          ]
        });

        if (choice === "cancel") {
          return createCancelledSetupPlan(analysis, mode, selectedTarget);
        }
        chosenAndroidProvider = choice;
      }

      const selectedAndroidMeta = androidOptions.find((o) => o.provider === chosenAndroidProvider)!;
      const defaultProfile = analysis.deployments.expoEas.profiles.includes("production")
        ? "production"
        : (analysis.deployments.expoEas.profiles[0] ?? "production");

      androidPipeline = buildAndroidPipelinePlan(analysis, {
        provider: chosenAndroidProvider,
        providerDisplayName: selectedAndroidMeta.displayName,
        buildProfile: defaultProfile,
        publishToGitHubReleases: true,
        syncReleaseMetadata: true,
        generateGitHubAction: true
      });
    }

    // 5. Optional Final Confirmation in Interactive Mode
    if (interactiveAllowed) {
      const confirmed = await prompter.confirm({
        message: `Finalize read-only Setup Plan for target "${selectedTarget}"? (No files will be written in Phase 3)`,
        defaultValue: true
      });
      if (!confirmed) {
        return createCancelledSetupPlan(analysis, mode, selectedTarget);
      }
    }

    return assembleSetupPlan({
      analysis,
      mode,
      selectedTarget,
      ...(webPipeline ? { webPipeline } : {}),
      ...(androidPipeline ? { androidPipeline } : {})
    });
  } catch (err: unknown) {
    if (err instanceof SetupCancelledError) {
      return createCancelledSetupPlan(analysis, mode, null);
    }
    throw err;
  }
}

