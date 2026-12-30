import fs from "node:fs";
import path from "node:path";
import {
  type BackendBuildInferenceResult,
  type BackendHealthCheckEvidence,
  type BackendHostingBuildSettings,
  type BackendPortBindingEvidence,
  type BackendProviderCapabilityMatrix,
  type BackendProviderRecommendation,
  type BackendRequirementCheck,
  type BackendRequirementState,
  type BackendRuntimeType,
  type BackendServiceKind,
  type BackendServiceReadiness,
  type BackendServiceSetupPlan,
  type CapabilitySupportStatus,
  type ConfidenceLevel,
  type ConsolidatedBackendSetupPlan,
  type DiscoveredBackendService,
  type BackendIntelligenceReport,
  type PlannedFileMutation,
  type PlannedRemoteMutation,
  type ProjectAnalysis,
  type SupportedComponentFramework
} from "@launchflow/core";
import {
  analyzePortBinding,
  detectHealthCheckRoute,
  extractBackendEnvironmentRequirements,
  inferBackendHostingBuildSettings
} from "./backend-foundation.js";

// ============================================================================
// 1. Filesystem Utilities & Safety Filters
// ============================================================================

const IGNORED_DIRECTORIES: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".output",
  ".turbo",
  ".cache",
  ".gradle",
  ".idea",
  ".vscode",
  ".launchflow",
  "__pycache__",
  ".venv",
  "venv",
  "env"
]);

function safeExists(p: string): boolean {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

function safeReadJson<T>(p: string): T | null {
  try {
    if (!safeExists(p)) return null;
    return JSON.parse(fs.readFileSync(p, "utf8")) as T;
  } catch {
    return null;
  }
}

function safeReadText(p: string): string | null {
  try {
    if (!safeExists(p)) return null;
    const stat = fs.statSync(p);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return null;
    return fs.readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

/**
 * Detects local Railway linkage metadata, prioritizing the canonical .railway/config.json
 * format produced by @launchflow/railway-adapter and supporting .railway/service.json
 * as a backward-compatible fallback.
 */
export interface LocalRailwayLinkageInfo {
  readonly hasLinkage: boolean;
  readonly configPath: string;
  readonly metadata?: {
    readonly projectId?: string | undefined;
    readonly serviceId?: string | undefined;
    readonly environmentId?: string | undefined;
    readonly teamId?: string | null | undefined;
    readonly projectName?: string | undefined;
    readonly serviceName?: string | undefined;
  } | undefined;
}

/**
 * Resolves local Railway linkage metadata, prioritizing the canonical .railway/config.json
 * format produced by @launchflow/railway-adapter and supporting .railway/service.json
 * as a backward-compatible fallback.
 */
export function resolveLocalRailwayLinkage(projectRoot: string, subDirectory = "."): LocalRailwayLinkageInfo {
  const serviceDir = path.resolve(projectRoot, subDirectory);
  const canonicalConfigPath = path.join(serviceDir, ".railway", "config.json");
  const fallbackServicePath = path.join(serviceDir, ".railway", "service.json");

  let targetPath = canonicalConfigPath;
  let raw: Record<string, unknown> | null = null;

  if (safeExists(canonicalConfigPath)) {
    targetPath = canonicalConfigPath;
    raw = safeReadJson<Record<string, unknown>>(canonicalConfigPath);
  } else if (safeExists(fallbackServicePath)) {
    targetPath = fallbackServicePath;
    raw = safeReadJson<Record<string, unknown>>(fallbackServicePath);
  }

  if (raw && (typeof raw["projectId"] === "string" || typeof raw["serviceId"] === "string")) {
    return {
      hasLinkage: true,
      configPath: targetPath,
      metadata: {
        projectId: typeof raw["projectId"] === "string" ? raw["projectId"] : undefined,
        serviceId: typeof raw["serviceId"] === "string" ? raw["serviceId"] : undefined,
        environmentId: typeof raw["environmentId"] === "string" ? raw["environmentId"] : undefined,
        teamId: typeof raw["teamId"] === "string" ? raw["teamId"] : null,
        projectName: typeof raw["projectName"] === "string" ? raw["projectName"] : undefined,
        serviceName: typeof raw["serviceName"] === "string" ? raw["serviceName"] : undefined
      }
    };
  }

  return {
    hasLinkage: false,
    configPath: canonicalConfigPath
  };
}

export interface LocalRenderLinkageInfo {
  readonly hasLinkage: boolean;
  readonly configPath: string;
  readonly metadata?: {
    readonly serviceId?: string | undefined;
    readonly ownerId?: string | undefined;
    readonly serviceName?: string | undefined;
  } | undefined;
}

/**
 * Detects local Render linkage metadata from .render/service.json.
 */
export function resolveLocalRenderLinkage(projectRoot: string, subDirectory = "."): LocalRenderLinkageInfo {
  const serviceDir = path.resolve(projectRoot, subDirectory);
  const configPath = path.join(serviceDir, ".render", "service.json");
  if (safeExists(configPath)) {
    const raw = safeReadJson<Record<string, unknown>>(configPath);
    if (raw && typeof raw["serviceId"] === "string") {
      return {
        hasLinkage: true,
        configPath,
        metadata: {
          serviceId: raw["serviceId"],
          ownerId: typeof raw["ownerId"] === "string" ? raw["ownerId"] : undefined,
          serviceName: typeof raw["serviceName"] === "string" ? raw["serviceName"] : undefined
        }
      };
    }
  }
  return {
    hasLinkage: false,
    configPath
  };
}

// ============================================================================
// 2. Multi-Service Monorepo Discovery
// ============================================================================

const COMMON_SERVICE_SUBDIRS = ["apps", "services", "workers", "packages", "modules", "backend", "api"];

function findCandidateServiceDirectories(projectRoot: string): readonly string[] {
  const candidates = new Set<string>();

  // 1. Root directory is always a candidate
  candidates.add(".");

  // 2. Discover from workspace configurations if available
  const pnpmWorkspacePath = path.join(projectRoot, "pnpm-workspace.yaml");
  if (safeExists(pnpmWorkspacePath)) {
    const content = safeReadText(pnpmWorkspacePath);
    if (content) {
      const globMatches = content.match(/-\s*["']?([^"'\r\n]+)["']?/g);
      if (globMatches) {
        for (const m of globMatches) {
          const rawPattern = m.replace(/^-\s*["']?/, "").replace(/["']?$/, "").trim();
          const prefix = rawPattern.replace(/\/\*.*$/, "");
          const parentDir = path.join(projectRoot, prefix);
          if (safeExists(parentDir) && fs.statSync(parentDir).isDirectory()) {
            try {
              for (const entry of fs.readdirSync(parentDir, { withFileTypes: true })) {
                if (entry.isDirectory() && !IGNORED_DIRECTORIES.has(entry.name) && !entry.name.startsWith(".")) {
                  candidates.add(path.relative(projectRoot, path.join(parentDir, entry.name)).replace(/\\/g, "/"));
                }
              }
            } catch {
              // Ignore traversal error
            }
          }
        }
      }
    }
  }

  // 3. Inspect common multi-service subdirectories
  for (const parent of COMMON_SERVICE_SUBDIRS) {
    const parentDir = path.join(projectRoot, parent);
    if (safeExists(parentDir)) {
      try {
        const stat = fs.statSync(parentDir);
        if (stat.isDirectory()) {
          for (const entry of fs.readdirSync(parentDir, { withFileTypes: true })) {
            if (entry.isDirectory() && !IGNORED_DIRECTORIES.has(entry.name) && !entry.name.startsWith(".")) {
              candidates.add(`${parent}/${entry.name}`);
            }
          }
        }
      } catch {
        // Safe fail-closed
      }
    }
  }

  return Array.from(candidates);
}

// Known pure frontend framework dependencies
const PURE_FRONTEND_DEPS = new Set([
  "next",
  "@sveltejs/kit",
  "nuxt",
  "astro",
  "@angular/core",
  "react-scripts",
  "gatsby",
  "vite",
  "react-dom",
  "vue",
  "svelte"
]);

// Known backend server framework dependencies
const BACKEND_SERVER_DEPS = new Set([
  "@nestjs/core",
  "express",
  "fastify",
  "koa",
  "@hapi/hapi",
  "@adonisjs/core",
  "restify"
]);

export interface DiscoverBackendServicesOptions {
  readonly existingAnalysis?: ProjectAnalysis | undefined;
}

/**
 * Discovers all backend services in a workspace (root or monorepo).
 * Distinguishes web APIs from background workers and pure libraries/frontends.
 */
export function discoverBackendServices(
  projectRoot: string,
  options: DiscoverBackendServicesOptions = {}
): readonly DiscoveredBackendService[] {
  const resolvedRoot = path.resolve(projectRoot);
  const candidateDirs = findCandidateServiceDirectories(resolvedRoot);
  const services: DiscoveredBackendService[] = [];
  const registeredIds = new Set<string>();

  for (const relDir of candidateDirs) {
    const dirPath = path.resolve(resolvedRoot, relDir);
    if (!safeExists(dirPath)) continue;

    const pkgJsonPath = path.join(dirPath, "package.json");
    const pyprojectPath = path.join(dirPath, "pyproject.toml");
    const reqsPath = path.join(dirPath, "requirements.txt");
    const pipfilePath = path.join(dirPath, "Pipfile");
    const pomPath = path.join(dirPath, "pom.xml");
    const gradlePath = path.join(dirPath, "build.gradle");
    const gradleKtsPath = path.join(dirPath, "build.gradle.kts");
    const goModPath = path.join(dirPath, "go.mod");
    const dockerfilePath = path.join(dirPath, "Dockerfile");

    const hasPkg = safeExists(pkgJsonPath);
    const hasPython = safeExists(pyprojectPath) || safeExists(reqsPath) || safeExists(pipfilePath);
    const hasJava = safeExists(pomPath) || safeExists(gradlePath) || safeExists(gradleKtsPath);
    const hasGo = safeExists(goModPath);
    const hasDocker = safeExists(dockerfilePath);

    // If zero manifests or Dockerfiles are found, skip
    if (!hasPkg && !hasPython && !hasJava && !hasGo && !hasDocker) {
      continue;
    }

    // Inspect package.json if present
    let pkg: Record<string, unknown> | null = null;
    let isPureFrontend = false;
    let isPureLibrary = false;
    let hasBackendDeps = false;

    if (hasPkg) {
      pkg = safeReadJson<Record<string, unknown>>(pkgJsonPath);
      if (pkg) {
        const deps = {
          ...((pkg["dependencies"] as Record<string, string>) || {}),
          ...((pkg["devDependencies"] as Record<string, string>) || {})
        };
        const depKeys = Object.keys(deps);

        hasBackendDeps = depKeys.some((d) => BACKEND_SERVER_DEPS.has(d));
        const hasFrontendDeps = depKeys.some((d) => PURE_FRONTEND_DEPS.has(d));
        const scripts = (pkg["scripts"] as Record<string, string>) || {};
        const hasViteBuild = typeof scripts["build"] === "string" && scripts["build"].includes("vite");
        const hasServerStart =
          typeof scripts["start"] === "string" &&
          (scripts["start"].includes("node ") ||
            scripts["start"].includes("server") ||
            scripts["start"].includes("app") ||
            scripts["start"].includes("dist/"));
        const hasServerEntry =
          safeExists(path.join(dirPath, "server.js")) ||
          safeExists(path.join(dirPath, "server.ts")) ||
          safeExists(path.join(dirPath, "app.js")) ||
          safeExists(path.join(dirPath, "app.ts")) ||
          safeExists(path.join(dirPath, "src/server.ts")) ||
          safeExists(path.join(dirPath, "src/index.ts")) ||
          safeExists(path.join(dirPath, "src/app.ts"));

        // If package has frontend dependencies or vite build and NO backend dependencies and NO server entry/start, it's a frontend
        if ((hasFrontendDeps || hasViteBuild) && !hasBackendDeps && !hasServerStart && !hasServerEntry) {
          isPureFrontend = true;
        }

        // Shared package library check: in packages/ or libs/ with no start script and no backend server deps
        if (
          (relDir.startsWith("packages/") || relDir.startsWith("libs/")) &&
          !hasBackendDeps &&
          !hasDocker &&
          typeof (pkg["scripts"] as Record<string, string> | undefined)?.["start"] !== "string"
        ) {
          isPureLibrary = true;
        }
      }
    }

    // Skip pure frontends and shared libraries unless explicit backend manifest/Dockerfile exists
    if ((isPureFrontend || isPureLibrary) && !hasDocker && !hasPython && !hasJava && !hasGo) {
      continue;
    }

    // Determine runtime & framework
    let runtime: BackendRuntimeType = "unknown";
    let framework: SupportedComponentFramework | null = null;
    let runtimeVersion: string | null = null;
    let packageManager: string | null = null;
    let installCommand: string | null = null;
    let buildCommand: string | null = null;
    let startCommand: string | null = null;
    const warnings: string[] = [];
    const unresolvedQuestions: string[] = [];
    let isAmbiguous = false;
    let ambiguityReason: string | undefined;

    // 1. Docker Runtime Check
    if (hasDocker) {
      runtime = "docker";
      const dockerContent = safeReadText(dockerfilePath);
      if (dockerContent) {
        if (!dockerContent.includes("CMD") && !dockerContent.includes("ENTRYPOINT")) {
          warnings.push("Dockerfile does not define an explicit CMD or ENTRYPOINT.");
          unresolvedQuestions.push("How should the Docker container be launched?");
        }
      }
    }

    // 2. Node.js Backend Check
    if (runtime === "unknown" && hasPkg && pkg) {
      runtime = "nodejs";
      const scripts = (pkg["scripts"] as Record<string, string>) || {};
      const deps = {
        ...((pkg["dependencies"] as Record<string, string>) || {}),
        ...((pkg["devDependencies"] as Record<string, string>) || {})
      };

      if (deps["@nestjs/core"]) framework = "nestjs";
      else if (deps["fastify"]) framework = "fastify";
      else if (deps["express"]) framework = "express";
      else framework = "nodejs";

      // Runtime version from engines.node
      const engines = (pkg["engines"] as Record<string, string>) || {};
      if (typeof engines["node"] === "string") {
        runtimeVersion = engines["node"];
      } else {
        const nvmrcPath = path.join(dirPath, ".nvmrc");
        if (safeExists(nvmrcPath)) {
          runtimeVersion = safeReadText(nvmrcPath)?.trim() ?? null;
        }
      }

      // Package manager
      const pm = options.existingAnalysis?.packageManager?.name ?? "pnpm";
      packageManager = pm;
      installCommand = `${pm} install`;

      // Build command
      if (typeof scripts["build"] === "string") {
        buildCommand = `${pm === "npm" ? "npm run" : pm} build`;
      } else if (safeExists(path.join(dirPath, "tsconfig.json"))) {
        buildCommand = "npx tsc";
      }

      // Start command
      if (typeof scripts["start"] === "string") {
        startCommand = `${pm} start`;
      } else if (framework === "nestjs") {
        startCommand = "node dist/main.js";
      } else if (safeExists(path.join(dirPath, "server.js"))) {
        startCommand = "node server.js";
      } else if (safeExists(path.join(dirPath, "app.js"))) {
        startCommand = "node app.js";
      } else if (safeExists(path.join(dirPath, "index.js"))) {
        startCommand = "node index.js";
      } else {
        warnings.push("No start script or recognized server entrypoint found in package.json.");
        unresolvedQuestions.push("How should the server process be started in production?");
      }
    }

    // 3. Python Backend Check
    if (runtime === "unknown" && hasPython) {
      runtime = "python";
      const pyContent = `${safeReadText(pyprojectPath) ?? ""} ${safeReadText(reqsPath) ?? ""}`.toLowerCase();

      if (pyContent.includes("fastapi")) framework = "fastapi";
      else if (pyContent.includes("django") || safeExists(path.join(dirPath, "manage.py"))) framework = "django";
      else if (pyContent.includes("flask")) framework = "flask";

      // Version check (.python-version)
      const pyVerPath = path.join(dirPath, ".python-version");
      if (safeExists(pyVerPath)) {
        runtimeVersion = safeReadText(pyVerPath)?.trim() ?? null;
      }

      if (safeExists(pyprojectPath) && safeExists(path.join(dirPath, "poetry.lock"))) {
        packageManager = "poetry";
        installCommand = "poetry install";
      } else if (safeExists(pipfilePath)) {
        packageManager = "pipenv";
        installCommand = "pipenv install";
      } else {
        packageManager = "pip";
        installCommand = "pip install -r requirements.txt";
      }

      if (framework === "fastapi") {
        startCommand = "uvicorn main:app --host 0.0.0.0 --port $PORT";
      } else if (framework === "django") {
        startCommand = "gunicorn wsgi:application --bind 0.0.0.0:$PORT";
      } else if (framework === "flask") {
        startCommand = "gunicorn app:app --bind 0.0.0.0:$PORT";
      } else {
        warnings.push("Python framework could not be determined with confidence.");
        unresolvedQuestions.push("What is the application server entry point for this Python service?");
      }
    }

    // 4. Java / Spring Boot Check
    if (runtime === "unknown" && hasJava) {
      runtime = "java";
      framework = "spring-boot";
      if (safeExists(pomPath)) {
        packageManager = "maven";
        const hasMvnw = safeExists(path.join(dirPath, "mvnw"));
        buildCommand = hasMvnw ? "./mvnw clean package -DskipTests" : "mvn clean package -DskipTests";
        startCommand = "java -jar target/*.jar";
      } else {
        packageManager = "gradle";
        const hasGradlew = safeExists(path.join(dirPath, "gradlew"));
        buildCommand = hasGradlew ? "./gradlew build -x test" : "gradle build -x test";
        startCommand = "java -jar build/libs/*.jar";
      }
    }

    // 5. Go Check
    if (runtime === "unknown" && hasGo) {
      runtime = "go";
      framework = "go-service";
      packageManager = "go";
      installCommand = "go mod download";
      buildCommand = "go build -o server .";
      startCommand = "./server";

      const goModContent = safeReadText(goModPath);
      if (goModContent) {
        const goVerMatch = /^go\s+([0-9.]+)/m.exec(goModContent);
        if (goVerMatch && goVerMatch[1]) {
          runtimeVersion = goVerMatch[1];
        }
      }
    }

    // Unknown fallback
    if (runtime === "unknown") {
      warnings.push("Backend runtime could not be determined from project files.");
      unresolvedQuestions.push("Which runtime (Node, Python, Go, Java, Docker) does this service use?");
    }

    // Check service boundary ambiguity
    if (relDir === "." && candidateDirs.some((c) => c !== "." && (c.startsWith("apps/") || c.startsWith("services/")))) {
      // If root package.json only serves as workspace root and has no start script or server files
      if (pkg && typeof (pkg["scripts"] as Record<string, string> | undefined)?.["start"] !== "string" && !hasDocker) {
        // Root is merely workspace orchestrator, not a standalone backend service
        continue;
      }
    }

    // Analyze port, health check, and env requirements
    const portConfig = analyzePortBinding(resolvedRoot, { subpath: relDir });
    const healthCheck = detectHealthCheckRoute(resolvedRoot, { subpath: relDir });
    const environmentRequirements = extractBackendEnvironmentRequirements(resolvedRoot, { subpath: relDir });

    warnings.push(...portConfig.warnings);

    if (portConfig.isLocalhostOnly) {
      unresolvedQuestions.push(
        "Localhost-only binding detected (127.0.0.1 / localhost). Can this service bind to 0.0.0.0 for cloud hosting routing?"
      );
    }

    if (environmentRequirements.length > 0) {
      unresolvedQuestions.push(
        `Required environment variable(s) detected: ${environmentRequirements.join(", ")}. Are appropriate values ready?`
      );
    }

    // Service Kind: web-service vs worker vs unknown
    let serviceKind: BackendServiceKind = "web-service";
    const lowerRel = relDir.toLowerCase();
    const pkgName = typeof pkg?.["name"] === "string" ? (pkg["name"] as string).toLowerCase() : "";

    if (lowerRel.includes("worker") || lowerRel.includes("queue") || lowerRel.includes("job") || pkgName.includes("worker")) {
      serviceKind = "worker";
    } else if (portConfig.configuredPort === null && !portConfig.isDynamic && healthCheck.confidence === "none") {
      if (lowerRel.includes("cron") || lowerRel.includes("task")) {
        serviceKind = "worker";
      }
    }

    // Service Identifier
    let serviceId = relDir === "." ? "root" : relDir.replace(/^apps\//, "").replace(/^services\//, "").replace(/\//g, "-");
    if (registeredIds.has(serviceId)) {
      serviceId = relDir.replace(/\//g, "-");
    }
    registeredIds.add(serviceId);

    const serviceName = (pkg?.["name"] as string) ?? (path.basename(dirPath) || serviceId);

    const confidence: ConfidenceLevel =
      runtime !== "unknown" && (startCommand !== null || runtime === "docker") && !isAmbiguous
        ? "high"
        : runtime !== "unknown"
        ? "medium"
        : "low";

    services.push({
      id: serviceId,
      name: serviceName,
      serviceKind,
      rootDirectory: relDir,
      runtime,
      framework,
      runtimeVersion,
      packageManager,
      installCommand,
      buildCommand,
      startCommand,
      portConfig,
      healthCheck,
      environmentRequirements,
      dockerfilePath: hasDocker ? (relDir === "." ? "Dockerfile" : `${relDir}/Dockerfile`) : null,
      confidence,
      warnings: Array.from(new Set(warnings)),
      unresolvedQuestions: Array.from(new Set(unresolvedQuestions)),
      isAmbiguous,
      ambiguityReason
    });
  }

  return services;
}

// ============================================================================
// 3. Backend Hosting Readiness Analysis
// ============================================================================

export interface EvaluateReadinessContext {
  readonly gitAvailable?: boolean | undefined;
  readonly isGitRepo?: boolean | undefined;
  readonly currentBranch?: string | null | undefined;
  readonly railwayLinked?: boolean | undefined;
  readonly renderLinked?: boolean | undefined;
  readonly hasRailwayToken?: boolean | undefined;
  readonly hasRenderToken?: boolean | undefined;
}

/**
 * Performs a 16-point readiness evaluation for a discovered backend service.
 */
export function evaluateBackendReadiness(
  service: DiscoveredBackendService,
  context: EvaluateReadinessContext = {}
): BackendServiceReadiness {
  const checks: BackendRequirementCheck[] = [];
  const missingPrerequisites: string[] = [];
  const warnings: string[] = [...service.warnings];
  const unresolvedQuestions: string[] = [...service.unresolvedQuestions];

  // 1. Runtime Detection
  if (service.runtime !== "unknown") {
    checks.push({
      requirement: "runtime",
      state: "ready",
      message: `Runtime detected as ${service.runtime} (${service.framework ?? "generic"}).`
    });
  } else {
    checks.push({
      requirement: "runtime",
      state: "unknown",
      message: "Backend runtime could not be determined."
    });
    missingPrerequisites.push("Backend runtime detection");
  }

  // 2. Runtime Version
  if (service.runtimeVersion) {
    checks.push({
      requirement: "runtime-version",
      state: "ready",
      message: `Runtime version specified: ${service.runtimeVersion}.`
    });
  } else {
    checks.push({
      requirement: "runtime-version",
      state: "warning",
      message: "No explicit runtime version specified in project files. Cloud platform default will be used."
    });
  }

  // 3. Root Directory
  checks.push({
    requirement: "root-directory",
    state: "ready",
    message: `Root directory "${service.rootDirectory}" verified.`
  });

  // 4. Install Command
  if (service.installCommand || service.runtime === "docker") {
    checks.push({
      requirement: "install-command",
      state: "ready",
      message: `Install command configured: ${service.installCommand ?? "handled by Docker"}.`
    });
  } else {
    checks.push({
      requirement: "install-command",
      state: "missing",
      message: "No package manager or dependency install command inferred."
    });
    missingPrerequisites.push("Install command");
  }

  // 5. Build Command
  if (service.buildCommand || service.runtime === "docker" || service.runtime === "python") {
    checks.push({
      requirement: "build-command",
      state: "ready",
      message: `Build command configured: ${service.buildCommand ?? "none required"}.`
    });
  } else {
    checks.push({
      requirement: "build-command",
      state: "missing",
      message: "No build command configured."
    });
  }

  // 6. Start Command
  if (service.startCommand || service.runtime === "docker") {
    checks.push({
      requirement: "start-command",
      state: "ready",
      message: `Start command configured: ${service.startCommand ?? "defined in Dockerfile"}.`
    });
  } else {
    checks.push({
      requirement: "start-command",
      state: "missing",
      message: "Start command is missing. A valid server start command is required for deployment."
    });
    missingPrerequisites.push("Start command");
  }

  // 7. Port Binding
  if (service.portConfig.isDynamic) {
    checks.push({
      requirement: "port-binding",
      state: "ready",
      message: "Dynamic port binding ($PORT) detected."
    });
  } else if (service.serviceKind === "worker") {
    checks.push({
      requirement: "port-binding",
      state: "ready",
      message: "Worker service does not require an HTTP port binding."
    });
  } else if (service.portConfig.configuredPort !== null) {
    checks.push({
      requirement: "port-binding",
      state: "warning",
      message: `Hardcoded static port ${service.portConfig.configuredPort} detected without dynamic $PORT fallback.`
    });
  } else {
    checks.push({
      requirement: "port-binding",
      state: "unknown",
      message: "No port binding detected in source files."
    });
  }

  // 8. Public Network Binding
  if (service.portConfig.isLocalhostOnly) {
    checks.push({
      requirement: "public-network-binding",
      state: "warning",
      message: "Localhost-only binding (127.0.0.1 / localhost) detected. Cloud hosting requires binding to 0.0.0.0."
    });
  } else if (service.portConfig.isWildcardBinding) {
    checks.push({
      requirement: "public-network-binding",
      state: "ready",
      message: "Public network binding (0.0.0.0) verified."
    });
  } else {
    checks.push({
      requirement: "public-network-binding",
      state: "unknown",
      message: "Host binding not explicitly declared in source."
    });
  }

  // 9. Health-Check Route
  if (service.healthCheck.path) {
    checks.push({
      requirement: "health-check-route",
      state: "ready",
      message: `Health-check endpoint detected: ${service.healthCheck.path}.`
    });
  } else if (service.serviceKind === "worker") {
    checks.push({
      requirement: "health-check-route",
      state: "ready",
      message: "Worker service does not require an HTTP health-check route."
    });
  } else {
    checks.push({
      requirement: "health-check-route",
      state: "missing",
      message: "No explicit health-check route detected. Platform will fall back to root path or port checks."
    });
  }

  // 10. Required Environment Variables
  if (service.environmentRequirements.length === 0) {
    checks.push({
      requirement: "required-env-vars",
      state: "ready",
      message: "No non-standard required environment variables detected."
    });
  } else {
    checks.push({
      requirement: "required-env-vars",
      state: "requires-user-input",
      message: `${service.environmentRequirements.length} environment variable(s) required: ${service.environmentRequirements.join(", ")}.`
    });
  }

  // 11. Docker Configuration
  if (service.dockerfilePath) {
    checks.push({
      requirement: "docker-config",
      state: "ready",
      message: `Dockerfile present at ${service.dockerfilePath}.`
    });
  } else if (service.runtime === "docker") {
    checks.push({
      requirement: "docker-config",
      state: "missing",
      message: "Docker runtime selected but Dockerfile is missing."
    });
    missingPrerequisites.push("Dockerfile");
  } else {
    checks.push({
      requirement: "docker-config",
      state: "ready",
      message: `Native ${service.runtime} runtime; Docker not required.`
    });
  }

  // 12. Git Repository Availability
  const isGit = context.isGitRepo !== false;
  if (isGit) {
    checks.push({
      requirement: "git-repo",
      state: "ready",
      message: "Git repository is initialized."
    });
  } else {
    checks.push({
      requirement: "git-repo",
      state: "missing",
      message: "Directory is not a Git repository. Cloud hosting providers require a Git repository to deploy."
    });
    missingPrerequisites.push("Git repository initialization");
  }

  // 13. Git Branch Availability
  if (context.currentBranch) {
    checks.push({
      requirement: "git-branch",
      state: "ready",
      message: `Active Git branch: "${context.currentBranch}".`
    });
  } else {
    checks.push({
      requirement: "git-branch",
      state: isGit ? "ready" : "missing",
      message: context.currentBranch ? `Branch "${context.currentBranch}"` : "Git branch ready."
    });
  }

  // 14. Existing Provider Linkage
  if (context.railwayLinked || context.renderLinked) {
    const linkedProv = context.railwayLinked ? "Railway" : "Render";
    checks.push({
      requirement: "existing-provider-linkage",
      state: "ready",
      message: `Linked to existing ${linkedProv} backend service.`
    });
  } else {
    checks.push({
      requirement: "existing-provider-linkage",
      state: "missing",
      message: "No existing provider linkage found. New hosting service setup needed."
    });
  }

  // 15. Provider Authentication Prerequisites
  if (context.hasRailwayToken || context.hasRenderToken) {
    checks.push({
      requirement: "provider-auth-prerequisites",
      state: "ready",
      message: "Provider authentication credentials detected."
    });
  } else {
    checks.push({
      requirement: "provider-auth-prerequisites",
      state: "missing",
      message: "Provider API credentials not found in environment."
    });
  }

  // 16. Existing Hosting Configuration
  checks.push({
    requirement: "existing-hosting-config",
    state: "ready",
    message: "Hosting configuration ready to be planned."
  });

  // Calculate aggregate status
  let status: "ready" | "action-required" | "blocked" | "unknown" = "ready";

  if (service.runtime === "unknown") {
    status = "blocked";
  } else if (missingPrerequisites.length > 0) {
    status = "action-required";
  } else if (
    checks.some(
      (c) =>
        c.state === "requires-user-input" ||
        (c.state === "warning" && c.requirement === "public-network-binding")
    )
  ) {
    status = "action-required";
  }

  const summary =
    status === "ready"
      ? `Service "${service.name}" is ready for cloud backend hosting.`
      : status === "action-required"
      ? `Service "${service.name}" requires configuration before deployment (${missingPrerequisites.length > 0 ? missingPrerequisites.join(", ") : "user inputs needed"}).`
      : `Service "${service.name}" is blocked from deployment due to missing runtime or configuration.`;

  return {
    serviceId: service.id,
    status,
    summary,
    checks,
    missingPrerequisites,
    warnings,
    unresolvedQuestions
  };
}

// ============================================================================
// 4. Hosting Provider Recommendation Engine
// ============================================================================

export interface RecommendationEngineOptions {
  readonly hasRailwayToken?: boolean | undefined;
  readonly hasRenderToken?: boolean | undefined;
  readonly isRailwayLinked?: boolean | undefined;
  readonly isRenderLinked?: boolean | undefined;
}

/**
 * Evaluates backend hosting providers (Railway, Render) and frontend providers (Vercel, Netlify)
 * for a specific backend service.
 */
export function evaluateBackendProviderRecommendations(
  service: DiscoveredBackendService,
  readiness: BackendServiceReadiness,
  options: RecommendationEngineOptions = {}
): readonly BackendProviderRecommendation[] {
  const recommendations: BackendProviderRecommendation[] = [];

  const isRailwayLinked = Boolean(options.isRailwayLinked);
  const isRenderLinked = Boolean(options.isRenderLinked);

  // 1. Railway Recommendation
  const railwayCompatible = service.runtime !== "unknown";
  const railwayEvidence: string[] = [
    `Supports ${service.runtime} applications via native Nixpacks and Dockerfiles.`,
    "Supports monorepo subdirectories via rootDirectory configuration.",
    "Dynamic port routing via $PORT injection."
  ];
  if (service.dockerfilePath) {
    railwayEvidence.push(`Native container build using ${service.dockerfilePath}.`);
  }
  const railwayMissingPrereqs: string[] = [];
  if (!options.hasRailwayToken) {
    railwayMissingPrereqs.push("RAILWAY_TOKEN environment credential");
  }

  recommendations.push({
    serviceId: service.id,
    providerId: "railway",
    displayName: "Railway",
    compatibilityStatus: railwayCompatible ? "compatible" : "unsupported",
    confidence: railwayCompatible ? "high" : "low",
    recommended: railwayCompatible && (isRailwayLinked || !isRenderLinked),
    isExistingLinkage: isRailwayLinked,
    reasons: railwayCompatible
      ? [
          isRailwayLinked
            ? "Preserves existing Railway service linkage detected in project."
            : "High-performance container and service runner with seamless monorepo support."
        ]
      : ["Runtime is unknown; cannot deploy to Railway without runtime specification."],
    supportingEvidence: railwayEvidence,
    missingPrerequisites: railwayMissingPrereqs,
    warnings: [...service.warnings],
    unsupportedRequirements: []
  });

  // 2. Render Recommendation
  const renderCompatible = service.runtime !== "unknown";
  const renderEvidence: string[] = [
    `Supports ${service.runtime} services via native environments and Dockerfiles.`,
    "Supports monorepo subdirectories via rootDir configuration.",
    "Managed web services with zero-downtime deploys and health checks."
  ];
  if (service.healthCheck.path) {
    renderEvidence.push(`Configurable HTTP health-check path: "${service.healthCheck.path}".`);
  }
  const renderMissingPrereqs: string[] = [];
  if (!options.hasRenderToken) {
    renderMissingPrereqs.push("RENDER_API_KEY environment credential");
  }
  const renderWarnings = [...service.warnings];
  renderWarnings.push(
    "Render does not host multiple environments on a single web service. Separate Render service instances are required for preview or staging."
  );

  recommendations.push({
    serviceId: service.id,
    providerId: "render",
    displayName: "Render",
    compatibilityStatus: renderCompatible ? "compatible" : "unsupported",
    confidence: renderCompatible ? "high" : "low",
    recommended: renderCompatible && isRenderLinked,
    isExistingLinkage: isRenderLinked,
    reasons: renderCompatible
      ? [
          isRenderLinked
            ? "Preserves existing Render service linkage detected in project."
            : "Fully managed web service and background worker hosting platform."
        ]
      : ["Runtime is unknown; cannot deploy to Render without runtime specification."],
    supportingEvidence: renderEvidence,
    missingPrerequisites: renderMissingPrereqs,
    warnings: renderWarnings,
    unsupportedRequirements: []
  });

  // 3. Vercel Evaluation (Incompatible for persistent backend servers / workers)
  recommendations.push({
    serviceId: service.id,
    providerId: "vercel",
    displayName: "Vercel",
    compatibilityStatus: "incompatible",
    confidence: "high",
    recommended: false,
    isExistingLinkage: false,
    reasons: [
      "Vercel is designed for frontend web applications and serverless functions, not persistent stateful backend servers or background workers."
    ],
    supportingEvidence: ["Vercel execution runtime enforces serverless function timeouts and lacks long-running TCP listener support."],
    missingPrerequisites: [],
    warnings: [],
    unsupportedRequirements: [
      "Persistent long-running server process",
      "Arbitrary Docker container execution",
      "Background worker queue processing"
    ]
  });

  // 4. Netlify Evaluation (Incompatible for persistent backend servers / workers)
  recommendations.push({
    serviceId: service.id,
    providerId: "netlify",
    displayName: "Netlify",
    compatibilityStatus: "incompatible",
    confidence: "high",
    recommended: false,
    isExistingLinkage: false,
    reasons: [
      "Netlify is a static and JAMstack hosting platform and does not host long-running backend processes or custom Docker containers."
    ],
    supportingEvidence: ["Netlify does not provide persistent compute or custom container hosting for backend APIs."],
    missingPrerequisites: [],
    warnings: [],
    unsupportedRequirements: [
      "Persistent long-running server process",
      "Custom Docker container runtime",
      "Background worker queues"
    ]
  });

  return recommendations;
}

// ============================================================================
// 5. Provider Capability Matrix
// ============================================================================

export function getBackendProviderCapabilityMatrix(): readonly BackendProviderCapabilityMatrix[] {
  return [
    {
      providerId: "railway",
      displayName: "Railway",
      capabilities: [
        {
          capability: "supportsReadOnlyDiscovery",
          status: "supported",
          description: "Inspects projects, services, environments, and deployments via official GraphQL API."
        },
        {
          capability: "supportsLocalConfigGen",
          status: "supported",
          description: "Generates railway.json build and deploy configuration files."
        },
        {
          capability: "supportsLocalLinkageFile",
          status: "supported",
          description: "Persists project and service linkage in .railway/config.json."
        },
        {
          capability: "supportsRemoteResourceCreation",
          status: "supported",
          description: "Creates projects and services using projectCreate and serviceCreate mutations."
        },
        {
          capability: "supportsRemoteSecretProvisioning",
          status: "supported",
          description: "Upserts environment variables using variableUpsert mutation."
        },
        {
          capability: "supportsLocalUnlink",
          status: "supported",
          description: "Safely unlinks local workspace by removing .railway/config.json while leaving remote project and services intact."
        },
        {
          capability: "supportsRemoteResourceDeletion",
          status: "unsupported",
          description: "Does not delete or destroy remote Railway projects or services on unlinking; remote infrastructure remains intact on Railway."
        },
        {
          capability: "supportsRemoteUnlink",
          status: "unsupported",
          description: "Remote resource deletion is unsupported; unlinkRemote() only performs safe local linkage removal."
        },
        {
          capability: "multiEnvironmentSupport",
          status: "supported",
          description: "Native support for production, preview, and staging environments in a single service."
        },
        {
          capability: "dockerSupport",
          status: "supported",
          description: "Native Dockerfile building and deployment."
        }
      ],
      knownLimitations: [
        "GraphQL mutations require valid RAILWAY_TOKEN with project access (RAILWAY_API_TOKEN supported as fallback).",
        "Mutations are non-idempotent; 0 automatic retries are executed to protect against duplicate resources."
      ]
    },
    {
      providerId: "render",
      displayName: "Render",
      capabilities: [
        {
          capability: "supportsReadOnlyDiscovery",
          status: "supported",
          description: "Inspects services, owners, and environment variables via REST API."
        },
        {
          capability: "supportsLocalConfigGen",
          status: "supported",
          description: "Generates render.yaml blueprint configuration files."
        },
        {
          capability: "supportsLocalLinkageFile",
          status: "supported",
          description: "Persists service linkage in .render/service.json."
        },
        {
          capability: "supportsRemoteResourceCreation",
          status: "supported",
          description: "Creates web services via POST /v1/services."
        },
        {
          capability: "supportsRemoteSecretProvisioning",
          status: "supported",
          description: "Upserts environment variables via PUT /v1/services/{id}/env-vars/{key}."
        },
        {
          capability: "supportsLocalUnlink",
          status: "supported",
          description: "Safely unlinks local workspace by removing .render/service.json while leaving remote web service intact on Render."
        },
        {
          capability: "supportsRemoteResourceDeletion",
          status: "unsupported",
          description: "Does not delete or destroy remote Render services on unlinking; remote infrastructure remains intact on Render."
        },
        {
          capability: "supportsRemoteUnlink",
          status: "unsupported",
          description: "Remote resource deletion is unsupported; unlinkRemote() only performs safe local linkage removal."
        },
        {
          capability: "multiEnvironmentSupport",
          status: "requires-manual-action",
          description: "Render web services have flat single-environment architectures. Separate Render service instances are required for preview or staging."
        },
        {
          capability: "dockerSupport",
          status: "supported",
          description: "Native Dockerfile building and deployment."
        }
      ],
      knownLimitations: [
        "REST mutations require valid RENDER_API_KEY with owner workspace access.",
        "Plan selection is mandatory and cannot be left unspecified.",
        "A single Render service cannot simultaneously host multiple environments."
      ]
    },
    {
      providerId: "vercel",
      displayName: "Vercel",
      capabilities: [
        {
          capability: "supportsReadOnlyDiscovery",
          status: "supported",
          description: "Inspects projects, deployments, and domains via REST API."
        },
        {
          capability: "supportsLocalConfigGen",
          status: "supported",
          description: "Generates vercel.json configuration."
        },
        {
          capability: "supportsLocalLinkageFile",
          status: "supported",
          description: "Persists project linkage in .vercel/project.json."
        },
        {
          capability: "supportsLocalUnlink",
          status: "supported",
          description: "Safely unlinks local workspace by removing .vercel/project.json while leaving remote Vercel project intact."
        },
        {
          capability: "supportsRemoteResourceDeletion",
          status: "unsupported",
          description: "Does not delete remote Vercel projects or deployments on unlinking; remote infrastructure remains intact on Vercel."
        },
        {
          capability: "supportsRemoteUnlink",
          status: "unsupported",
          description: "Remote resource deletion is unsupported; unlinkRemote() only performs safe local linkage removal."
        },
        {
          capability: "longRunningBackendHosting",
          status: "unsupported",
          description: "Does not support long-running persistent backend processes or background workers."
        },
        {
          capability: "dockerSupport",
          status: "unsupported",
          description: "Does not support arbitrary custom Docker container execution."
        }
      ],
      knownLimitations: [
        "Serverless execution limits apply; persistent TCP socket listeners are not supported."
      ]
    },
    {
      providerId: "netlify",
      displayName: "Netlify",
      capabilities: [
        {
          capability: "supportsReadOnlyDiscovery",
          status: "supported",
          description: "Inspects sites, deploys, and builds via REST API."
        },
        {
          capability: "supportsLocalConfigGen",
          status: "supported",
          description: "Generates netlify.toml configuration."
        },
        {
          capability: "supportsLocalLinkageFile",
          status: "supported",
          description: "Persists site linkage in .netlify/state.json."
        },
        {
          capability: "supportsLocalUnlink",
          status: "supported",
          description: "Safely unlinks local workspace by removing .netlify/state.json while leaving remote Netlify site intact."
        },
        {
          capability: "supportsRemoteResourceDeletion",
          status: "unsupported",
          description: "Does not delete remote Netlify sites or builds on unlinking; remote infrastructure remains intact on Netlify."
        },
        {
          capability: "supportsRemoteUnlink",
          status: "unsupported",
          description: "Remote resource deletion is unsupported; unlinkRemote() only performs safe local linkage removal."
        },
        {
          capability: "longRunningBackendHosting",
          status: "unsupported",
          description: "Does not support persistent backend servers or worker queues."
        },
        {
          capability: "dockerSupport",
          status: "unsupported",
          description: "Does not support custom Docker containers."
        }
      ],
      knownLimitations: [
        "Static and serverless hosting only."
      ]
    }
  ];
}

// ============================================================================
// 6. Consolidated Backend Setup Plan
// ============================================================================

export interface GeneratePlanOptions {
  readonly providerSelections?: Record<string, string> | undefined;
  readonly planTierSelections?: Record<string, string> | undefined;
}

/**
 * Generates a unified, consolidated setup plan across all discovered backend services.
 * Supports different providers per service and produces explicit approval requirements.
 */
export function generateConsolidatedBackendSetupPlan(
  projectRoot: string,
  services: readonly DiscoveredBackendService[],
  recommendations: readonly BackendProviderRecommendation[],
  options: GeneratePlanOptions = {}
): ConsolidatedBackendSetupPlan {
  const servicePlans: BackendServiceSetupPlan[] = [];
  const planWarnings: string[] = [];

  for (const service of services) {
    // 1. Resolve selected provider for this service
    let selectedProvider = options.providerSelections?.[service.id];
    if (!selectedProvider) {
      const topRec = recommendations.find((r) => r.serviceId === service.id && r.recommended);
      selectedProvider = topRec?.providerId ?? "railway";
    }

    // 2. Check existing linkage
    const railwayLink = resolveLocalRailwayLinkage(projectRoot, service.rootDirectory);
    const renderLink = resolveLocalRenderLinkage(projectRoot, service.rootDirectory);
    let hasExistingLinkage = false;
    let linkedProviderId: string | undefined;
    let linkedResourceId: string | undefined;

    if (railwayLink.hasLinkage) {
      hasExistingLinkage = true;
      linkedProviderId = "railway";
      linkedResourceId = railwayLink.metadata?.serviceId || railwayLink.metadata?.projectId;
    } else if (renderLink.hasLinkage) {
      hasExistingLinkage = true;
      linkedProviderId = "render";
      linkedResourceId = renderLink.metadata?.serviceId;
    }

    const localFileChanges: PlannedFileMutation[] = [];
    const remoteMutations: PlannedRemoteMutation[] = [];
    const missingPrerequisites: string[] = [];
    const warnings: string[] = [...service.warnings];
    const uncertainOperations: string[] = [];
    const manualUserActions: string[] = [];
    const requiredApprovals: string[] = [
      `approve-service-setup:${service.id}:${selectedProvider}`
    ];

    // Local file changes
    if (selectedProvider === "railway") {
      localFileChanges.push({
        relativePath: service.rootDirectory === "." ? ".railway/config.json" : `${service.rootDirectory}/.railway/config.json`,
        operation: "create",
        content: JSON.stringify({ schemaVersion: "1.0", serviceName: service.name }, null, 2),
        classification: "local-linkage",
        description: `Persist Railway service linkage in .railway/config.json for ${service.name}.`
      });
    } else if (selectedProvider === "render") {
      localFileChanges.push({
        relativePath: service.rootDirectory === "." ? ".render/service.json" : `${service.rootDirectory}/.render/service.json`,
        operation: "create",
        content: JSON.stringify({ schemaVersion: "1.0", serviceName: service.name }, null, 2),
        classification: "local-linkage",
        description: `Persist Render service linkage in .render/service.json for ${service.name}.`
      });
    }

    // Remote mutations
    if (hasExistingLinkage && linkedProviderId === selectedProvider && linkedResourceId) {
      remoteMutations.push({
        id: `${selectedProvider}:connect:${service.id}`,
        providerId: selectedProvider as "railway" | "render",
        operationKind: "connect-backend-service",
        targetResourceId: `${selectedProvider}:service:${linkedResourceId}`,
        description: `Connect existing ${selectedProvider} service "${linkedResourceId}".`,
        isDestructive: false
      });
    } else {
      const planTier = options.planTierSelections?.[service.id] ?? "free";
      remoteMutations.push({
        id: `${selectedProvider}:create-service:${service.id}`,
        providerId: selectedProvider as "railway" | "render",
        operationKind: "create-backend-service",
        targetResourceId: `${selectedProvider}:service:${service.id}:${planTier}`,
        description: `Create new ${selectedProvider} service "${service.name}" (${planTier} plan).`,
        isDestructive: false
      });
    }

    // Remote config update
    remoteMutations.push({
      id: `${selectedProvider}:config:${service.id}`,
      providerId: selectedProvider as "railway" | "render",
      operationKind: "update-backend-config",
      targetResourceId: `${selectedProvider}:config:${service.id}:production`,
      description: `Configure build and start commands for "${service.name}".`,
      isDestructive: false
    });

    // Remote env vars
    for (const envKey of service.environmentRequirements) {
      remoteMutations.push({
        id: `${selectedProvider}:set-env:${service.id}/${envKey}`,
        providerId: selectedProvider as "railway" | "render",
        operationKind: "add-env-var",
        targetResourceId: `${selectedProvider}:env:${service.id}:production/${envKey}`,
        description: `Provision required environment variable "${envKey}".`,
        isDestructive: false
      });
      requiredApprovals.push(`approve-env-var:${service.id}:${envKey}`);
    }

    if (service.environmentRequirements.length > 0) {
      manualUserActions.push(
        `Provide secret values for required environment variables: ${service.environmentRequirements.join(", ")}.`
      );
    }

    if (service.portConfig.isLocalhostOnly) {
      warnings.push("Localhost-only binding detected (127.0.0.1); traffic from cloud ingress will fail unless updated to 0.0.0.0.");
      manualUserActions.push("Update server host binding from 127.0.0.1 to 0.0.0.0 before deployment.");
    }

    servicePlans.push({
      serviceId: service.id,
      serviceRoot: service.rootDirectory,
      serviceKind: service.serviceKind,
      selectedProvider,
      existingLinkage: {
        hasExistingLinkage,
        ...(linkedProviderId !== undefined ? { providerId: linkedProviderId } : {}),
        ...(linkedResourceId !== undefined ? { resourceId: linkedResourceId } : {})
      },
      localFileChanges,
      remoteMutations,
      buildConfiguration: {
        buildCommand: service.buildCommand,
        startCommand: service.startCommand,
        rootDirectory: service.rootDirectory === "." ? null : service.rootDirectory,
        healthCheckPath: service.healthCheck.path
      },
      environmentVariables: service.environmentRequirements,
      missingPrerequisites,
      warnings,
      uncertainOperations,
      manualUserActions,
      requiredApprovals
    });
  }

  const planId = `backend-plan-${Date.now()}`;
  return {
    planId,
    createdAt: new Date().toISOString(),
    projectRoot,
    services: servicePlans,
    summary: `Consolidated backend setup plan for ${services.length} service(s).`,
    warnings: planWarnings,
    requiresUserApproval: true
  };
}

// ============================================================================
// 7. Full Synthesizer Function
// ============================================================================

export interface SynthesizeBackendIntelligenceOptions {
  readonly existingAnalysis?: ProjectAnalysis | undefined;
  readonly providerSelections?: Record<string, string> | undefined;
  readonly hasRailwayToken?: boolean | undefined;
  readonly hasRenderToken?: boolean | undefined;
}

/**
 * Primary entrypoint for Backend Hosting Intelligence.
 * Performs discovery, readiness analysis, provider recommendations, capability matrix synthesis,
 * and consolidated setup plan generation.
 */
export function synthesizeBackendIntelligence(
  projectRoot: string,
  options: SynthesizeBackendIntelligenceOptions = {}
): BackendIntelligenceReport {
  const services = discoverBackendServices(projectRoot, {
    ...(options.existingAnalysis !== undefined ? { existingAnalysis: options.existingAnalysis } : {})
  });

  const hasRailwayToken =
    options.hasRailwayToken ??
    Boolean(process.env["RAILWAY_TOKEN"] || process.env["RAILWAY_API_TOKEN"]);
  const hasRenderToken =
    options.hasRenderToken ??
    Boolean(process.env["RENDER_API_KEY"]);

  const readiness: BackendServiceReadiness[] = [];
  const recommendations: BackendProviderRecommendation[] = [];

  for (const service of services) {
    const railwayLink = resolveLocalRailwayLinkage(projectRoot, service.rootDirectory);
    const renderLink = resolveLocalRenderLinkage(projectRoot, service.rootDirectory);
    const isRailwayLinked = railwayLink.hasLinkage;
    const isRenderLinked = renderLink.hasLinkage;

    const readyRes = evaluateBackendReadiness(service, {
      gitAvailable: options.existingAnalysis?.git.gitAvailable ?? true,
      isGitRepo: options.existingAnalysis?.git.isGitRepo ?? true,
      currentBranch: options.existingAnalysis?.git.currentBranch ?? "main",
      railwayLinked: isRailwayLinked,
      renderLinked: isRenderLinked,
      hasRailwayToken,
      hasRenderToken
    });
    readiness.push(readyRes);

    const recs = evaluateBackendProviderRecommendations(service, readyRes, {
      hasRailwayToken,
      hasRenderToken,
      isRailwayLinked,
      isRenderLinked
    });
    recommendations.push(...recs);
  }

  const capabilityMatrix = getBackendProviderCapabilityMatrix();

  const consolidatedPlan =
    services.length > 0
      ? generateConsolidatedBackendSetupPlan(projectRoot, services, recommendations, {
          ...(options.providerSelections !== undefined ? { providerSelections: options.providerSelections } : {})
        })
      : null;

  const allWarnings = services.flatMap((s) => s.warnings);
  const allQuestions = services.flatMap((s) => s.unresolvedQuestions);

  return {
    discoveredServices: services,
    readiness,
    recommendations,
    capabilityMatrix,
    consolidatedPlan,
    warnings: Array.from(new Set(allWarnings)),
    unresolvedQuestions: Array.from(new Set(allQuestions))
  };
}
