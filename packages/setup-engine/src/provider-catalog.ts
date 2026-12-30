import type {
  AndroidProvider,
  FrameworkName,
  ProjectAnalysis,
  ProviderCompatibilityInfo,
  SecretChecklistItem,
  SetupTarget,
  WebProvider
} from "@launchflow/core";

const FRONTEND_WEB_FRAMEWORKS: ReadonlySet<FrameworkName> = new Set([
  "nextjs",
  "react-vite",
  "vite",
  "react",
  "vue",
  "angular",
  "svelte",
  "astro",
  "static-web"
]);

const BACKEND_SERVER_FRAMEWORKS: ReadonlySet<FrameworkName> = new Set([
  "nestjs",
  "express",
  "fastify",
  "nodejs"
]);

/**
 * Resolves the effective Web framework for a project (checking root and monorepo subprojects).
 */
export function resolveEffectiveWebFramework(analysis: ProjectAnalysis): FrameworkName | null {
  for (const fw of analysis.frameworks) {
    if (FRONTEND_WEB_FRAMEWORKS.has(fw)) {
      return fw;
    }
  }
  const webSub = analysis.subprojects.find((s) => FRONTEND_WEB_FRAMEWORKS.has(s.primaryFramework));
  if (webSub) {
    return webSub.primaryFramework;
  }
  if (BACKEND_SERVER_FRAMEWORKS.has(analysis.primaryFramework) && analysis.category === "backend") {
    return analysis.primaryFramework;
  }
  const backendSub = analysis.subprojects.find((s) =>
    BACKEND_SERVER_FRAMEWORKS.has(s.primaryFramework)
  );
  if (backendSub) {
    return backendSub.primaryFramework;
  }
  return null;
}

/**
 * Resolves the effective Android framework for a project (checking root and monorepo subprojects).
 */
export function resolveEffectiveAndroidFramework(analysis: ProjectAnalysis): FrameworkName | null {
  for (const fw of analysis.frameworks) {
    if (fw === "expo" || fw === "react-native" || fw === "android-gradle") {
      return fw;
    }
  }
  const mobileSub = analysis.subprojects.find(
    (s) =>
      s.primaryFramework === "expo" ||
      s.primaryFramework === "react-native" ||
      s.primaryFramework === "android-gradle"
  );
  if (mobileSub) {
    return mobileSub.primaryFramework;
  }
  if (analysis.deployments.expoEas.detected) {
    return "expo";
  }
  if (analysis.deployments.androidGradle.detected) {
    return "android-gradle";
  }
  return null;
}

/**
 * Evaluates whether `web`, `android`, and `both` targets are compatible with the analyzed project.
 */
export function evaluateTargetCompatibility(analysis: ProjectAnalysis): {
  readonly webSupported: boolean;
  readonly webReason: string;
  readonly androidSupported: boolean;
  readonly androidReason: string;
  readonly bothSupported: boolean;
  readonly recommendedTarget: SetupTarget | null;
} {
  const webFw = resolveEffectiveWebFramework(analysis);
  const androidFw = resolveEffectiveAndroidFramework(analysis);

  const webSupported = webFw !== null;
  const webReason = webSupported
    ? `Detected web/server framework "${webFw}" (${analysis.webReadiness.targetPath}).`
    : `No web frontend or deployable web server was detected in ${analysis.projectName} (primary framework: ${analysis.primaryFramework}).`;

  const androidSupported = androidFw !== null;
  const androidReason = androidSupported
    ? `Detected Android/mobile framework "${androidFw}" (${analysis.androidReadiness.targetPath}).`
    : `No Expo, React Native, or Android Gradle project was detected in ${analysis.projectName}.`;

  const bothSupported = webSupported && androidSupported;

  let recommendedTarget: SetupTarget | null = null;
  if (bothSupported) {
    recommendedTarget = "both";
  } else if (webSupported) {
    recommendedTarget = "web";
  } else if (androidSupported) {
    recommendedTarget = "android";
  }

  return {
    webSupported,
    webReason,
    androidSupported,
    androidReason,
    bothSupported,
    recommendedTarget
  };
}

/**
 * Centralized compatibility evaluation for all Web deployment providers.
 * Enforces realistic framework compatibility (e.g. Netlify is not marked compatible for stateful Express/NestJS servers).
 */
export function evaluateWebProviders(
  analysis: ProjectAnalysis
): readonly ProviderCompatibilityInfo<WebProvider>[] {
  const webFw = resolveEffectiveWebFramework(analysis);
  const isFrontendApp = webFw !== null && FRONTEND_WEB_FRAMEWORKS.has(webFw);
  const isBackendServer = webFw !== null && BACKEND_SERVER_FRAMEWORKS.has(webFw);

  const vercelExisting = analysis.deployments.vercel.detected;
  const netlifyExisting = analysis.deployments.netlify.detected;
  const railwayExisting = analysis.deployments.railway.detected;
  const renderExisting = analysis.deployments.render.detected;
  const ghaExisting = analysis.deployments.githubActions.detected;

  const anyCloudDetected = vercelExisting || netlifyExisting || railwayExisting || renderExisting;

  return [
    {
      provider: "vercel",
      displayName: "Vercel",
      summary:
        "Zero-config edge platform optimized for Next.js, React + Vite, Astro, Vue, Svelte, and static/SSR web apps.",
      compatible: isFrontendApp,
      implemented: true,
      recommended: vercelExisting || (!anyCloudDetected && isFrontendApp),
      existingConfigDetected: vercelExisting,
      reason: isFrontendApp
        ? vercelExisting
          ? "Existing Vercel configuration detected in project."
          : `Compatible with ${webFw} frontend/SSR applications.`
        : `Vercel is designed for frontend/serverless web apps and is not recommended for stateful "${webFw ?? analysis.primaryFramework}" projects.`
    },
    {
      provider: "netlify",
      displayName: "Netlify",
      summary:
        "Static and JAMstack web hosting with CDN, preview deploys, and build automation for Vite, React, Vue, Astro, and Next.js.",
      compatible: isFrontendApp,
      implemented: true,
      recommended: netlifyExisting,
      existingConfigDetected: netlifyExisting,
      reason: isFrontendApp
        ? netlifyExisting
          ? "Existing netlify.toml / _redirects configuration detected."
          : `Compatible with ${webFw} web builds.`
        : `Netlify does not host long-running Node.js servers (${webFw ?? analysis.primaryFramework}). Choose Railway or Render instead.`
    },
    {
      provider: "railway",
      displayName: "Railway",
      summary:
        "Container and Node.js cloud platform ideal for full-stack web apps, Express/NestJS/Fastify APIs, and SSR servers.",
      compatible: isFrontendApp || isBackendServer,
      implemented: true,
      recommended: railwayExisting || (!anyCloudDetected && isBackendServer),
      existingConfigDetected: railwayExisting,
      reason:
        isFrontendApp || isBackendServer
          ? railwayExisting
            ? "Existing Railway configuration detected."
            : `Compatible with ${webFw} deployments.`
          : "Project does not contain a deployable web or Node.js application."
    },
    {
      provider: "render",
      displayName: "Render",
      summary:
        "Managed cloud hosting supporting both static sites (Vite/React) and web services (Node.js/Express/Next.js) via render.yaml.",
      compatible: isFrontendApp || isBackendServer,
      implemented: true,
      recommended: renderExisting,
      existingConfigDetected: renderExisting,
      reason:
        isFrontendApp || isBackendServer
          ? renderExisting
            ? "Existing render.yaml configuration detected."
            : `Compatible with ${webFw} static or web service deployments.`
          : "Project does not contain a deployable web or Node.js application."
    },
    {
      provider: "custom-github-actions",
      displayName: "Custom GitHub Actions Workflow",
      summary:
        "Generates a customizable GitHub Actions CI + Web build workflow where you control the final deployment step.",
      compatible: isFrontendApp || isBackendServer,
      implemented: true,
      recommended: false,
      existingConfigDetected: ghaExisting,
      reason:
        isFrontendApp || isBackendServer
          ? "Compatible with any web/Node project that has a build script."
          : "Project does not contain a web or Node.js build pipeline."
    }
  ];
}

/**
 * Centralized compatibility evaluation for Android release providers.
 * In Phase 3, ONLY `eas` (Expo Application Services) for Expo projects is implemented.
 * Native Gradle (`gradle`) and `custom` are explicitly marked `implemented: false` so users are never misled.
 */
export function evaluateAndroidProviders(
  analysis: ProjectAnalysis
): readonly ProviderCompatibilityInfo<AndroidProvider>[] {
  const androidFw = resolveEffectiveAndroidFramework(analysis);
  const isExpo = androidFw === "expo";
  const isNativeOrBareRn = androidFw === "android-gradle" || androidFw === "react-native";

  return [
    {
      provider: "eas",
      displayName: "Expo Application Services (EAS Build)",
      summary:
        "Builds signed production Android APKs in the cloud or via EAS CLI for Expo / React Native projects and publishes to GitHub Releases.",
      compatible: isExpo,
      implemented: true,
      recommended: isExpo,
      existingConfigDetected: analysis.deployments.expoEas.hasEasJson,
      reason: isExpo
        ? analysis.deployments.expoEas.hasEasJson
          ? `Compatible with Expo project; existing eas.json detected with profiles [${analysis.deployments.expoEas.profiles.join(", ") || "none"}].`
          : "Compatible with detected Expo project."
        : isNativeOrBareRn
          ? `Project uses "${androidFw}" without Expo. EAS Build requires an Expo-configured project (app.json / expo package).`
          : "No Expo project detected in workspace."
    },
    {
      provider: "gradle",
      displayName: "Native Android Gradle (Planned / Not Yet Implemented)",
      summary:
        "Direct `./gradlew assembleRelease` APK build and keystore signing pipeline for native Android / bare React Native projects.",
      compatible: isNativeOrBareRn || isExpo,
      implemented: false,
      recommended: false,
      existingConfigDetected: analysis.deployments.androidGradle.detected,
      reason:
        "Planned for a future phase. Native Android Gradle build & signing setup automation is not yet implemented in Phase 3."
    },
    {
      provider: "custom",
      displayName: "Custom Android Workflow (Planned / Not Yet Implemented)",
      summary: "User-defined Android APK build command and artifact path.",
      compatible: isExpo || isNativeOrBareRn,
      implemented: false,
      recommended: false,
      existingConfigDetected: false,
      reason: "Planned for a future phase. Custom Android release pipelines are not yet implemented in Phase 3."
    }
  ];
}

/**
 * Returns the required environment variable / GitHub Actions secret names and instructions
 * for a selected Web provider (never collects or stores actual secret values).
 */
export function getWebProviderSecretsChecklist(provider: WebProvider): readonly SecretChecklistItem[] {
  switch (provider) {
    case "vercel":
      return [
        {
          name: "VERCEL_TOKEN",
          pipeline: "web",
          provider: "vercel",
          description: "Personal access token used by GitHub Actions to deploy to Vercel.",
          whereToConfigure:
            "Create at Vercel Account Settings -> Tokens, then add to GitHub Repo -> Settings -> Secrets and variables -> Actions."
        },
        {
          name: "VERCEL_ORG_ID",
          pipeline: "web",
          provider: "vercel",
          description: "Vercel Organization/Team ID for linking the project.",
          whereToConfigure:
            "Found in `.vercel/project.json` or Vercel Team Settings; add to GitHub Actions Secrets."
        },
        {
          name: "VERCEL_PROJECT_ID",
          pipeline: "web",
          provider: "vercel",
          description: "Vercel Project ID for targeting the deployment.",
          whereToConfigure:
            "Found in Vercel Project Settings -> General; add to GitHub Actions Secrets."
        }
      ];
    case "netlify":
      return [
        {
          name: "NETLIFY_AUTH_TOKEN",
          pipeline: "web",
          provider: "netlify",
          description: "Personal access token for authenticating Netlify CLI deployments.",
          whereToConfigure:
            "Create at Netlify User Settings -> Applications -> Personal access tokens; add to GitHub Actions Secrets."
        },
        {
          name: "NETLIFY_SITE_ID",
          pipeline: "web",
          provider: "netlify",
          description: "Target Netlify Site ID (API ID).",
          whereToConfigure:
            "Found in Netlify Site Configuration -> General -> Site details; add to GitHub Actions Secrets."
        }
      ];
    case "railway":
      return [
        {
          name: "RAILWAY_TOKEN",
          pipeline: "web",
          provider: "railway",
          description: "Project token used by Railway CLI to trigger deployments.",
          whereToConfigure:
            "Create in Railway Project -> Settings -> Tokens; add to GitHub Actions Secrets."
        }
      ];
    case "render":
      return [
        {
          name: "RENDER_DEPLOY_HOOK_URL",
          pipeline: "web",
          provider: "render",
          description: "Webhook URL used by GitHub Actions to trigger a Render deployment after validation passes.",
          whereToConfigure:
            "Copy from Render Service -> Settings -> Deploy Hook; add to GitHub Actions Secrets."
        }
      ];
    case "custom-github-actions":
      return [
        {
          name: "DEPLOY_WEBHOOK_OR_TOKEN",
          pipeline: "web",
          provider: "custom-github-actions",
          description: "Custom deployment credential required by your hosting target.",
          whereToConfigure:
            "Configure in GitHub Repo -> Settings -> Secrets and variables -> Actions."
        }
      ];
  }
}

/**
 * Returns the required environment variable / secret checklist for Expo/EAS Android releases.
 */
export function getAndroidProviderSecretsChecklist(
  provider: AndroidProvider
): readonly SecretChecklistItem[] {
  if (provider !== "eas") {
    return [];
  }

  return [
    {
      name: "EXPO_TOKEN",
      pipeline: "android",
      provider: "eas",
      description:
        "Expo access token required for non-interactive EAS Android production APK builds.",
      whereToConfigure:
        "Create at https://expo.dev/settings/access-tokens and add to GitHub Actions Secrets (or export locally before running `launchflow release`)."
    },
    {
      name: "GITHUB_TOKEN",
      pipeline: "android",
      provider: "github-releases",
      description:
        "Token with `contents: write` permission to create GitHub Releases and upload the signed Android APK.",
      whereToConfigure:
        "Provided automatically in GitHub Actions via `secrets.GITHUB_TOKEN`; for local CLI releases, set `GITHUB_TOKEN` in your shell environment."
    }
  ];
}
