import path from "node:path";
import type {
  DetectedLanguage,
  FrameworkName,
  PackageJsonSummary,
  ProjectCategory
} from "@launchflow/core";
import { safeDirectoryExists, safeFileExists } from "./file-scanner.js";

/**
 * Deterministic Framework Priority Order (highest to lowest):
 * 1. `expo`             — `expo` dependency or `app.json` with `"expo"` root key
 * 2. `react-native`     — `react-native` dependency (without Expo)
 * 3. `android-gradle`   — Native Android Gradle project (`build.gradle` / `build.gradle.kts` / `android/app/build.gradle`)
 * 4. `nextjs`           — `next` dependency or `next.config.*`
 * 5. `angular`          — `@angular/core` dependency or `angular.json`
 * 6. `astro`            — `astro` dependency or `astro.config.*`
 * 7. `svelte`           — `svelte` / `@sveltejs/kit` dependency or `svelte.config.*`
 * 8. `vue`              — `vue` / `nuxt` dependency
 * 9. `react-vite`       — Both `react` and `vite` dependencies (and not a meta-framework like Next.js)
 * 10. `vite`            — `vite` dependency without React/Vue/Svelte
 * 11. `react`           — `react` dependency without Vite/Next.js/Expo/React-Native
 * 12. `nestjs`          — `@nestjs/core` dependency
 * 13. `express`         — `express` dependency
 * 14. `fastify`         — `fastify` dependency
 * 15. `nodejs`          — Valid `package.json` with Node scripts/dependencies when no frontend/mobile framework matches
 * 16. `static-web`      — `index.html` in root without a JS framework
 * 17. `unknown`         — Fallback when no recognizable project markers exist
 */
export const FRAMEWORK_PRIORITY_ORDER: readonly FrameworkName[] = [
  "expo",
  "react-native",
  "android-gradle",
  "nextjs",
  "angular",
  "astro",
  "svelte",
  "vue",
  "react-vite",
  "vite",
  "react",
  "nestjs",
  "express",
  "fastify",
  "nodejs",
  "static-web",
  "unknown"
];

function hasAnyFile(dirPath: string, filenames: readonly string[]): boolean {
  return filenames.some((name) => safeFileExists(path.join(dirPath, name)));
}

export function hasAndroidGradleFiles(dirPath: string): boolean {
  return (
    hasAnyFile(dirPath, [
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
    ]) || safeDirectoryExists(path.join(dirPath, "android", "app"))
  );
}

/**
 * Detects all applicable frameworks in deterministic priority order.
 * Avoids false positives (e.g., Next.js is classified as `nextjs` primary, never `react-vite`).
 */
export function detectFrameworks(
  dirPath: string,
  pkg: PackageJsonSummary,
  hasExpoAppConfig: boolean
): {
  readonly frameworks: readonly FrameworkName[];
  readonly primaryFramework: FrameworkName;
} {
  const allDeps = new Set<string>([...pkg.dependencies, ...pkg.devDependencies]);
  const detected: FrameworkName[] = [];

  const isExpo = allDeps.has("expo") || hasExpoAppConfig;
  const isReactNative = allDeps.has("react-native");
  const isAndroidGradle = hasAndroidGradleFiles(dirPath);
  const isNext =
    allDeps.has("next") ||
    hasAnyFile(dirPath, ["next.config.js", "next.config.mjs", "next.config.ts", "next.config.cjs"]);
  const isAngular =
    allDeps.has("@angular/core") || safeFileExists(path.join(dirPath, "angular.json"));
  const isAstro =
    allDeps.has("astro") ||
    hasAnyFile(dirPath, ["astro.config.mjs", "astro.config.ts", "astro.config.js"]);
  const isSvelte =
    allDeps.has("svelte") ||
    allDeps.has("@sveltejs/kit") ||
    hasAnyFile(dirPath, ["svelte.config.js", "svelte.config.ts"]);
  const isVue = allDeps.has("vue") || allDeps.has("nuxt");
  const hasVite =
    allDeps.has("vite") ||
    hasAnyFile(dirPath, ["vite.config.ts", "vite.config.js", "vite.config.mjs"]);
  const hasReact = allDeps.has("react") || allDeps.has("react-dom");

  if (isExpo) {
    detected.push("expo");
  }
  if (isReactNative) {
    detected.push("react-native");
  }
  if (isAndroidGradle) {
    detected.push("android-gradle");
  }
  if (isNext) {
    detected.push("nextjs");
  }
  if (isAngular) {
    detected.push("angular");
  }
  if (isAstro) {
    detected.push("astro");
  }
  if (isSvelte) {
    detected.push("svelte");
  }
  if (isVue) {
    detected.push("vue");
  }

  // Only classify as `react-vite` if Next.js / Expo / React Native are NOT the primary meta-framework
  if (hasReact && hasVite && !isNext && !isExpo) {
    detected.push("react-vite");
  } else {
    if (hasVite && !isAstro && !isSvelte && !isVue) {
      detected.push("vite");
    }
    if (hasReact && !isNext && !isExpo && !isReactNative) {
      detected.push("react");
    }
  }

  if (allDeps.has("@nestjs/core")) {
    detected.push("nestjs");
  }
  if (allDeps.has("express")) {
    detected.push("express");
  }
  if (allDeps.has("fastify")) {
    detected.push("fastify");
  }

  if (detected.length === 0) {
    if (pkg.exists && pkg.valid) {
      detected.push("nodejs");
    } else if (safeFileExists(path.join(dirPath, "index.html"))) {
      detected.push("static-web");
    } else {
      detected.push("unknown");
    }
  }

  const primaryFramework = detected[0] ?? "unknown";
  return {
    frameworks: detected,
    primaryFramework
  };
}

/**
 * Detects languages used in a project directory based on dependencies, config files, and scanned extensions.
 */
export function detectLanguages(
  dirPath: string,
  pkg: PackageJsonSummary,
  extensionsFound: ReadonlySet<string>
): {
  readonly languages: readonly DetectedLanguage[];
  readonly primaryLanguage: DetectedLanguage | "unknown";
} {
  const allDeps = new Set<string>([...pkg.dependencies, ...pkg.devDependencies]);
  const languages: DetectedLanguage[] = [];

  const hasTypeScript =
    allDeps.has("typescript") ||
    safeFileExists(path.join(dirPath, "tsconfig.json")) ||
     safeFileExists(path.join(dirPath, "tsconfig.base.json")) ||
    extensionsFound.has(".ts") ||
    extensionsFound.has(".tsx");

  const hasJavaScript =
    pkg.exists ||
    extensionsFound.has(".js") ||
    extensionsFound.has(".jsx") ||
    extensionsFound.has(".mjs") ||
    extensionsFound.has(".cjs");

  const hasKotlin =
    extensionsFound.has(".kt") ||
    extensionsFound.has(".kts") ||
    safeFileExists(path.join(dirPath, "build.gradle.kts")) ||
    safeFileExists(path.join(dirPath, "app", "build.gradle.kts")) ||
    safeFileExists(path.join(dirPath, "android", "app", "build.gradle.kts"));

  const hasJava =
    extensionsFound.has(".java") ||
    safeFileExists(path.join(dirPath, "build.gradle")) ||
    safeFileExists(path.join(dirPath, "app", "build.gradle")) ||
    safeFileExists(path.join(dirPath, "android", "app", "build.gradle"));

  if (hasTypeScript) {
    languages.push("typescript");
  }
  if (hasJavaScript) {
    languages.push("javascript");
  }
  if (hasKotlin) {
    languages.push("kotlin");
  }
  if (hasJava) {
    languages.push("java");
  }

  const primaryLanguage = languages[0] ?? "unknown";
  return {
    languages,
    primaryLanguage
  };
}

/**
 * Classifies a project into a high-level category (`web`, `android`, `fullstack-mobile`, `backend`, `unknown`).
 */
export function classifyProjectCategory(
  frameworks: readonly FrameworkName[]
): Exclude<ProjectCategory, "monorepo"> {
  const set = new Set(frameworks);

  const hasMobile = set.has("expo") || set.has("react-native") || set.has("android-gradle");
  const hasWebFrontend =
    set.has("nextjs") ||
    set.has("react-vite") ||
    set.has("react") ||
    set.has("vue") ||
    set.has("angular") ||
    set.has("svelte") ||
    set.has("astro") ||
    set.has("vite") ||
    set.has("static-web");
  const hasBackend =
    set.has("nestjs") || set.has("express") || set.has("fastify") || set.has("nodejs");

  if (hasMobile && hasWebFrontend) {
    return "fullstack-mobile";
  }
  if (hasMobile) {
    return "android";
  }
  if (hasWebFrontend) {
    return "web";
  }
  if (hasBackend) {
    return "backend";
  }
  return "unknown";
}

