import fs from "node:fs";
import path from "node:path";
import {
  LaunchFlowError,
  type FrameworkName,
  type HostingBuildSettings,
  type HostingEnvironmentTarget,
  type HostingEnvVarType,
  type ProjectAnalysis,
  type PublicSecretWarning,
  type SanitizedHostingEnvVarMetadata,
  type SupportedComponentFramework
} from "@launchflow/core";

// ============================================================================
// 1. Public-Prefix Security Classification
// ============================================================================

export const FRAMEWORK_PUBLIC_PREFIXES = [
  "NEXT_PUBLIC_",
  "VITE_",
  "REACT_APP_",
  "NUXT_PUBLIC_",
  "PUBLIC_"
] as const;

export const SENSITIVE_KEY_PATTERN =
  /(?:SECRET|TOKEN|PASSWORD|PASSWD|KEY|AUTH|PRIVATE|CREDENTIAL|CERTIFICATE)/i;

/**
 * Classifies an environment variable key against framework public prefixes and sensitive keywords.
 * If a variable is publicly prefixed but contains sensitive terms, produces a structured warning.
 */
export function classifyHostingEnvironmentVariable(
  key: string,
  targetEnvironment: HostingEnvironmentTarget = "preview"
): { readonly isPublic: boolean; readonly warning?: PublicSecretWarning | undefined } {
  const normalizedKey = key.trim();
  const matchedPrefix = FRAMEWORK_PUBLIC_PREFIXES.find((p) => normalizedKey.startsWith(p));
  const isPublic = matchedPrefix !== undefined;

  if (isPublic && SENSITIVE_KEY_PATTERN.test(normalizedKey)) {
    return {
      isPublic: true,
      warning: {
        variableName: normalizedKey,
        matchedPrefix,
        targetEnvironment,
        reason:
          `Variable "${normalizedKey}" uses public prefix "${matchedPrefix}" but appears to contain confidential credentials. ` +
          `It will be bundled into public client-side browser JavaScript assets on ${targetEnvironment}.`,
        requiresExplicitConfirmation: true
      }
    };
  }

  return { isPublic };
}

/**
 * Validates whether an operation-specific confirmation was provided for a public-prefixed sensitive variable.
 * Rejects global wildcards, provider-wide flags, and cross-environment reuse.
 * Requires exact variable key AND exact target-environment binding:
 * "allow-public-secret:<KEY>:<ENV> === 'true'".
 *
 * Example:
 *   "allow-public-secret:NEXT_PUBLIC_STRIPE_KEY:production" === "true"
 *
 * An approval for "development" CANNOT authorize "preview" or "production".
 * An approval for one variable CANNOT authorize another variable.
 * Non-interactive execution remains blocked (returns false) without the exact authorization.
 */
export function isPublicSecretExplicitlyConfirmed(
  key: string,
  targetEnvironment: HostingEnvironmentTarget,
  selectedProviders: Readonly<Record<string, string>>
): boolean {
  if (!key || !targetEnvironment || !selectedProviders) {
    return false;
  }
  const normalizedKey = key.trim();
  const normalizedEnv = targetEnvironment.trim();
  if (!normalizedKey || !normalizedEnv) {
    return false;
  }
  const confirmationKey = `allow-public-secret:${normalizedKey}:${normalizedEnv}`;
  return selectedProviders[confirmationKey] === "true";
}

/**
 * Validates explicit confirmation for a public sensitive variable across all targeted environments.
 * Returns true only if every target environment in the list has an exact confirmation.
 */
export function isPublicSecretExplicitlyConfirmedForTargets(
  key: string,
  targetEnvironments: readonly HostingEnvironmentTarget[],
  selectedProviders: Readonly<Record<string, string>>
): boolean {
  if (!targetEnvironments || targetEnvironments.length === 0) {
    return false;
  }
  return targetEnvironments.every((env) =>
    isPublicSecretExplicitlyConfirmed(key, env, selectedProviders)
  );
}

// ============================================================================
// 2. Hosting Build Settings & SSR/Static Inference
// ============================================================================

export interface HostingBuildInferenceResult {
  readonly settings: HostingBuildSettings;
  readonly isSSR: boolean;
  readonly isStaticExport: boolean;
  readonly isUncertain: boolean;
  readonly warnings: readonly string[];
  readonly validationError?: string | undefined;
}

const INTERNAL_FRAMEWORK_BUILD_ARTIFACTS: ReadonlySet<string> = new Set([
  ".next",
  ".svelte-kit",
  ".nuxt",
  ".astro",
  ".output"
]);

/**
 * Infers hosting build settings, distinguishing SSR from static exports using Phase 1 Project Intelligence
 * and actual filesystem configuration files.
 * Internal framework cache/build directories are NEVER treated as deployable static output directories.
 */
export function inferHostingBuildSettings(
  analysis: ProjectAnalysis,
  options: { readonly rootDir?: string | undefined } = {}
): HostingBuildInferenceResult {
  const projectRoot = options.rootDir ?? analysis.rootDir;
  const warnings: string[] = [];

  // 1. Identify primary frontend component from Phase 1 Intelligence
  let primaryFrontend = analysis.intelligence?.components.find((c) => c.role === "frontend");
  if (!primaryFrontend) {
    const subFrontend = analysis.subprojects.find(
      (s) =>
        s.category === "web" ||
        s.category === "fullstack-mobile" ||
        s.primaryFramework === "nextjs" ||
        s.primaryFramework === "react-vite" ||
        s.primaryFramework === "vite" ||
        s.primaryFramework === "react" ||
        s.primaryFramework === "vue" ||
        s.primaryFramework === "astro"
    );
    if (subFrontend) {
      primaryFrontend = {
        id: subFrontend.name,
        name: subFrontend.name,
        relativePath: subFrontend.relativePath,
        role: "frontend",
        framework: subFrontend.primaryFramework as SupportedComponentFramework,
        frameworkVersion: null,
        runtime: "nodejs",
        runtimeVersion: null,
        buildScript: subFrontend.buildScript,
        testScript: null,
        outputDir: subFrontend.inferredOutputDir,
        evidence: {
          confidence: "medium",
          rationale: "subproject match",
          matchedFiles: []
        }
      };
    }
  }

  const framework: SupportedComponentFramework | null =
    primaryFrontend?.framework ??
    (analysis.primaryFramework !== "unknown"
      ? (analysis.primaryFramework as SupportedComponentFramework)
      : null);

  const relativePath = primaryFrontend?.relativePath ?? ".";
  const rootDirectory = relativePath === "." || relativePath === "" ? null : relativePath.replace(/\\/g, "/");
  const componentDir = path.resolve(projectRoot, relativePath);

  // 2. Resolve package manager build command prefix
  const pm = analysis.packageManager?.name ?? "npm";
  const pmRun = pm === "npm" ? "npm run" : pm;

  // 3. Inspect scripts
  const scripts = analysis.packageJson?.scripts ?? {};
  const hasBuildScript = typeof scripts["build"] === "string" || primaryFrontend?.buildScript !== null;
  const defaultBuildCommand = hasBuildScript ? `${pmRun} build` : null;
  const defaultDevCommand = typeof scripts["dev"] === "string" ? `${pmRun} dev` : null;

  let isSSR = false;
  let isStaticExport = false;
  let isUncertain = false;
  let outputDirectory: string | null = null;
  let buildCommand: string | null = defaultBuildCommand;

  // 4. Framework-Specific Inference & SSR Classification
  switch (framework) {
    case "nextjs": {
      // Check next.config for explicit static export
      const nextConfigContent = readFirstExistingConfigFile(componentDir, [
        "next.config.js",
        "next.config.mjs",
        "next.config.ts"
      ]);

      if (nextConfigContent && /output\s*:\s*["']export["']/.test(nextConfigContent)) {
        isStaticExport = true;
        isSSR = false;
        outputDirectory = "out";
      } else {
        // Standard Next.js is SSR/managed serverless. Output dir must be null (platform managed).
        isSSR = true;
        isStaticExport = false;
        outputDirectory = null;
      }
      break;
    }

    case "nuxt": {
      const nuxtConfigContent = readFirstExistingConfigFile(componentDir, [
        "nuxt.config.js",
        "nuxt.config.ts",
        "nuxt.config.mjs"
      ]);
      const buildScriptText = scripts["build"] ?? "";
      const generateScriptText = scripts["generate"] ?? "";

      if (
        generateScriptText.includes("nuxt generate") ||
        generateScriptText.includes("nuxi generate") ||
        buildScriptText.includes("nuxt generate") ||
        buildScriptText.includes("nuxi generate")
      ) {
        isStaticExport = true;
        isSSR = false;
        const deps = analysis.packageJson?.dependencies ?? [];
        const devDeps = analysis.packageJson?.devDependencies ?? [];
        const isNuxt3 = deps.includes("nuxt3") || devDeps.includes("nuxi") || !deps.includes("nuxt");
        outputDirectory = isNuxt3 ? ".output/public" : "dist";
      } else if (nuxtConfigContent && /ssr\s*:\s*false/.test(nuxtConfigContent)) {
        isStaticExport = true;
        isSSR = false;
        outputDirectory = "dist";
      } else {
        // Nuxt default SSR
        isSSR = true;
        isStaticExport = false;
        outputDirectory = null;
      }
      break;
    }

    case "svelte":
    case "sveltekit": {
      const allDeps = [
        ...(analysis.packageJson?.dependencies ?? []),
        ...(analysis.packageJson?.devDependencies ?? [])
      ];
      const hasStaticAdapter = allDeps.includes("@sveltejs/adapter-static");
      const hasVercelAdapter = allDeps.includes("@sveltejs/adapter-vercel");
      const hasNetlifyAdapter = allDeps.includes("@sveltejs/adapter-netlify");
      const hasAutoAdapter = allDeps.includes("@sveltejs/adapter-auto");

      if (hasStaticAdapter) {
        isStaticExport = true;
        isSSR = false;
        outputDirectory = "build";
      } else if (hasVercelAdapter || hasNetlifyAdapter) {
        isSSR = true;
        isStaticExport = false;
        outputDirectory = null;
      } else if (hasAutoAdapter) {
        // SvelteKit adapter-auto: check prerender configuration
        const svelteConfigContent = readFirstExistingConfigFile(componentDir, [
          "svelte.config.js",
          "svelte.config.ts"
        ]);
        if (svelteConfigContent && /prerender\s*:\s*\{\s*default\s*:\s*true/.test(svelteConfigContent)) {
          isStaticExport = true;
          isSSR = false;
          outputDirectory = "build";
        } else {
          // Cannot definitively establish SSR vs Static for adapter-auto without runtime build probe
          isUncertain = true;
          outputDirectory = null;
          warnings.push(
            'SvelteKit "@sveltejs/adapter-auto" detected without explicit prerender configuration. ' +
            "Deployment mode cannot be determined statically. Build settings must be confirmed by user."
          );
        }
      } else {
        isUncertain = true;
        outputDirectory = null;
        warnings.push("SvelteKit deployment adapter could not be identified from project dependencies.");
      }
      break;
    }

    case "astro": {
      const astroConfigContent = readFirstExistingConfigFile(componentDir, [
        "astro.config.mjs",
        "astro.config.js",
        "astro.config.ts"
      ]);
      if (astroConfigContent && /output\s*:\s*["'](?:server|hybrid)["']/.test(astroConfigContent)) {
        isSSR = true;
        isStaticExport = false;
        outputDirectory = null;
      } else {
        // Astro default is static
        isStaticExport = true;
        isSSR = false;
        outputDirectory = "dist";
      }
      break;
    }

    case "react-vite":
    case "vite":
    case "vue": {
      isStaticExport = true;
      isSSR = false;
      outputDirectory = "dist";
      break;
    }

    case "react": {
      // Create React App / generic webpack React
      isStaticExport = true;
      isSSR = false;
      outputDirectory = "build";
      break;
    }

    case "angular": {
      isStaticExport = true;
      isSSR = false;
      outputDirectory = `dist/${path.basename(componentDir)}`;
      break;
    }

    case "static-web": {
      isStaticExport = true;
      isSSR = false;
      outputDirectory = ".";
      buildCommand = null;
      break;
    }

    default: {
      isUncertain = true;
      outputDirectory = null;
      if (!framework || framework === "unknown") {
        warnings.push("No recognized frontend framework detected. Build settings must be provided explicitly.");
      }
      break;
    }
  }

  // 5. Inferred Framework Default Safety:
  // If framework inference produced an internal build cache directory,
  // manage it safely by setting outputDirectory to null (platform-managed SSR).
  if (outputDirectory && INTERNAL_FRAMEWORK_BUILD_ARTIFACTS.has(outputDirectory.toLowerCase())) {
    warnings.push(
      `Inferred internal build artifact directory "${outputDirectory}". Setting to null (platform-managed) ` +
      "to prevent corrupting serverless/edge deployment."
    );
    outputDirectory = null;
    isSSR = true;
  }

  // 6. Inspect explicit local configuration overrides (vercel.json / netlify.toml)
  let explicitOutputDirectory: string | null = null;
  let explicitConfigSource: "vercel.json" | "netlify.toml" | null = null;

  const vercelJsonPath = path.join(componentDir, "vercel.json");
  if (fs.existsSync(vercelJsonPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(vercelJsonPath, "utf8"));
      if (typeof raw.buildCommand === "string") {
        buildCommand = raw.buildCommand;
      }
      if (typeof raw.outputDirectory === "string") {
        explicitOutputDirectory = raw.outputDirectory;
        explicitConfigSource = "vercel.json";
      }
    } catch {
      // Ignore malformed local config here; will be caught by validator
    }
  }

  const netlifyTomlPath = path.join(componentDir, "netlify.toml");
  if (fs.existsSync(netlifyTomlPath)) {
    try {
      const tomlText = fs.readFileSync(netlifyTomlPath, "utf8");
      const cmdMatch = /command\s*=\s*["']([^"']+)["']/.exec(tomlText);
      const pubMatch = /publish\s*=\s*["']([^"']+)["']/.exec(tomlText);
      if (cmdMatch?.[1]) buildCommand = cmdMatch[1];
      if (pubMatch?.[1]) {
        explicitOutputDirectory = pubMatch[1];
        explicitConfigSource = "netlify.toml";
      }
    } catch {
      // Ignore local read errors
    }
  }

  // 7. Explicit Configuration Safety & Deterministic Validation:
  // Never silently overwrite explicit user configuration with null.
  // If an explicit output directory points to an internal framework cache, preserve the configured value,
  // flag the state as uncertain, and return a clear validation error requiring user correction.
  let validationError: string | undefined = undefined;
  if (explicitOutputDirectory !== null) {
    const normalizedExplicit = explicitOutputDirectory
      .trim()
      .replace(/^\.[\\/]/, "")
      .replace(/[\\/]$/, "")
      .toLowerCase();

    if (INTERNAL_FRAMEWORK_BUILD_ARTIFACTS.has(normalizedExplicit)) {
      outputDirectory = explicitOutputDirectory;
      isUncertain = true;
      validationError =
        `Invalid explicit output directory in ${explicitConfigSource}: "${explicitOutputDirectory}" ` +
        "points to an internal framework cache directory (.next, .svelte-kit, .nuxt, .astro, .output). " +
        `Internal build artifacts must not be configured as public deployable output directories. Please correct ${explicitConfigSource}.`;
      warnings.push(validationError);
    } else {
      // Valid explicit override: preserve exactly
      outputDirectory = explicitOutputDirectory;
    }
  }

  return {
    settings: {
      framework,
      buildCommand,
      devCommand: defaultDevCommand,
      outputDirectory,
      rootDirectory,
      nodeVersion: undefined
    },
    isSSR,
    isStaticExport,
    isUncertain,
    warnings,
    validationError
  };
}

function readFirstExistingConfigFile(dir: string, fileNames: readonly string[]): string | null {
  for (const f of fileNames) {
    const fullPath = path.join(dir, f);
    if (fs.existsSync(fullPath)) {
      try {
        return fs.readFileSync(fullPath, "utf8");
      } catch {
        return null;
      }
    }
  }
  return null;
}

// ============================================================================
// 3. Provider Error Sanitization & Whitelisting
// ============================================================================

const KNOWN_ERROR_CODES = new Set([
  "UNAUTHORIZED",
  "FORBIDDEN",
  "RATE_LIMITED",
  "NOT_FOUND",
  "CONFLICT",
  "BAD_REQUEST",
  "RESOURCE_EXISTS",
  "PAYLOAD_TOO_LARGE",
  "INTERNAL_SERVER_ERROR"
]);

/**
 * Sanitizes an HTTP error response, completely discarding raw error bodies to prevent secret leakage.
 * Retains only HTTP status and strictly whitelisted provider error codes.
 */
export function parseWhitelistedHostingError(
  statusCode: number,
  rawResponseBodyText?: string
): { readonly code: string; readonly safeMessage: string } {
  let extractedCode: string | null = null;

  if (rawResponseBodyText && rawResponseBodyText.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(rawResponseBodyText);
      const candidate =
        typeof parsed.code === "string"
          ? parsed.code
          : typeof parsed.error?.code === "string"
            ? parsed.error.code
            : null;
      if (candidate && KNOWN_ERROR_CODES.has(candidate.toUpperCase())) {
        extractedCode = candidate.toUpperCase();
      }
    } catch {
      // Parsing failed: drop raw text immediately
    }
  }

  const fallbackCode =
    statusCode === 401
      ? "UNAUTHORIZED"
      : statusCode === 403
        ? "FORBIDDEN"
        : statusCode === 404
          ? "NOT_FOUND"
          : statusCode === 409
            ? "CONFLICT"
            : statusCode === 429
              ? "RATE_LIMITED"
              : statusCode >= 500
                ? "INTERNAL_SERVER_ERROR"
                : "BAD_REQUEST";

  const code = extractedCode ?? fallbackCode;

  const safeMessage =
    statusCode === 401
      ? "Hosting provider authentication failed. Token is missing or invalid."
      : statusCode === 403
        ? "Hosting provider permission denied. Token lacks authorization for this operation."
        : statusCode === 404
          ? "Target hosting resource does not exist on provider."
          : statusCode === 409
            ? "Hosting resource conflict. Target already exists or is locked."
            : statusCode === 429
              ? "Hosting provider rate limit exceeded. Retry later."
              : statusCode >= 500
                ? "Hosting provider server error. Remote state indeterminate."
                : `Hosting provider request rejected with HTTP ${statusCode}.`;

  return { code, safeMessage };
}

// ============================================================================
// 4. Fail-Closed Malformed Response Guard & Whitelist Sanitization
// ============================================================================

/**
 * Validates the structure of an incoming environment variable API response.
 * Fails closed: throws a typed error on invalid JSON, non-object containers, or items missing string keys.
 * Never silently returns an empty array.
 */
export function assertValidHostingEnvResponse(
  rawJson: unknown,
  containerProperty?: string
): readonly Record<string, unknown>[] {
  if (!rawJson || typeof rawJson !== "object") {
    throw new LaunchFlowError(
      "Malformed hosting provider response: root payload is not a valid JSON object or collection.",
      "MALFORMED_PROVIDER_RESPONSE"
    );
  }

  let rawList: unknown[];
  if (containerProperty) {
    const candidate = (rawJson as Record<string, unknown>)[containerProperty];
    if (!Array.isArray(candidate)) {
      throw new LaunchFlowError(
        `Malformed hosting provider response: missing required array container "${containerProperty}".`,
        "MALFORMED_PROVIDER_RESPONSE"
      );
    }
    rawList = candidate;
  } else {
    if (!Array.isArray(rawJson)) {
      throw new LaunchFlowError(
        "Malformed hosting provider response: expected top-level JSON array collection.",
        "MALFORMED_PROVIDER_RESPONSE"
      );
    }
    rawList = rawJson;
  }

  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (!item || typeof item !== "object") {
      throw new LaunchFlowError(
        `Malformed hosting provider response: item at index ${i} is not a valid JSON object.`,
        "MALFORMED_PROVIDER_RESPONSE"
      );
    }
    const key = (item as Record<string, unknown>)["key"];
    if (typeof key !== "string" || key.trim().length === 0) {
      throw new LaunchFlowError(
        `Malformed hosting provider response: item at index ${i} is missing a valid "key" identifier.`,
        "MALFORMED_PROVIDER_RESPONSE"
      );
    }
  }

  return rawList as readonly Record<string, unknown>[];
}

/**
 * Sanitizes a validated environment variable item collection using an explicit property whitelist.
 * Any property named "value", "encrypted_value", or matching sensitive terms is omitted entirely.
 */
export function sanitizeHostingEnvMetadataList(
  validatedItems: readonly Record<string, unknown>[],
  extractTargets: (item: Record<string, unknown>) => readonly HostingEnvironmentTarget[],
  extractType: (item: Record<string, unknown>) => HostingEnvVarType
): readonly SanitizedHostingEnvVarMetadata[] {
  return validatedItems.map((item) => {
    const id = typeof item["id"] === "string" ? item["id"] : String(item["key"]);
    const key = String(item["key"]).trim();
    const targets = extractTargets(item);
    const type = extractType(item);
    const configurationId = typeof item["configurationId"] === "string" ? item["configurationId"] : null;
    const createdAt = typeof item["createdAt"] === "number" || typeof item["createdAt"] === "string"
      ? item["createdAt"]
      : undefined;
    const updatedAt = typeof item["updatedAt"] === "number" || typeof item["updatedAt"] === "string"
      ? item["updatedAt"]
      : undefined;
    const scopes = Array.isArray(item["scopes"]) ? item["scopes"].map(String) : undefined;

    return {
      id,
      key,
      targets,
      type,
      configurationId,
      createdAt,
      updatedAt,
      scopes
    };
  });
}
