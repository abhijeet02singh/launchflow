import path from "node:path";
import type {
  AndroidReleaseReadiness,
  ExistingDeploymentConfigs,
  FrameworkName,
  PackageJsonSummary,
  PackageManagerName,
  WebBuildReadiness,
  WorkspaceSubprojectInfo
} from "@launchflow/core";
import { safeFileExists, safeReadTextFile } from "./file-scanner.js";

/**
 * Infers the expected build output directory for a given primary framework.
 */
export function inferOutputDirectory(
  primaryFramework: FrameworkName,
  scripts: Readonly<Record<string, string>>
): string | null {
  const buildScriptCmd = scripts["build"] ?? "";

  // Check if build script explicitly passes an outDir flag
  const outDirMatch = /(?:--outDir|--out-dir|-o)\s+([^\s"']+)/.exec(buildScriptCmd);
  if (outDirMatch && outDirMatch[1]) {
    return outDirMatch[1];
  }

  switch (primaryFramework) {
    case "nextjs":
      return ".next";
    case "react-vite":
    case "vite":
    case "vue":
    case "astro":
    case "nestjs":
    case "express":
    case "fastify":
    case "nodejs":
      return "dist";
    case "react":
    case "svelte":
      return "build";
    case "angular":
      return "dist";
    case "static-web":
      return ".";
    case "expo":
    case "react-native":
    case "android-gradle":
    case "unknown":
      return null;
  }
}

function formatRunScriptCommand(pm: PackageManagerName, scriptName: string): string {
  switch (pm) {
    case "pnpm":
      return `pnpm run ${scriptName}`;
    case "yarn":
      return `yarn ${scriptName}`;
    case "bun":
      return `bun run ${scriptName}`;
    case "npm":
    case "unknown":
      return `npm run ${scriptName}`;
  }
}

function findMatchingScript(
  scripts: Readonly<Record<string, string>>,
  candidates: readonly string[]
): string | null {
  for (const name of candidates) {
    if (typeof scripts[name] === "string" && scripts[name]!.trim().length > 0) {
      return name;
    }
  }
  return null;
}

/**
 * Evaluates Pipeline A (Web / Website Build & Deployment) readiness.
 * Supports root projects as well as monorepo web subprojects.
 */
export function evaluateWebReadiness(
  primaryFramework: FrameworkName,
  pkg: PackageJsonSummary,
  pm: PackageManagerName,
  subprojects: readonly WorkspaceSubprojectInfo[]
): WebBuildReadiness {
  const webFrameworks = new Set<FrameworkName>([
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

  let targetPath = ".";
  let activeFramework = primaryFramework;
  let activeScripts = pkg.scripts;

  // If root is not directly a web framework, check if a subproject in the monorepo is a web app
  if (!webFrameworks.has(activeFramework)) {
    const webSubproject = subprojects.find((sub) => webFrameworks.has(sub.primaryFramework));
    if (webSubproject) {
      targetPath = webSubproject.relativePath;
      activeFramework = webSubproject.primaryFramework;
      activeScripts = webSubproject.scripts;
    }
  }

  const applicable = webFrameworks.has(activeFramework);
  if (!applicable) {
    return {
      applicable: false,
      ready: false,
      targetPath,
      buildScript: null,
      buildCommand: null,
      lintScript: findMatchingScript(activeScripts, ["lint", "check"]),
      typecheckScript: findMatchingScript(activeScripts, ["typecheck", "type-check", "tsc"]),
      testScript: findMatchingScript(activeScripts, ["test", "test:unit"]),
      inferredOutputDir: null,
      missingPrerequisites: []
    };
  }

  const buildScript = findMatchingScript(activeScripts, ["build", "build:web", "build:prod"]);
  const lintScript = findMatchingScript(activeScripts, ["lint", "check"]);
  const typecheckScript = findMatchingScript(activeScripts, ["typecheck", "type-check", "tsc"]);
  const testScript = findMatchingScript(activeScripts, ["test", "test:unit"]);
  const inferredOutputDir = inferOutputDirectory(activeFramework, activeScripts);

  const missing: string[] = [];
  if (activeFramework !== "static-web" && !buildScript) {
    missing.push(`Missing "build" script in ${targetPath === "." ? "package.json" : `${targetPath}/package.json`}`);
  }

  return {
    applicable: true,
    ready: missing.length === 0,
    targetPath,
    buildScript,
    buildCommand: buildScript
      ? formatRunScriptCommand(pm, buildScript)
      : activeFramework === "static-web"
        ? null
        : null,
    lintScript,
    typecheckScript,
    testScript,
    inferredOutputDir,
    missingPrerequisites: missing
  };
}

interface ParsedGradleMetadata {
  readonly applicationId: string | null;
  readonly versionName: string | null;
  readonly versionCode: number | null;
  readonly signingConfigured: boolean;
}

/**
 * Extracts `applicationId`, `versionCode`, `versionName`, and `signingConfigs` presence
 * from Android `build.gradle` or `build.gradle.kts` files in read-only mode.
 */
export function parseAndroidGradleMetadata(rootDir: string): ParsedGradleMetadata {
  const candidateFiles = [
    path.join(rootDir, "app", "build.gradle.kts"),
    path.join(rootDir, "app", "build.gradle"),
    path.join(rootDir, "android", "app", "build.gradle.kts"),
    path.join(rootDir, "android", "app", "build.gradle"),
    path.join(rootDir, "build.gradle.kts"),
    path.join(rootDir, "build.gradle")
  ];

  for (const filePath of candidateFiles) {
    if (!safeFileExists(filePath)) {
      continue;
    }
    const readRes = safeReadTextFile(filePath);
    if (!readRes.ok || !readRes.content) {
      continue;
    }

    const content = readRes.content;
    const appIdMatch = /applicationId\s*[=(]?\s*["']([^"']+)["']/m.exec(content);
    const versionNameMatch = /versionName\s*[=(]?\s*["']([^"']+)["']/m.exec(content);
    const versionCodeMatch = /versionCode\s*[=(]?\s*(\d+)/m.exec(content);
    const signingConfigured = /signingConfigs\s*\{/m.test(content);

    if (appIdMatch || versionNameMatch || versionCodeMatch || signingConfigured) {
      return {
        applicationId: appIdMatch?.[1] ?? null,
        versionName: versionNameMatch?.[1] ?? null,
        versionCode: versionCodeMatch?.[1] ? Number.parseInt(versionCodeMatch[1], 10) : null,
        signingConfigured
      };
    }
  }

  return {
    applicationId: null,
    versionName: null,
    versionCode: null,
    signingConfigured: false
  };
}

/**
 * Evaluates Pipeline B (Android Production Release) readiness.
 */
export function evaluateAndroidReadiness(
  rootDir: string,
  frameworks: readonly FrameworkName[],
  pkg: PackageJsonSummary,
  deployments: ExistingDeploymentConfigs,
  expoMetadata: {
    readonly appName: string | null;
    readonly androidPackage: string | null;
    readonly version: string | null;
    readonly versionCode: number | null;
  },
  subprojects: readonly WorkspaceSubprojectInfo[]
): AndroidReleaseReadiness {
  const frameworkSet = new Set(frameworks);
  const mobileSubproject = subprojects.find(
    (s) =>
      s.primaryFramework === "expo" ||
      s.primaryFramework === "react-native" ||
      s.primaryFramework === "android-gradle"
  );

  const isExpo =
    frameworkSet.has("expo") ||
    deployments.expoEas.detected ||
    mobileSubproject?.primaryFramework === "expo";
  const isGradle =
    frameworkSet.has("android-gradle") ||
    frameworkSet.has("react-native") ||
    deployments.androidGradle.detected ||
    mobileSubproject?.primaryFramework === "android-gradle" ||
    mobileSubproject?.primaryFramework === "react-native";

  if (!isExpo && !isGradle) {
    return {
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
    };
  }

  const targetPath = mobileSubproject ? mobileSubproject.relativePath : ".";
  const targetAbsDir = path.resolve(rootDir, targetPath);
  const gradleMeta = parseAndroidGradleMetadata(targetAbsDir);

  if (isExpo) {
    const missing: string[] = [];
    const appId = expoMetadata.androidPackage ?? gradleMeta.applicationId;
    const versionName = expoMetadata.version ?? pkg.version ?? gradleMeta.versionName ?? null;
    const versionCode = expoMetadata.versionCode ?? gradleMeta.versionCode;

    if (!appId) {
      missing.push("Missing Android package identifier (`expo.android.package` in app.json)");
    }
    if (!versionName) {
      missing.push("Missing semantic version (`expo.version` in app.json)");
    }
    if (!deployments.expoEas.hasEasJson) {
      missing.push("Missing `eas.json` build configuration");
    } else if (!deployments.expoEas.profiles.includes("production")) {
      missing.push("Missing `production` build profile in `eas.json`");
    }

    return {
      applicable: true,
      ready: missing.length === 0,
      targetPath,
      providerType: "eas",
      appName: expoMetadata.appName ?? pkg.name ?? null,
      applicationId: appId,
      versionName,
      versionCode,
      signingConfigured: deployments.expoEas.hasEasJson,
      missingPrerequisites: missing
    };
  }

  // Native Android / Gradle or bare React Native
  const missing: string[] = [];
  if (!gradleMeta.applicationId) {
    missing.push("Missing `applicationId` in Android build.gradle / build.gradle.kts");
  }
  if (!gradleMeta.versionName) {
    missing.push("Missing `versionName` in Android build.gradle / build.gradle.kts");
  }
  if (gradleMeta.versionCode === null) {
    missing.push("Missing `versionCode` in Android build.gradle / build.gradle.kts");
  }
  if (!deployments.androidGradle.hasGradleWrapper) {
    missing.push("Missing Gradle wrapper (`gradlew` / `gradlew.bat`)");
  }
  if (!gradleMeta.signingConfigured) {
    missing.push("Release `signingConfigs` block not detected in Android Gradle configuration");
  }

  return {
    applicable: true,
    ready: missing.length === 0,
    targetPath,
    providerType: "gradle",
    appName: pkg.name ?? null,
    applicationId: gradleMeta.applicationId,
    versionName: gradleMeta.versionName,
    versionCode: gradleMeta.versionCode,
    signingConfigured: gradleMeta.signingConfigured,
    missingPrerequisites: missing
  };
}

