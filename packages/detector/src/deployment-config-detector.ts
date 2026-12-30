import fs from "node:fs";
import path from "node:path";
import type { ExistingDeploymentConfigs, ProjectAnalysisWarning } from "@launchflow/core";
import { safeDirectoryExists, safeFileExists, safeReadJsonFile } from "./file-scanner.js";

export interface DeploymentDetectionOutcome {
  readonly configs: ExistingDeploymentConfigs;
  readonly hasExpoAppConfig: boolean;
  readonly expoMetadata: {
    readonly appName: string | null;
    readonly androidPackage: string | null;
    readonly version: string | null;
    readonly versionCode: number | null;
  };
  readonly warnings: readonly ProjectAnalysisWarning[];
}

interface RawAppJson {
  expo?: {
    name?: unknown;
    version?: unknown;
    android?: {
      package?: unknown;
      versionCode?: unknown;
    };
  };
  name?: unknown;
}

interface RawEasJson {
  build?: Record<string, unknown>;
}

/**
 * Inspects a directory for existing Vercel, Netlify, Render, Railway, GitHub Actions,
 * Expo/EAS, and Android Gradle configurations in read-only mode.
 */
export function detectDeploymentConfigs(rootDir: string): DeploymentDetectionOutcome {
  const warnings: ProjectAnalysisWarning[] = [];

  // 1. Vercel
  const vercelFiles: string[] = [];
  if (safeFileExists(path.join(rootDir, "vercel.json"))) {
    vercelFiles.push("vercel.json");
  }
  if (safeFileExists(path.join(rootDir, ".vercel", "project.json"))) {
    vercelFiles.push(".vercel/project.json");
  }

  // 2. Netlify
  const netlifyFiles: string[] = [];
  if (safeFileExists(path.join(rootDir, "netlify.toml"))) {
    netlifyFiles.push("netlify.toml");
  }
  if (safeFileExists(path.join(rootDir, "public", "_redirects"))) {
    netlifyFiles.push("public/_redirects");
  } else if (safeFileExists(path.join(rootDir, "_redirects"))) {
    netlifyFiles.push("_redirects");
  }

  // 3. Render
  const renderFiles: string[] = [];
  if (safeFileExists(path.join(rootDir, "render.yaml"))) {
    renderFiles.push("render.yaml");
  }
  if (safeFileExists(path.join(rootDir, "render.yml"))) {
    renderFiles.push("render.yml");
  }

  // 4. Railway
  const railwayFiles: string[] = [];
  if (safeFileExists(path.join(rootDir, "railway.json"))) {
    railwayFiles.push("railway.json");
  }
  if (safeFileExists(path.join(rootDir, "railway.toml"))) {
    railwayFiles.push("railway.toml");
  }

  // 5. GitHub Actions
  const workflowFiles: string[] = [];
  const workflowsDir = path.join(rootDir, ".github", "workflows");
  if (safeDirectoryExists(workflowsDir)) {
    try {
      const entries = fs.readdirSync(workflowsDir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.isFile() && /\.(yml|yaml)$/i.test(entry.name)) {
          workflowFiles.push(`.github/workflows/${entry.name}`);
        }
      }
    } catch {
      // Ignore unreadable directory
    }
  }

  // 6. Expo / EAS
  const expoFiles: string[] = [];
  const easProfiles: string[] = [];
  let hasExpoAppConfig = false;
  let appName: string | null = null;
  let androidPackage: string | null;
  androidPackage = null;
  let expoVersion: string | null = null;
  let expoVersionCode: number | null = null;

  const appJsonPath = path.join(rootDir, "app.json");
  if (safeFileExists(appJsonPath)) {
    const appJsonRes = safeReadJsonFile<RawAppJson>(appJsonPath);
    if (!appJsonRes.readable) {
      warnings.push({
        code: "FILE_READ_PERMISSION_DENIED",
        message: `Could not read app.json (${appJsonRes.error ?? "permission denied"}).`,
        suggestion: "Verify read permissions for app.json."
      });
    } else if (!appJsonRes.valid) {
      warnings.push({
        code: "MALFORMED_APP_JSON",
        message: `Found app.json, but it could not be parsed as valid JSON (${appJsonRes.error ?? "syntax error"}).`,
        suggestion: "Fix JSON syntax in app.json before configuring Expo/Android builds."
      });
    } else if (appJsonRes.data) {
      if (appJsonRes.data.expo && typeof appJsonRes.data.expo === "object") {
        hasExpoAppConfig = true;
        expoFiles.push("app.json");
        const expoObj = appJsonRes.data.expo;
        if (typeof expoObj.name === "string") {
          appName = expoObj.name;
        }
        if (typeof expoObj.version === "string") {
          expoVersion = expoObj.version;
        }
        if (expoObj.android && typeof expoObj.android === "object") {
          if (typeof expoObj.android.package === "string") {
            androidPackage = expoObj.android.package;
          }
          if (typeof expoObj.android.versionCode === "number") {
            expoVersionCode = expoObj.android.versionCode;
          }
        }
      } else if (typeof appJsonRes.data.name === "string") {
        appName = appJsonRes.data.name;
      }
    }
  }

  for (const altConfig of ["app.config.ts", "app.config.js", "app.config.mjs"]) {
    if (safeFileExists(path.join(rootDir, altConfig))) {
      hasExpoAppConfig = true;
      expoFiles.push(altConfig);
    }
  }

  const easJsonPath = path.join(rootDir, "eas.json");
  const hasEasJson = safeFileExists(easJsonPath);
  if (hasEasJson) {
    expoFiles.push("eas.json");
    const easRes = safeReadJsonFile<RawEasJson>(easJsonPath);
    if (!easRes.readable) {
      warnings.push({
        code: "FILE_READ_PERMISSION_DENIED",
        message: `Could not read eas.json (${easRes.error ?? "permission denied"}).`,
        suggestion: "Verify read permissions for eas.json."
      });
    } else if (!easRes.valid) {
      warnings.push({
        code: "MALFORMED_EAS_JSON",
        message: `Found eas.json, but it contains invalid JSON (${easRes.error ?? "syntax error"}).`,
        suggestion: "Fix JSON syntax in eas.json."
      });
    } else if (easRes.data?.build && typeof easRes.data.build === "object") {
      easProfiles.push(...Object.keys(easRes.data.build).sort());
    }
  }

  // 7. Android Gradle
  const gradleCandidates = [
    "build.gradle",
    "build.gradle.kts",
    "settings.gradle",
    "settings.gradle.kts",
    "app/build.gradle",
    "app/build.gradle.kts",
    "android/build.gradle",
    "android/build.gradle.kts",
    "android/app/build.gradle",
    "android/app/build.gradle.kts"
  ];
  const gradleFiles = gradleCandidates.filter((rel) => safeFileExists(path.join(rootDir, rel)));
  const hasGradleWrapper =
    safeFileExists(path.join(rootDir, "gradlew")) ||
    safeFileExists(path.join(rootDir, "gradlew.bat")) ||
    safeFileExists(path.join(rootDir, "android", "gradlew")) ||
    safeFileExists(path.join(rootDir, "android", "gradlew.bat"));

  if (hasGradleWrapper) {
    if (safeFileExists(path.join(rootDir, "gradlew"))) {
      gradleFiles.push("gradlew");
    } else if (safeFileExists(path.join(rootDir, "android", "gradlew"))) {
      gradleFiles.push("android/gradlew");
    }
  }

  return {
    configs: {
      vercel: { detected: vercelFiles.length > 0, files: vercelFiles },
      netlify: { detected: netlifyFiles.length > 0, files: netlifyFiles },
      render: { detected: renderFiles.length > 0, files: renderFiles },
      railway: { detected: railwayFiles.length > 0, files: railwayFiles },
      githubActions: { detected: workflowFiles.length > 0, workflowFiles },
      expoEas: {
        detected: expoFiles.length > 0,
        files: expoFiles,
        hasEasJson,
        profiles: easProfiles
      },
      androidGradle: {
        detected: gradleFiles.length > 0,
        files: gradleFiles,
        hasGradleWrapper
      }
    },
    hasExpoAppConfig,
    expoMetadata: {
      appName,
      androidPackage,
      version: expoVersion,
      versionCode: expoVersionCode
    },
    warnings
  };
}
