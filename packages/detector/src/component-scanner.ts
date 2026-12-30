import fs from "node:fs";
import path from "node:path";
import type {
  ComponentRole,
  DetectedProjectComponent,
  DetectionEvidence,
  SupportedComponentFramework
} from "@launchflow/core";
import {
  IGNORED_DIRECTORIES,
  safeDirectoryExists,
  safeFileExists,
  safeReadJsonFile,
  safeReadTextFile
} from "./file-scanner.js";
import {
  hasAndroidGradleFiles
} from "./framework-language-detector.js";
import {
  discoverWorkspaceDirectories,
  inspectPackageJson,
  parsePnpmWorkspaceGlobs
} from "./package-manager-detector.js";
import {
  inspectGoManifest,
  inspectJavaManifest,
  inspectPythonManifest
} from "./polyglot-manifest-detector.js";

export interface DiscoverComponentsOptions {
  readonly maxScanDepth?: number;
  readonly maxVisitedEntries?: number;
}

/**
 * Normalizes relative path to forward slashes across all platforms.
 */
export function normalizeRelativePath(relPath: string): string {
  const normalized = relPath.split(path.sep).join("/").replace(/^\.\//, "");
  return normalized === "" ? "." : normalized;
}

/**
 * Discovers all software components (applications, backend services, workers, libraries)
 * in a workspace or monorepo in a strictly read-only, bounded manner.
 */
export function discoverComponents(
  rootDir: string,
  options: DiscoverComponentsOptions = {}
): readonly DetectedProjectComponent[] {
  const resolvedRoot = path.resolve(rootDir);
  if (!safeDirectoryExists(resolvedRoot)) {
    return [];
  }

  const candidateDirs = findCandidateComponentDirectories(resolvedRoot);
  const components: DetectedProjectComponent[] = [];
  const registeredIds = new Set<string>();

  for (const dirPath of candidateDirs) {
    const relPath = normalizeRelativePath(path.relative(resolvedRoot, dirPath));
    const comp = inspectComponentAtDirectory(resolvedRoot, dirPath, relPath);
    if (comp && !registeredIds.has(comp.id)) {
      registeredIds.add(comp.id);
      components.push(comp);
    }
  }

  // Sort components deterministically: root first, then alphabetically by relativePath
  components.sort((a, b) => {
    if (a.relativePath === ".") return -1;
    if (b.relativePath === ".") return 1;
    return a.relativePath.localeCompare(b.relativePath);
  });

  return components;
}

/**
 * Finds candidate directories in the workspace that may represent software components.
 */
function findCandidateComponentDirectories(rootDir: string): readonly string[] {
  const candidates = new Set<string>();

  // 1. Root directory is always a candidate
  candidates.add(rootDir);

  // 2. Discover from workspace configurations (pnpm-workspace.yaml, package.json workspaces)
  const rootPkg = inspectPackageJson(rootDir);
  const pnpmGlobs = parsePnpmWorkspaceGlobs(rootDir);
  const declaredGlobs = Array.from(
    new Set([...pnpmGlobs, ...rootPkg.workspacesPatterns])
  );

  if (declaredGlobs.length > 0) {
    const workspaceDirs = discoverWorkspaceDirectories(rootDir, declaredGlobs);
    for (const d of workspaceDirs) {
      candidates.add(d);
    }
  }

  // 3. Inspect standard multi-component directories if they exist (even if not in pnpm-workspace)
  const standardComponentRoots = ["apps", "services", "packages", "workers", "modules"];
  for (const parentName of standardComponentRoots) {
    const parentDir = path.join(rootDir, parentName);
    if (safeDirectoryExists(parentDir)) {
      try {
        const entries = fs.readdirSync(parentDir, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          if (entry.isDirectory() && !IGNORED_DIRECTORIES.has(entry.name) && !entry.name.startsWith(".")) {
            candidates.add(path.join(parentDir, entry.name));
          }
        }
      } catch {
        // Safe fail-closed
      }
    }
  }

  return Array.from(candidates);
}

/**
 * Inspects a single directory to determine if it is a valid project component.
 */
function inspectComponentAtDirectory(
  rootDir: string,
  dirPath: string,
  relPath: string
): DetectedProjectComponent | null {
  const isRoot = relPath === ".";
  const componentId = isRoot ? "root" : relPath;
  const folderName = isRoot ? path.basename(dirPath) || "root" : path.basename(dirPath);

  // Check available manifests
  const pkgManifest = inspectPackageJson(dirPath);
  const pyManifest = inspectPythonManifest(dirPath);
  const javaManifest = inspectJavaManifest(dirPath);
  const goManifest = inspectGoManifest(dirPath);
  const hasIndexHtml = safeFileExists(path.join(dirPath, "index.html"));
  const hasFlutterPubspec = safeFileExists(path.join(dirPath, "pubspec.yaml"));
  const hasAndroid = hasAndroidGradleFiles(dirPath);

  // If this directory has zero manifests and is not root with index.html, it's not a component
  const hasAnyManifest =
    pkgManifest.summary.exists ||
    pyManifest.hasPythonManifest ||
    javaManifest.hasJavaManifest ||
    goManifest.hasGoManifest ||
    hasFlutterPubspec ||
    (hasAndroid && (isRoot || !safeFileExists(path.join(path.dirname(dirPath), "build.gradle")))) ||
    hasIndexHtml;

  if (!hasAnyManifest) {
    return null;
  }

  // Avoid treating android/ or android/app/ as a standalone component if it's part of a React Native/Expo project
  if (
    !isRoot &&
    (relPath.startsWith("android/") || relPath === "android") &&
    (safeFileExists(path.join(rootDir, "package.json")) ||
      safeFileExists(path.join(rootDir, "app.json")))
  ) {
    const parentPkg = inspectPackageJson(rootDir);
    const parentDeps = new Set([
      ...parentPkg.summary.dependencies,
      ...parentPkg.summary.devDependencies
    ]);
    if (parentDeps.has("react-native") || parentDeps.has("expo")) {
      return null;
    }
  }

  // Extract raw package.json for version reading if exists
  let rawPackageJson: Record<string, unknown> | null = null;
  if (pkgManifest.summary.exists) {
    const jsonRes = safeReadJsonFile<Record<string, unknown>>(
      path.join(dirPath, "package.json")
    );
    if (jsonRes.valid && jsonRes.data) {
      rawPackageJson = jsonRes.data;
    }
  }

  // Determine Primary Technology & Framework
  let role: ComponentRole = "library";
  let framework: SupportedComponentFramework = "unknown";
  let frameworkVersion: string | null = null;
  let runtime: "nodejs" | "python" | "java" | "go" | "dart" | "static" | "unknown" =
    "unknown";
  let runtimeVersion: string | null = null;
  let buildScript: string | null = null;
  let testScript: string | null = null;
  let outputDir: string | null = null;
  const matchedFiles: string[] = [];
  const matchedDependencies: string[] = [];
  let rationale = "";

  // 1. Python Inspection
  if (pyManifest.hasPythonManifest) {
    runtime = "python";
    runtimeVersion = pyManifest.pythonVersion;
    matchedFiles.push(...pyManifest.sourceFiles);

    const pyDeps = new Set(pyManifest.dependencies);
    if (pyDeps.has("fastapi")) {
      framework = "fastapi";
      role = relPath.includes("worker") ? "worker" : "backend";
      frameworkVersion = pyManifest.dependencyVersions["fastapi"] ?? null;
      matchedDependencies.push("fastapi");
      rationale = `Detected FastAPI backend via ${pyManifest.sourceFiles.join(", ")}`;
    } else if (pyDeps.has("django") || safeFileExists(path.join(dirPath, "manage.py"))) {
      framework = "django";
      role = "backend";
      frameworkVersion = pyManifest.dependencyVersions["django"] ?? null;
      matchedDependencies.push("django");
      if (safeFileExists(path.join(dirPath, "manage.py"))) {
        matchedFiles.push("manage.py");
      }
      rationale = `Detected Django application via ${pyManifest.sourceFiles.join(", ")}`;
    } else if (pyDeps.has("flask")) {
      framework = "flask";
      role = relPath.includes("worker") ? "worker" : "backend";
      frameworkVersion = pyManifest.dependencyVersions["flask"] ?? null;
      matchedDependencies.push("flask");
      rationale = `Detected Flask service via ${pyManifest.sourceFiles.join(", ")}`;
    } else {
      framework = "unknown";
      role = relPath.includes("worker") ? "worker" : "backend";
      rationale = `Detected Python project via ${pyManifest.sourceFiles.join(", ")}`;
    }

    if (safeFileExists(path.join(dirPath, "pytest.ini")) || pyDeps.has("pytest")) {
      testScript = "pytest";
    }
  }

  // 2. Java / Kotlin Inspection
  else if (javaManifest.hasJavaManifest) {
    runtime = "java";
    runtimeVersion = javaManifest.javaVersion;
    matchedFiles.push(...javaManifest.sourceFiles);

    if (javaManifest.isSpringBoot) {
      framework = "spring-boot";
      role = "backend";
      frameworkVersion = javaManifest.springBootVersion;
      matchedDependencies.push("org.springframework.boot");
      rationale = `Detected Spring Boot service via ${javaManifest.sourceFiles.join(", ")}`;
      outputDir = safeFileExists(path.join(dirPath, "pom.xml"))
        ? "target"
        : "build/libs";
      buildScript = safeFileExists(path.join(dirPath, "pom.xml"))
        ? "mvn clean package"
        : "./gradlew build";
    } else if (hasAndroid) {
      framework = "android-gradle";
      role = "mobile";
      rationale = `Detected Native Android Gradle project via ${javaManifest.sourceFiles.join(", ")}`;
      buildScript = "./gradlew assembleRelease";
      outputDir = "app/build/outputs/apk";
    } else {
      framework = "unknown";
      role = relPath.includes("service") ? "backend" : "library";
      rationale = `Detected Java/Kotlin project via ${javaManifest.sourceFiles.join(", ")}`;
    }
  }

  // 3. Go Inspection
  else if (goManifest.hasGoManifest) {
    runtime = "go";
    runtimeVersion = goManifest.goVersion;
    matchedFiles.push(...goManifest.sourceFiles);
    framework = "go-service";
    role = relPath.includes("worker") ? "worker" : "backend";

    const goDeps = goManifest.dependencies;
    if (goDeps.some((d) => d.includes("gin-gonic/gin"))) {
      matchedDependencies.push("gin-gonic/gin");
      frameworkVersion = goManifest.dependencyVersions["github.com/gin-gonic/gin"] ?? null;
      rationale = "Detected Go service using Gin framework via go.mod";
    } else if (goDeps.some((d) => d.includes("gofiber/fiber"))) {
      matchedDependencies.push("gofiber/fiber");
      frameworkVersion = goManifest.dependencyVersions["github.com/gofiber/fiber"] ?? null;
      rationale = "Detected Go service using Fiber framework via go.mod";
    } else if (goDeps.some((d) => d.includes("labstack/echo"))) {
      matchedDependencies.push("labstack/echo");
      frameworkVersion = goManifest.dependencyVersions["github.com/labstack/echo"] ?? null;
      rationale = "Detected Go service using Echo framework via go.mod";
    } else {
      rationale = "Detected Go service via go.mod";
    }
    buildScript = "go build";
    testScript = "go test ./...";
  }

  // 4. Flutter / Dart Inspection
  else if (hasFlutterPubspec) {
    runtime = "dart";
    framework = "flutter";
    role = "mobile";
    matchedFiles.push("pubspec.yaml");
    rationale = "Detected Flutter mobile project via pubspec.yaml";
    buildScript = "flutter build";
    testScript = "flutter test";
  }

  // 5. JavaScript / TypeScript Inspection
  else if (pkgManifest.summary.exists) {
    runtime = "nodejs";
    matchedFiles.push("package.json");

    if (rawPackageJson && typeof rawPackageJson["engines"] === "object") {
      const engines = rawPackageJson["engines"] as Record<string, unknown>;
      if (typeof engines["node"] === "string") {
        runtimeVersion = engines["node"];
      }
    }

    const allDeps = new Set([
      ...pkgManifest.summary.dependencies,
      ...pkgManifest.summary.devDependencies
    ]);

    // Check script keys
    if (typeof pkgManifest.summary.scripts["build"] === "string") {
      buildScript = "build";
    }
    if (typeof pkgManifest.summary.scripts["test"] === "string") {
      testScript = "test";
    }

    const getVersion = (depName: string): string | null => {
      if (!rawPackageJson) return null;
      const deps = (rawPackageJson["dependencies"] ?? {}) as Record<string, unknown>;
      const devDeps = (rawPackageJson["devDependencies"] ?? {}) as Record<string, unknown>;
      const v = deps[depName] ?? devDeps[depName];
      return typeof v === "string" ? v : null;
    };

    // Framework Priority Matching
    const isSharedLibDir = relPath.startsWith("packages/") || relPath.startsWith("libs/");

    if (allDeps.has("expo") || safeFileExists(path.join(dirPath, "app.json"))) {
      framework = "expo";
      role = "mobile";
      frameworkVersion = getVersion("expo");
      matchedDependencies.push("expo");
      rationale = "Detected Expo mobile project in package.json/app.json";
    } else if (allDeps.has("react-native")) {
      framework = "react-native";
      role = "mobile";
      frameworkVersion = getVersion("react-native");
      matchedDependencies.push("react-native");
      rationale = "Detected React Native mobile project in package.json";
    } else if (allDeps.has("electron")) {
      framework = "electron";
      role = "desktop";
      frameworkVersion = getVersion("electron");
      matchedDependencies.push("electron");
      rationale = "Detected Electron desktop application in package.json";
    } else if (
      allDeps.has("next") ||
      safeFileExists(path.join(dirPath, "next.config.js")) ||
      safeFileExists(path.join(dirPath, "next.config.mjs")) ||
      safeFileExists(path.join(dirPath, "next.config.ts"))
    ) {
      framework = "nextjs";
      role = "frontend";
      frameworkVersion = getVersion("next");
      matchedDependencies.push("next");
      outputDir = ".next";
      rationale = "Detected Next.js application in package.json/next.config";
    } else if (
      allDeps.has("nuxt") ||
      safeFileExists(path.join(dirPath, "nuxt.config.js")) ||
      safeFileExists(path.join(dirPath, "nuxt.config.ts"))
    ) {
      framework = "nuxt";
      role = "frontend";
      frameworkVersion = getVersion("nuxt");
      matchedDependencies.push("nuxt");
      outputDir = ".output";
      rationale = "Detected Nuxt application in package.json/nuxt.config";
    } else if (
      allDeps.has("@sveltejs/kit") ||
      safeFileExists(path.join(dirPath, "svelte.config.js"))
    ) {
      framework = "sveltekit";
      role = "frontend";
      frameworkVersion = getVersion("@sveltejs/kit");
      matchedDependencies.push("@sveltejs/kit");
      outputDir = ".svelte-kit";
      rationale = "Detected SvelteKit application in package.json/svelte.config";
    } else if (allDeps.has("svelte")) {
      framework = "svelte";
      role = isSharedLibDir ? "library" : "frontend";
      frameworkVersion = getVersion("svelte");
      matchedDependencies.push("svelte");
      outputDir = "dist";
      rationale = isSharedLibDir
        ? "Detected Svelte component library in package.json"
        : "Detected Svelte application in package.json";
    } else if (
      allDeps.has("@angular/core") ||
      safeFileExists(path.join(dirPath, "angular.json"))
    ) {
      framework = "angular";
      role = "frontend";
      frameworkVersion = getVersion("@angular/core");
      matchedDependencies.push("@angular/core");
      outputDir = "dist";
      rationale = "Detected Angular application in package.json/angular.json";
    } else if (
      allDeps.has("astro") ||
      safeFileExists(path.join(dirPath, "astro.config.mjs")) ||
      safeFileExists(path.join(dirPath, "astro.config.ts"))
    ) {
      framework = "astro";
      role = "frontend";
      frameworkVersion = getVersion("astro");
      matchedDependencies.push("astro");
      outputDir = "dist";
      rationale = "Detected Astro application in package.json/astro.config";
    } else if (allDeps.has("vue")) {
      framework = "vue";
      role = isSharedLibDir ? "library" : "frontend";
      frameworkVersion = getVersion("vue");
      matchedDependencies.push("vue");
      outputDir = "dist";
      rationale = isSharedLibDir
        ? "Detected Vue component library in package.json"
        : "Detected Vue application in package.json";
    } else if (
      (allDeps.has("react") || allDeps.has("react-dom")) &&
      allDeps.has("vite")
    ) {
      framework = "react-vite";
      role = isSharedLibDir ? "library" : "frontend";
      frameworkVersion = getVersion("react");
      matchedDependencies.push("react", "vite");
      outputDir = "dist";
      rationale = isSharedLibDir
        ? "Detected React shared library with Vite tooling in package.json"
        : "Detected React + Vite frontend application in package.json";
    } else if (allDeps.has("vite")) {
      framework = "vite";
      role = isSharedLibDir ? "library" : "frontend";
      frameworkVersion = getVersion("vite");
      matchedDependencies.push("vite");
      outputDir = "dist";
      rationale = "Detected Vite frontend in package.json";
    } else if (allDeps.has("react") || allDeps.has("react-dom")) {
      framework = "react";
      role = isSharedLibDir ? "library" : "frontend";
      frameworkVersion = getVersion("react");
      matchedDependencies.push("react");
      outputDir = "dist";
      rationale = isSharedLibDir
        ? "Detected React shared component library in package.json"
        : "Detected React frontend in package.json";
    } else if (allDeps.has("@nestjs/core")) {
      framework = "nestjs";
      role = "backend";
      frameworkVersion = getVersion("@nestjs/core");
      matchedDependencies.push("@nestjs/core");
      outputDir = "dist";
      rationale = "Detected NestJS backend API in package.json";
    } else if (allDeps.has("express")) {
      framework = "express";
      role = relPath.includes("worker") ? "worker" : "backend";
      frameworkVersion = getVersion("express");
      matchedDependencies.push("express");
      rationale = "Detected Express backend API in package.json";
    } else if (allDeps.has("fastify")) {
      framework = "fastify";
      role = relPath.includes("worker") ? "worker" : "backend";
      frameworkVersion = getVersion("fastify");
      matchedDependencies.push("fastify");
      rationale = "Detected Fastify backend API in package.json";
    } else {
      // Generic Node.js or Workspace Package
      if (relPath.startsWith("packages/") || relPath.startsWith("libs/")) {
        framework = "library";
        role = "library";
        rationale = "Detected workspace shared library in package.json";
      } else if (relPath.startsWith("tools/") || relPath.startsWith("scripts/")) {
        framework = "library";
        role = "tooling";
        rationale = "Detected workspace tooling package in package.json";
      } else if (relPath.startsWith("workers/")) {
        framework = "nodejs";
        role = "worker";
        rationale = "Detected Node.js worker service in package.json";
      } else if (relPath.startsWith("services/") || relPath.startsWith("api/")) {
        framework = "nodejs";
        role = "backend";
        rationale = "Detected Node.js backend service in package.json";
      } else {
        framework = "nodejs";
        role = isRoot ? "backend" : "library";
        rationale = "Detected Node.js package in package.json";
      }
    }
  }

  // 6. Static HTML Web fallback
  else if (hasIndexHtml) {
    runtime = "static";
    framework = "static-web";
    role = "frontend";
    outputDir = ".";
    matchedFiles.push("index.html");
    rationale = "Detected static web application via index.html";
  }

  // Name resolution
  let name = folderName;
  if (pkgManifest.summary.name) {
    name = pkgManifest.summary.name;
  } else if (pyManifest.name) {
    name = pyManifest.name;
  } else if (javaManifest.name) {
    name = javaManifest.name;
  } else if (goManifest.moduleName) {
    name = goManifest.moduleName;
  }

  const evidence: DetectionEvidence = {
    confidence: framework !== "unknown" ? "high" : "medium",
    rationale,
    matchedFiles,
    ...(matchedDependencies.length > 0 ? { matchedDependencies } : {})
  };

  return {
    id: componentId,
    name,
    relativePath: relPath,
    role,
    framework,
    frameworkVersion,
    runtime,
    runtimeVersion,
    buildScript,
    testScript,
    outputDir,
    evidence
  };
}
