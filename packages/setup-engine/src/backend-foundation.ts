import fs from "node:fs";
import path from "node:path";
import {
  type BackendBuildInferenceResult,
  type BackendHealthCheckEvidence,
  type BackendHostingBuildSettings,
  type BackendPortBindingEvidence,
  type BackendRuntimeType,
  type ProjectAnalysis,
  type SupportedComponentFramework
} from "@launchflow/core";

// ============================================================================
// 1. Filesystem & Scanning Safety Utilities
// ============================================================================

const IGNORED_SCAN_DIRECTORIES: ReadonlySet<string> = new Set([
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

const FORBIDDEN_SECRET_NAMES: readonly RegExp[] = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|jks|keystore|pfx|crt|cer)$/i
];

function isSafeToRead(filename: string): boolean {
  if (filename === ".env.example" || filename === ".env.sample" || filename === ".env.template") {
    return true;
  }
  return !FORBIDDEN_SECRET_NAMES.some((p) => p.test(filename));
}

function safeReadTextFile(filePath: string): string | null {
  const base = path.basename(filePath);
  if (!isSafeToRead(base)) return null;
  try {
    if (!fs.existsSync(filePath)) return null;
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return null; // 2MB limit
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function findSourceFiles(
  dir: string,
  extensions: readonly string[],
  maxDepth = 3,
  currentDepth = 0
): string[] {
  if (currentDepth > maxDepth || !fs.existsSync(dir)) return [];
  const results: string[] = [];

  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!IGNORED_SCAN_DIRECTORIES.has(entry.name)) {
          results.push(
            ...findSourceFiles(path.join(dir, entry.name), extensions, maxDepth, currentDepth + 1)
          );
        }
      } else if (entry.isFile()) {
        if (extensions.some((ext) => entry.name.endsWith(ext)) && isSafeToRead(entry.name)) {
          // Exclude test files from route and port detection
          if (!entry.name.includes(".test.") && !entry.name.includes(".spec.") && !entry.name.includes("__test")) {
            results.push(path.join(dir, entry.name));
          }
        }
      }
    }
  } catch {
    // Ignore directory traversal errors
  }

  return results;
}

// ============================================================================
// 2. Port-Binding Analysis
// ============================================================================

export function analyzePortBinding(
  projectRoot: string,
  options: { readonly subpath?: string | undefined } = {}
): BackendPortBindingEvidence {
  const targetDir = options.subpath ? path.resolve(projectRoot, options.subpath) : projectRoot;
  const evidence: string[] = [];
  const warnings: string[] = [];

  let configuredPort: number | null = null;
  let isDynamic = false;
  let isLocalhostOnly = false;
  let isWildcardBinding = false;

  // 1. Inspect Dockerfile if present
  const dockerfilePath = path.join(targetDir, "Dockerfile");
  const dockerfileContent = safeReadTextFile(dockerfilePath);
  if (dockerfileContent) {
    const exposeMatch = /EXPOSE\s+(\d+)/i.exec(dockerfileContent);
    if (exposeMatch && exposeMatch[1]) {
      const portNum = parseInt(exposeMatch[1], 10);
      if (!Number.isNaN(portNum)) {
        configuredPort = portNum;
        evidence.push(`Dockerfile EXPOSE specifies port ${portNum}`);
      }
    }
    if (dockerfileContent.includes("$PORT") || dockerfileContent.includes("${PORT}")) {
      isDynamic = true;
      evidence.push("Dockerfile references dynamic $PORT variable in ENTRYPOINT/CMD");
    }
  }

  // 2. Inspect application configuration files (Spring Boot application.properties / yml)
  const appProperties = safeReadTextFile(path.join(targetDir, "src/main/resources/application.properties"));
  if (appProperties) {
    const portMatch = /server\.port\s*=\s*(.+)/i.exec(appProperties);
    if (portMatch && portMatch[1]) {
      const val = portMatch[1].trim();
      if (val.includes("${PORT") || val.includes("${port")) {
        isDynamic = true;
        evidence.push("Spring application.properties binds server.port to dynamic ${PORT}");
      } else {
        const portNum = parseInt(val, 10);
        if (!Number.isNaN(portNum)) {
          configuredPort = portNum;
          evidence.push(`Spring application.properties hardcodes server.port=${portNum}`);
        }
      }
    }
    const addrMatch = /server\.address\s*=\s*(.+)/i.exec(appProperties);
    if (addrMatch && addrMatch[1]) {
      const addr = addrMatch[1].trim();
      if (addr === "127.0.0.1" || addr === "localhost") {
        isLocalhostOnly = true;
        evidence.push(`Spring application.properties binds server.address=${addr}`);
      } else if (addr === "0.0.0.0") {
        isWildcardBinding = true;
        evidence.push("Spring application.properties binds server.address=0.0.0.0");
      }
    }
  }

  const appYaml =
    safeReadTextFile(path.join(targetDir, "src/main/resources/application.yml")) ||
    safeReadTextFile(path.join(targetDir, "src/main/resources/application.yaml"));
  if (appYaml) {
    if (/server:\s*[\r\n]+\s*port:\s*["']?\$\{PORT/i.test(appYaml)) {
      isDynamic = true;
      evidence.push("Spring application.yml binds server.port to dynamic ${PORT}");
    }
    if (/server:\s*[\r\n]+(?:\s+.*\n)*\s+address:\s*["']?(?:127\.0\.0\.1|localhost)["']/i.test(appYaml)) {
      isLocalhostOnly = true;
      evidence.push("Spring application.yml binds server.address to localhost");
    }
  }

  // 3. Inspect source files (.ts, .js, .py, .go, .java)
  const sourceFiles = findSourceFiles(targetDir, [".ts", ".js", ".mjs", ".cjs", ".py", ".go", ".java"]);

  for (const file of sourceFiles) {
    const content = safeReadTextFile(file);
    if (!content) continue;
    const relFile = path.relative(projectRoot, file).replace(/\\/g, "/");

    // Dynamic port detection
    if (
      content.includes("process.env.PORT") ||
      content.includes('process.env["PORT"]') ||
      content.includes("process.env['PORT']")
    ) {
      isDynamic = true;
      evidence.push(`Found dynamic port reference (process.env.PORT) in ${relFile}`);
    } else if (
      content.includes('os.environ.get("PORT"') ||
      content.includes("os.environ.get('PORT'") ||
      content.includes('os.getenv("PORT"') ||
      content.includes("os.getenv('PORT'") ||
      content.includes('os.environ["PORT"]') ||
      content.includes("os.environ['PORT']")
    ) {
      isDynamic = true;
      evidence.push(`Found dynamic port reference (os.environ PORT) in ${relFile}`);
    } else if (
      content.includes('System.getenv("PORT")') ||
      content.includes("System.getenv('PORT')")
    ) {
      isDynamic = true;
      evidence.push(`Found dynamic port reference (System.getenv PORT) in ${relFile}`);
    } else if (
      content.includes('os.Getenv("PORT")') ||
      content.includes('os.LookupEnv("PORT")')
    ) {
      isDynamic = true;
      evidence.push(`Found dynamic port reference (os.Getenv PORT) in ${relFile}`);
    }

    // Localhost only detection: 127.0.0.1 or localhost passed as listen host
    // Matches: .listen(3000, "127.0.0.1"), .listen(port, 'localhost'), host="127.0.0.1", --host 127.0.0.1
    if (
      /\.listen\s*\([^)]*["'](?:127\.0\.0\.1|localhost)["']/i.test(content) ||
      /host\s*=\s*["'](?:127\.0\.0\.1|localhost)["']/i.test(content) ||
      /--host\s+(?:127\.0\.0\.1|localhost)/i.test(content) ||
      /ListenAndServe\s*\(\s*["'](?:127\.0\.0\.1|localhost):/i.test(content)
    ) {
      isLocalhostOnly = true;
      evidence.push(`Found localhost-only host binding ("127.0.0.1" / "localhost") in ${relFile}`);
    }

    // Wildcard 0.0.0.0 detection
    if (
      /\.listen\s*\([^)]*["']0\.0\.0\.0["']/i.test(content) ||
      /host\s*=\s*["']0\.0\.0\.0["']/i.test(content) ||
      /--host\s+0\.0\.0\.0/i.test(content) ||
      /ListenAndServe\s*\(\s*["'](?::\d+|0\.0\.0\.0:\d+)["']/i.test(content)
    ) {
      isWildcardBinding = true;
      evidence.push(`Found 0.0.0.0 wildcard binding in ${relFile}`);
    }

    // Static port detection: e.g. .listen(3000), .listen(8080), port = 3000
    if (configuredPort === null) {
      const listenPortMatch = /\.listen\s*\(\s*(\d{2,5})\s*[,)]/.exec(content);
      if (listenPortMatch && listenPortMatch[1]) {
        const portNum = parseInt(listenPortMatch[1], 10);
        if (!Number.isNaN(portNum) && portNum > 0 && portNum < 65536) {
          configuredPort = portNum;
          evidence.push(`Found static port ${portNum} in ${relFile}`);
        }
      }
    }
  }

  // Deduplicate evidence lines
  const uniqueEvidence = Array.from(new Set(evidence));

  // Synthesize warnings based on findings
  if (isLocalhostOnly) {
    warnings.push(
      "Localhost-only binding detected (127.0.0.1 / localhost). " +
      "Cloud backend hosting (Railway, Render) routes public HTTP traffic to containers via dynamic port binding on 0.0.0.0. " +
      "Update application host binding to 0.0.0.0 before deployment."
    );
  }

  if (configuredPort !== null && !isDynamic) {
    warnings.push(
      `Hardcoded static port ${configuredPort} detected without dynamic environment fallback (process.env.PORT / os.environ.get('PORT')). ` +
      "Ensure the server dynamically binds to the port assigned by the cloud platform."
    );
  }

  return {
    configuredPort,
    isDynamic,
    isLocalhostOnly,
    isWildcardBinding,
    evidence: uniqueEvidence,
    warnings
  };
}

// ============================================================================
// 3. Health-Check Route Detection
// ============================================================================

const HEALTH_PATH_PATTERNS: readonly RegExp[] = [
  // Express / Fastify / Koa: app.get("/health", ...) or router.get('/healthz')
  /\.(?:get|all|use)\s*\(\s*["'](\/(?:healthz?|api\/health|ping|livez|readyz))["']/i,
  // NestJS: @Get('/health') or @Get('health')
  /@Get\s*\(\s*["'](\/?(?:healthz?|api\/health|ping|livez|readyz))["']/i,
  // Python FastAPI / Flask / Bottle: @app.get("/health") or @app.route("/health")
  /@(?:app|router)\.(?:get|route)\s*\(\s*["'](\/(?:healthz?|api\/health|ping|livez|readyz))["']/i,
  // Python Django path("health/", ...)
  /path\s*\(\s*["'](healthz?|api\/health|ping|livez|readyz)\/?["']/i,
  // Go Gin / Chi / Echo / standard: r.GET("/health", ...) or http.HandleFunc("/health", ...)
  /\.(?:GET|HandleFunc|Handle)\s*\(\s*["'](\/(?:healthz?|api\/health|ping|livez|readyz))["']/i,
  // Java Spring: @GetMapping("/health") or @RequestMapping("/health")
  /@(?:Get|Request)Mapping\s*\(\s*["'](\/(?:healthz?|actuator\/health|ping))["']/i
];

export function detectHealthCheckRoute(
  projectRoot: string,
  options: { readonly subpath?: string | undefined } = {}
): BackendHealthCheckEvidence {
  const targetDir = options.subpath ? path.resolve(projectRoot, options.subpath) : projectRoot;
  const sourceFiles = findSourceFiles(targetDir, [".ts", ".js", ".mjs", ".cjs", ".py", ".go", ".java", ".kt"]);

  for (const file of sourceFiles) {
    const content = safeReadTextFile(file);
    if (!content) continue;

    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!.trim();
      // Skip pure comment lines to prevent false positives
      if (line.startsWith("//") || line.startsWith("/*") || line.startsWith("*") || line.startsWith("#")) {
        continue;
      }

      for (const pattern of HEALTH_PATH_PATTERNS) {
        const match = pattern.exec(line);
        if (match && match[1]) {
          let matchedPath = match[1].trim();
          if (!matchedPath.startsWith("/")) {
            matchedPath = `/${matchedPath}`;
          }
          // Normalize trailing slash
          if (matchedPath.endsWith("/") && matchedPath.length > 1) {
            matchedPath = matchedPath.slice(0, -1);
          }

          const relFile = path.relative(projectRoot, file).replace(/\\/g, "/");
          return {
            path: matchedPath,
            confidence: "exact",
            evidence: [`Found explicit route handler "${matchedPath}" in ${relFile}:${i + 1}`]
          };
        }
      }
    }
  }

  // Also inspect Spring Boot Actuator in pom.xml or build.gradle
  const pomContent = safeReadTextFile(path.join(targetDir, "pom.xml"));
  if (pomContent && pomContent.includes("spring-boot-starter-actuator")) {
    return {
      path: "/actuator/health",
      confidence: "exact",
      evidence: ["Found Spring Boot Actuator starter dependency in pom.xml (/actuator/health enabled by default)"]
    };
  }

  const gradleContent =
    safeReadTextFile(path.join(targetDir, "build.gradle")) ||
    safeReadTextFile(path.join(targetDir, "build.gradle.kts"));
  if (gradleContent && gradleContent.includes("spring-boot-starter-actuator")) {
    return {
      path: "/actuator/health",
      confidence: "exact",
      evidence: ["Found Spring Boot Actuator starter dependency in build.gradle (/actuator/health enabled by default)"]
    };
  }

  return {
    path: null,
    confidence: "none",
    evidence: []
  };
}

// ============================================================================
// 4. Environment Requirements Extraction
// ============================================================================

const STANDARD_SYSTEM_ENV_VARS: ReadonlySet<string> = new Set([
  "PORT",
  "NODE_ENV",
  "PATH",
  "PWD",
  "HOME",
  "USER",
  "HOSTNAME",
  "SHELL",
  "LANG",
  "TZ",
  "DEBUG"
]);

export function extractBackendEnvironmentRequirements(
  projectRoot: string,
  options: { readonly subpath?: string | undefined } = {}
): readonly string[] {
  const targetDir = options.subpath ? path.resolve(projectRoot, options.subpath) : projectRoot;
  const envKeys = new Set<string>();

  // 1. Inspect .env.example / .env.sample / .env.template (safe templates only)
  for (const templateName of [".env.example", ".env.sample", ".env.template"]) {
    const templateContent = safeReadTextFile(path.join(targetDir, templateName));
    if (templateContent) {
      const lines = templateContent.split(/\r?\n/);
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        const eqIdx = line.indexOf("=");
        const key = (eqIdx >= 0 ? line.substring(0, eqIdx) : line).trim();
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !STANDARD_SYSTEM_ENV_VARS.has(key)) {
          envKeys.add(key);
        }
      }
    }
  }

  // 2. Scan source files for environment variable references
  const sourceFiles = findSourceFiles(targetDir, [".ts", ".js", ".mjs", ".cjs", ".py", ".go", ".java"]);
  for (const file of sourceFiles) {
    const content = safeReadTextFile(file);
    if (!content) continue;

    // Node: process.env.KEY or process.env["KEY"]
    const nodeMatches = content.matchAll(/process\.env(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[["']([A-Za-z_][A-Za-z0-9_]*)["']\])/g);
    for (const m of nodeMatches) {
      const key = m[1] || m[2];
      if (key && !STANDARD_SYSTEM_ENV_VARS.has(key)) {
        envKeys.add(key);
      }
    }

    // Python: os.environ.get("KEY") or os.getenv("KEY") or os.environ["KEY"]
    const pyMatches = content.matchAll(/os\.(?:environ\.get|getenv|environ\[)["']([A-Za-z_][A-Za-z0-9_]*)["']/g);
    for (const m of pyMatches) {
      const key = m[1];
      if (key && !STANDARD_SYSTEM_ENV_VARS.has(key)) {
        envKeys.add(key);
      }
    }

    // Go: os.Getenv("KEY") or os.LookupEnv("KEY")
    const goMatches = content.matchAll(/os\.(?:Getenv|LookupEnv)\(["']([A-Za-z_][A-Za-z0-9_]*)["']/g);
    for (const m of goMatches) {
      const key = m[1];
      if (key && !STANDARD_SYSTEM_ENV_VARS.has(key)) {
        envKeys.add(key);
      }
    }

    // Java: System.getenv("KEY")
    const javaMatches = content.matchAll(/System\.getenv\(["']([A-Za-z_][A-Za-z0-9_]*)["']/g);
    for (const m of javaMatches) {
      const key = m[1];
      if (key && !STANDARD_SYSTEM_ENV_VARS.has(key)) {
        envKeys.add(key);
      }
    }
  }

  return sanitizeBackendEnvRequirements(Array.from(envKeys));
}

export function sanitizeBackendEnvRequirements(envKeys: readonly string[]): readonly string[] {
  const result: string[] = [];
  for (const raw of envKeys) {
    const key = raw.trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !result.includes(key)) {
      result.push(key);
    }
  }
  return result.sort();
}

// ============================================================================
// 5. Backend Hosting Build & Runtime Inference
// ============================================================================

export function inferBackendHostingBuildSettings(
  analysis: ProjectAnalysis,
  options: {
    readonly rootDir?: string | undefined;
    readonly componentId?: string | undefined;
  } = {}
): BackendBuildInferenceResult {
  const projectRoot = options.rootDir ?? analysis.rootDir;
  const warnings: string[] = [];

  // 1. Identify target backend component
  let targetComponent = options.componentId
    ? analysis.intelligence?.components.find((c) => c.id === options.componentId)
    : analysis.intelligence?.components.find((c) => c.role === "backend");

  if (!targetComponent) {
    // Check monorepo subprojects with backend categories or server frameworks
    const backendSub = analysis.subprojects.find(
      (s) =>
        s.category === "backend" ||
        s.primaryFramework === "express" ||
        s.primaryFramework === "nestjs" ||
        s.primaryFramework === "fastify" ||
        s.primaryFramework === "nodejs"
    );
    if (backendSub) {
      targetComponent = {
        id: backendSub.name,
        name: backendSub.name,
        relativePath: backendSub.relativePath,
        role: "backend",
        framework: backendSub.primaryFramework as SupportedComponentFramework,
        frameworkVersion: null,
        runtime: "nodejs",
        runtimeVersion: null,
        buildScript: backendSub.buildScript,
        testScript: null,
        outputDir: backendSub.inferredOutputDir,
        evidence: {
          confidence: "medium",
          rationale: "subproject backend match",
          matchedFiles: []
        }
      };
    }
  }

  const relativePath = targetComponent?.relativePath ?? ".";
  const rootDirectory = relativePath === "." || relativePath === "" ? null : relativePath.replace(/\\/g, "/");
  const componentDir = path.resolve(projectRoot, relativePath);

  let runtime: BackendRuntimeType = "unknown";
  let framework: SupportedComponentFramework | null = targetComponent?.framework ?? null;
  let runtimeVersion: string | null = targetComponent?.runtimeVersion ?? null;
  let packageManager: string | null = null;
  let installCommand: string | null = null;
  let buildCommand: string | null = null;
  let startCommand: string | null = null;
  let outputDirectory: string | null = targetComponent?.outputDir ?? null;
  let dockerfilePath: string | null = null;
  let isUncertain = false;

  // 2. Dockerfile Check (takes precedence as container runtime)
  const dockerfileCandidate = path.join(componentDir, "Dockerfile");
  if (fs.existsSync(dockerfileCandidate)) {
    runtime = "docker";
    dockerfilePath = rootDirectory ? `${rootDirectory}/Dockerfile` : "Dockerfile";
    buildCommand = null; // Container build handled by Docker daemon
    startCommand = null; // Container start defined in CMD / ENTRYPOINT
  }

  // 3. Node.js Backend Detection
  const pkgJsonPath = path.join(componentDir, "package.json");
  if (runtime === "unknown" && fs.existsSync(pkgJsonPath)) {
    runtime = "nodejs";
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
      const scripts = pkg.scripts ?? {};
      const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };

      // Resolve package manager
      const pm = analysis.packageManager?.name ?? "npm";
      packageManager = pm;
      const pmRun = pm === "npm" ? "npm run" : pm;
      installCommand = `${pm} install`;

      // Framework refinement
      if (!framework || framework === "unknown" || framework === "nodejs") {
        if (deps["@nestjs/core"]) framework = "nestjs";
        else if (deps["fastify"]) framework = "fastify";
        else if (deps["express"]) framework = "express";
        else framework = "nodejs";
      }

      // Build command
      if (typeof scripts["build"] === "string") {
        buildCommand = `${pmRun} build`;
      } else if (framework === "nestjs") {
        buildCommand = `${pmRun} build`;
      } else if (fs.existsSync(path.join(componentDir, "tsconfig.json"))) {
        buildCommand = "npx tsc";
      } else {
        buildCommand = null; // Plain Node.js without build step
      }

      // Start command
      if (typeof scripts["start"] === "string") {
        startCommand = `${pm} start`;
      } else if (framework === "nestjs") {
        startCommand = "node dist/main.js";
      } else if (fs.existsSync(path.join(componentDir, "server.js"))) {
        startCommand = "node server.js";
      } else if (fs.existsSync(path.join(componentDir, "app.js"))) {
        startCommand = "node app.js";
      } else if (fs.existsSync(path.join(componentDir, "index.js"))) {
        startCommand = "node index.js";
      } else {
        startCommand = null;
        isUncertain = true;
        warnings.push("No start script or recognized server entrypoint found in package.json.");
      }
    } catch {
      isUncertain = true;
      warnings.push("Failed to parse package.json in backend directory.");
    }
  }

  // 4. Python Backend Detection
  const hasRequirements = fs.existsSync(path.join(componentDir, "requirements.txt"));
  const hasPyproject = fs.existsSync(path.join(componentDir, "pyproject.toml"));
  const hasPipfile = fs.existsSync(path.join(componentDir, "Pipfile"));

  if (runtime === "unknown" && (hasRequirements || hasPyproject || hasPipfile)) {
    runtime = "python";
    buildCommand = null;

    if (hasPyproject && fs.existsSync(path.join(componentDir, "poetry.lock"))) {
      packageManager = "poetry";
      installCommand = "poetry install";
    } else if (hasPipfile) {
      packageManager = "pipenv";
      installCommand = "pipenv install";
    } else {
      packageManager = "pip";
      installCommand = "pip install -r requirements.txt";
    }

    // Inspect Python framework & entrypoints
    const pyprojectContent = hasPyproject ? safeReadTextFile(path.join(componentDir, "pyproject.toml")) : null;
    const reqsContent = hasRequirements ? safeReadTextFile(path.join(componentDir, "requirements.txt")) : null;
    const allPyDeps = `${pyprojectContent ?? ""} ${reqsContent ?? ""}`.toLowerCase();

    if (allPyDeps.includes("fastapi")) {
      framework = "fastapi";
      if (fs.existsSync(path.join(componentDir, "main.py"))) {
        startCommand = "uvicorn main:app --host 0.0.0.0 --port $PORT";
      } else if (fs.existsSync(path.join(componentDir, "app/main.py"))) {
        startCommand = "uvicorn app.main:app --host 0.0.0.0 --port $PORT";
      } else {
        startCommand = "uvicorn main:app --host 0.0.0.0 --port $PORT";
        isUncertain = true;
      }
    } else if (allPyDeps.includes("django")) {
      framework = "django";
      // Find wsgi file
      const wsgiFiles = findSourceFiles(componentDir, ["wsgi.py"], 2);
      if (wsgiFiles.length > 0) {
        const wsgiRel = path.relative(componentDir, wsgiFiles[0]!).replace(/\\/g, "/");
        const moduleName = wsgiRel.replace(/\/wsgi\.py$/, "").replace(/\//g, ".");
        startCommand = `gunicorn ${moduleName}.wsgi:application --bind 0.0.0.0:$PORT`;
      } else {
        startCommand = "gunicorn wsgi:application --bind 0.0.0.0:$PORT";
        isUncertain = true;
      }
    } else if (allPyDeps.includes("flask")) {
      framework = "flask";
      if (fs.existsSync(path.join(componentDir, "app.py"))) {
        startCommand = "gunicorn app:app --bind 0.0.0.0:$PORT";
      } else if (fs.existsSync(path.join(componentDir, "wsgi.py"))) {
        startCommand = "gunicorn wsgi:app --bind 0.0.0.0:$PORT";
      } else {
        startCommand = "gunicorn app:app --bind 0.0.0.0:$PORT";
        isUncertain = true;
      }
    } else {
      startCommand = null;
      isUncertain = true;
      warnings.push("Python framework could not be determined from dependencies.");
    }
  }

  // 5. Java / Spring Boot Detection
  const hasPom = fs.existsSync(path.join(componentDir, "pom.xml"));
  const hasGradle =
    fs.existsSync(path.join(componentDir, "build.gradle")) ||
    fs.existsSync(path.join(componentDir, "build.gradle.kts"));

  if (runtime === "unknown" && (hasPom || hasGradle)) {
    runtime = "java";
    framework = "spring-boot";
    installCommand = null;

    if (hasPom) {
      packageManager = "maven";
      const hasMvnw = fs.existsSync(path.join(componentDir, "mvnw"));
      buildCommand = hasMvnw ? "./mvnw clean package -DskipTests" : "mvn clean package -DskipTests";
      startCommand = "java -jar target/*.jar";
    } else {
      packageManager = "gradle";
      const hasGradlew = fs.existsSync(path.join(componentDir, "gradlew"));
      buildCommand = hasGradlew ? "./gradlew build -x test" : "gradle build -x test";
      startCommand = "java -jar build/libs/*.jar";
    }
  }

  // 6. Go Detection
  const hasGoMod = fs.existsSync(path.join(componentDir, "go.mod"));
  if (runtime === "unknown" && hasGoMod) {
    runtime = "go";
    framework = "go-service";
    packageManager = "go";
    installCommand = "go mod download";
    buildCommand = "go build -o server .";
    startCommand = "./server";
  }

  // Fallback for unidentifiable runtimes
  if (runtime === "unknown") {
    isUncertain = true;
    warnings.push("Backend runtime could not be determined from project files.");
  }

  // 7. Check for explicit local configuration overrides (railway.json / render.yaml)
  // Invariant: Never silently overwrite explicit user configuration
  const railwayJsonPath = path.join(componentDir, "railway.json");
  if (fs.existsSync(railwayJsonPath)) {
    try {
      const rjson = JSON.parse(fs.readFileSync(railwayJsonPath, "utf8"));
      if (typeof rjson.build?.buildCommand === "string") {
        buildCommand = rjson.build.buildCommand;
      }
      if (typeof rjson.deploy?.startCommand === "string") {
        startCommand = rjson.deploy.startCommand;
      }
      if (typeof rjson.deploy?.healthcheckPath === "string") {
        warnings.push(`Using explicit healthcheckPath from railway.json: "${rjson.deploy.healthcheckPath}"`);
      }
    } catch {
      // Ignore parse error
    }
  }

  const renderYamlPath = path.join(componentDir, "render.yaml");
  if (fs.existsSync(renderYamlPath)) {
    try {
      const renderContent = fs.readFileSync(renderYamlPath, "utf8");
      const bMatch = /buildCommand:\s*(.+)/i.exec(renderContent);
      const sMatch = /startCommand:\s*(.+)/i.exec(renderContent);
      if (bMatch && bMatch[1]) buildCommand = bMatch[1].trim();
      if (sMatch && sMatch[1]) startCommand = sMatch[1].trim();
    } catch {
      // Ignore read error
    }
  }

  // 8. Analyze Port Binding & Health Check Probing
  const portConfig = analyzePortBinding(projectRoot, { subpath: relativePath });
  const healthCheck = detectHealthCheckRoute(projectRoot, { subpath: relativePath });
  const environmentRequirements = extractBackendEnvironmentRequirements(projectRoot, { subpath: relativePath });

  // Merge port warnings
  warnings.push(...portConfig.warnings);

  // If port is strictly localhost-only, mark as uncertain
  if (portConfig.isLocalhostOnly) {
    isUncertain = true;
  }

  const settings: BackendHostingBuildSettings = {
    runtime,
    framework,
    runtimeVersion,
    packageManager,
    installCommand,
    buildCommand,
    startCommand,
    rootDirectory,
    outputDirectory,
    dockerfilePath,
    portConfig,
    healthCheck,
    environmentRequirements,
    isUncertain,
    warnings: Array.from(new Set(warnings))
  };

  const validation = validateBackendBuildSettings(settings);

  return {
    settings,
    isUncertain,
    warnings: settings.warnings,
    validationError: validation.valid ? undefined : validation.errors.join("; ")
  };
}

// ============================================================================
// 6. Validation
// ============================================================================

export function validateBackendBuildSettings(
  settings: BackendHostingBuildSettings
): { readonly valid: boolean; readonly errors: readonly string[] } {
  const errors: string[] = [];

  if (settings.runtime === "unknown") {
    errors.push("Backend runtime could not be determined from project files.");
  }

  if (settings.runtime !== "docker" && (!settings.startCommand || settings.startCommand.trim().length === 0)) {
    errors.push("Non-Docker backend service requires a non-empty startCommand.");
  }

  if (settings.portConfig.isLocalhostOnly) {
    errors.push(
      "Localhost-only host binding (127.0.0.1 / localhost) detected. " +
      "Cloud backend platforms route traffic via dynamic port binding on 0.0.0.0."
    );
  }

  return {
    valid: errors.length === 0,
    errors
  };
}
