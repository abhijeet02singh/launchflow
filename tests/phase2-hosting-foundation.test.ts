import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, beforeEach } from "vitest";
import {
  LaunchFlowError,
  type AuthorizedMutationCapability,
  type HostingEnvironmentTarget,
  type PlannedRemoteMutation,
  type ProjectAnalysis,
  type RemoteMutationOperationKind,
  type SecretRequirement
} from "@launchflow/core";
import {
  FRAMEWORK_PUBLIC_PREFIXES,
  SENSITIVE_KEY_PATTERN,
  classifyHostingEnvironmentVariable,
  isPublicSecretExplicitlyConfirmed,
  isPublicSecretExplicitlyConfirmedForTargets,
  inferHostingBuildSettings,
  parseWhitelistedHostingError,
  assertValidHostingEnvResponse,
  sanitizeHostingEnvMetadataList
} from "@launchflow/setup-engine";

describe("LaunchFlow Phase 2 — Milestone 2.3A: Shared Hosting Foundation & Contracts", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-hosting-test-"));
  });

  // --------------------------------------------------------------------------
  // 1. Operation Types & Core Contract Compatibility
  // --------------------------------------------------------------------------
  describe("1. Operation Types & Core Contract Compatibility", () => {
    it("supports all authorized Milestone 2.3 remote mutation operation kinds", () => {
      const hostingOps: RemoteMutationOperationKind[] = [
        "connect-hosting-project",
        "create-hosting-project",
        "link-git-repository",
        "replace-git-repository",
        "update-build-config",
        "add-env-var",
        "update-env-var",
        "delete-env-var"
      ];

      for (const op of hostingOps) {
        const mutation: PlannedRemoteMutation = {
          id: `test:${op}:resource-1`,
          providerId: "vercel",
          operationKind: op,
          targetResourceId: "vercel:project/app",
          description: `Test mutation for ${op}`,
          isDestructive: op.includes("delete") || op.includes("replace") || op.includes("update")
        };

        const capability: AuthorizedMutationCapability = {
          mutationId: mutation.id,
          operationKind: op,
          providerId: "vercel",
          targetResourceId: mutation.targetResourceId,
          canonicalProjectRoot: tempDir,
          targetEnvironment: "preview",
          sessionNonce: "nonce-12345"
        };

        expect(mutation.operationKind).toBe(op);
        expect(capability.operationKind).toBe(op);
      }
    });

    it("supports hosting-env-var requirement kind in SecretRequirement", () => {
      const req: SecretRequirement = {
        key: "DATABASE_URL",
        providerId: "vercel",
        description: "Postgres connection string",
        requiredFor: "hosting-env-var",
        whereToAcquire: "https://vercel.com"
      };

      expect(req.requiredFor).toBe("hosting-env-var");
    });
  });

  // --------------------------------------------------------------------------
  // 2. Public-Prefix Security Classification
  // --------------------------------------------------------------------------
  describe("2. Public-Prefix Security Classification", () => {
    it("classifies server-only variables as non-public without warnings", () => {
      const result1 = classifyHostingEnvironmentVariable("DATABASE_URL", "production");
      expect(result1.isPublic).toBe(false);
      expect(result1.warning).toBeUndefined();

      const result2 = classifyHostingEnvironmentVariable("STRIPE_SECRET_KEY", "preview");
      expect(result2.isPublic).toBe(false);
      expect(result2.warning).toBeUndefined();
    });

    it("classifies standard public variables without sensitive terms as public without warnings", () => {
      const result1 = classifyHostingEnvironmentVariable("NEXT_PUBLIC_APP_NAME", "production");
      expect(result1.isPublic).toBe(true);
      expect(result1.warning).toBeUndefined();

      const result2 = classifyHostingEnvironmentVariable("VITE_PUBLIC_API_URL", "preview");
      expect(result2.isPublic).toBe(true);
      expect(result2.warning).toBeUndefined();
    });

    it("generates a high-priority PublicSecretWarning when sensitive terms carry a public prefix", () => {
      const sensitiveKeys = [
        "NEXT_PUBLIC_STRIPE_SECRET_KEY",
        "VITE_FIREBASE_API_KEY",
        "REACT_APP_DB_PASSWORD",
        "NUXT_PUBLIC_AUTH_TOKEN",
        "PUBLIC_AWS_PRIVATE_KEY"
      ];

      for (const key of sensitiveKeys) {
        const result = classifyHostingEnvironmentVariable(key, "production");
        expect(result.isPublic).toBe(true);
        expect(result.warning).toBeDefined();
        expect(result.warning?.variableName).toBe(key);
        expect(result.warning?.targetEnvironment).toBe("production");
        expect(result.warning?.requiresExplicitConfirmation).toBe(true);
        expect(result.warning?.reason).toContain("bundled into public client-side browser JavaScript assets");
      }
    });

    it("requires exact, per-variable and per-environment confirmation and rejects wildcards", () => {
      const key = "NEXT_PUBLIC_STRIPE_SECRET_KEY";

      // 1. Unconfirmed by default (blocks non-interactive execution)
      expect(isPublicSecretExplicitlyConfirmed(key, "production", {})).toBe(false);

      // 2. Rejects generic/wildcard keys
      expect(isPublicSecretExplicitlyConfirmed(key, "production", { "allow-public-secret": "true" })).toBe(false);
      expect(isPublicSecretExplicitlyConfirmed(key, "production", { "allow-public-secret:*": "true" })).toBe(false);
      expect(isPublicSecretExplicitlyConfirmed(key, "production", { "allow-public-secret:*:production": "true" })).toBe(false);
      expect(isPublicSecretExplicitlyConfirmed(key, "production", { [`allow-public-secret:${key}:*`]: "true" })).toBe(false);

      // 3. Accepts exact confirmed key and environment
      expect(
        isPublicSecretExplicitlyConfirmed(key, "production", {
          [`allow-public-secret:${key}:production`]: "true"
        })
      ).toBe(true);
    });

    it("enforces strict environment binding: development approval cannot authorize preview or production", () => {
      const key = "NEXT_PUBLIC_STRIPE_SECRET_KEY";
      const devOnlyConfig = {
        [`allow-public-secret:${key}:development`]: "true"
      };

      // Development approval succeeds for development
      expect(isPublicSecretExplicitlyConfirmed(key, "development", devOnlyConfig)).toBe(true);

      // But CANNOT authorize preview or production
      expect(isPublicSecretExplicitlyConfirmed(key, "preview", devOnlyConfig)).toBe(false);
      expect(isPublicSecretExplicitlyConfirmed(key, "production", devOnlyConfig)).toBe(false);
    });

    it("enforces strict variable binding: approval for variable A cannot authorize variable B", () => {
      const keyA = "NEXT_PUBLIC_STRIPE_SECRET_KEY";
      const keyB = "NEXT_PUBLIC_FIREBASE_API_KEY";
      const configA = {
        [`allow-public-secret:${keyA}:production`]: "true"
      };

      expect(isPublicSecretExplicitlyConfirmed(keyA, "production", configA)).toBe(true);
      expect(isPublicSecretExplicitlyConfirmed(keyB, "production", configA)).toBe(false);
      expect(isPublicSecretExplicitlyConfirmed("STRIPE_SECRET_KEY", "production", configA)).toBe(false);
    });

    it("blocks non-interactive execution when explicit approval is missing", () => {
      const key = "VITE_DATABASE_PASSWORD";
      expect(isPublicSecretExplicitlyConfirmed(key, "production", {})).toBe(false);
      expect(isPublicSecretExplicitlyConfirmed("", "production", { "allow-public-secret::production": "true" })).toBe(false);
      expect(isPublicSecretExplicitlyConfirmed(key, "production", { "allow-public-secret:VITE_DATABASE_PASSWORD:production": "false" })).toBe(false);
    });

    it("enforces all target environments via isPublicSecretExplicitlyConfirmedForTargets", () => {
      const key = "NEXT_PUBLIC_AUTH_TOKEN";
      const targets: HostingEnvironmentTarget[] = ["production", "preview"];

      // 1. Neither confirmed
      expect(isPublicSecretExplicitlyConfirmedForTargets(key, targets, {})).toBe(false);

      // 2. Only production confirmed -> still false because preview is missing
      expect(
        isPublicSecretExplicitlyConfirmedForTargets(key, targets, {
          [`allow-public-secret:${key}:production`]: "true"
        })
      ).toBe(false);

      // 3. Only preview confirmed -> still false because production is missing
      expect(
        isPublicSecretExplicitlyConfirmedForTargets(key, targets, {
          [`allow-public-secret:${key}:preview`]: "true"
        })
      ).toBe(false);

      // 4. Both confirmed -> true
      expect(
        isPublicSecretExplicitlyConfirmedForTargets(key, targets, {
          [`allow-public-secret:${key}:production`]: "true",
          [`allow-public-secret:${key}:preview`]: "true"
        })
      ).toBe(true);

      // 5. Empty targets list -> false
      expect(isPublicSecretExplicitlyConfirmedForTargets(key, [], {})).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  // 3. Hosting Build Settings & SSR/Static Inference
  // --------------------------------------------------------------------------
  describe("3. Hosting Build Settings & SSR/Static Inference", () => {
    function makeBaseAnalysis(overrides: Partial<ProjectAnalysis> = {}): ProjectAnalysis {
      return {
        rootDir: tempDir,
        projectName: "test-app",
        analyzedAt: new Date().toISOString(),
        category: "web",
        primaryFramework: "unknown",
        frameworks: [],
        primaryLanguage: "typescript",
        languages: ["typescript"],
        packageManager: {
          name: "npm",
          lockfile: "package-lock.json",
          isMonorepo: false,
          workspaceGlobs: []
        },
        packageJson: {
          exists: true,
          valid: true,
          name: "test-app",
          scripts: { build: "npm run build" },
          dependencies: [],
          devDependencies: []
        },
        envFilesDetected: [],
        git: {
          isRepo: false,
          branch: "main",
          dirty: false,
          hasRemote: false,
          remoteUrl: null,
          provider: "none"
        },
        deployments: {
          vercel: { detected: false, configFiles: [] },
          netlify: { detected: false, configFiles: [] },
          railway: { detected: false, configFiles: [] },
          render: { detected: false, configFiles: [] },
          githubActions: { detected: false, workflowFiles: [] },
          expoEas: { detected: false, configFiles: [] },
          androidGradle: { detected: false, configFiles: [] }
        },
        databases: [],
        ormClients: [],
        webReadiness: { ready: true, missingPrerequisites: [], targetPath: "." },
        androidReadiness: { ready: false, missingPrerequisites: [], targetPath: "." },
        warnings: [],
        subprojects: [],
        ...overrides
      };
    }

    it("classifies Next.js default as SSR with outputDirectory: null (managed)", () => {
      const analysis = makeBaseAnalysis({
        primaryFramework: "nextjs",
        packageJson: {
          exists: true,
          valid: true,
          scripts: { build: "next build" },
          dependencies: ["next", "react"],
          devDependencies: []
        }
      });

      const result = inferHostingBuildSettings(analysis, { rootDir: tempDir });
      expect(result.settings.framework).toBe("nextjs");
      expect(result.isSSR).toBe(true);
      expect(result.isStaticExport).toBe(false);
      expect(result.settings.outputDirectory).toBeNull();
    });

    it("classifies Next.js with output: 'export' in next.config.js as Static Export (out)", () => {
      fs.writeFileSync(
        path.join(tempDir, "next.config.js"),
        "module.exports = { output: 'export' };"
      );

      const analysis = makeBaseAnalysis({
        primaryFramework: "nextjs",
        packageJson: {
          exists: true,
          valid: true,
          scripts: { build: "next build" },
          dependencies: ["next", "react"],
          devDependencies: []
        }
      });

      const result = inferHostingBuildSettings(analysis, { rootDir: tempDir });
      expect(result.isSSR).toBe(false);
      expect(result.isStaticExport).toBe(true);
      expect(result.settings.outputDirectory).toBe("out");
    });

    it("classifies Nuxt 3 with nuxi generate as Static Export (.output/public)", () => {
      const analysis = makeBaseAnalysis({
        primaryFramework: "nuxt",
        packageJson: {
          exists: true,
          valid: true,
          scripts: {
            build: "nuxi build",
            generate: "nuxi generate"
          },
          dependencies: ["nuxt"],
          devDependencies: ["nuxi"]
        }
      });

      const result = inferHostingBuildSettings(analysis, { rootDir: tempDir });
      expect(result.isStaticExport).toBe(true);
      expect(result.isSSR).toBe(false);
      expect(result.settings.outputDirectory).toBe(".output/public");
    });

    it("classifies Nuxt default as SSR with outputDirectory: null", () => {
      const analysis = makeBaseAnalysis({
        primaryFramework: "nuxt",
        packageJson: {
          exists: true,
          valid: true,
          scripts: { build: "nuxi build" },
          dependencies: ["nuxt"],
          devDependencies: []
        }
      });

      const result = inferHostingBuildSettings(analysis, { rootDir: tempDir });
      expect(result.isSSR).toBe(true);
      expect(result.isStaticExport).toBe(false);
      expect(result.settings.outputDirectory).toBeNull();
    });

    it("classifies SvelteKit with @sveltejs/adapter-static as Static Export (build)", () => {
      const analysis = makeBaseAnalysis({
        primaryFramework: "sveltekit",
        packageJson: {
          exists: true,
          valid: true,
          scripts: { build: "vite build" },
          dependencies: ["@sveltejs/kit", "@sveltejs/adapter-static"],
          devDependencies: []
        }
      });

      const result = inferHostingBuildSettings(analysis, { rootDir: tempDir });
      expect(result.isStaticExport).toBe(true);
      expect(result.isSSR).toBe(false);
      expect(result.settings.outputDirectory).toBe("build");
    });

    it("marks SvelteKit @sveltejs/adapter-auto as uncertain when prerender config is ambiguous", () => {
      const analysis = makeBaseAnalysis({
        primaryFramework: "sveltekit",
        packageJson: {
          exists: true,
          valid: true,
          scripts: { build: "vite build" },
          dependencies: ["@sveltejs/kit", "@sveltejs/adapter-auto"],
          devDependencies: []
        }
      });

      const result = inferHostingBuildSettings(analysis, { rootDir: tempDir });
      expect(result.isUncertain).toBe(true);
      expect(result.settings.outputDirectory).toBeNull();
      expect(result.warnings.some((w) => w.includes("adapter-auto"))).toBe(true);
    });

    it("classifies Astro default as Static Export (dist) and Astro output: 'server' as SSR (null)", () => {
      const analysisStatic = makeBaseAnalysis({
        primaryFramework: "astro",
        packageJson: {
          exists: true,
          valid: true,
          scripts: { build: "astro build" },
          dependencies: ["astro"],
          devDependencies: []
        }
      });
      const staticResult = inferHostingBuildSettings(analysisStatic, { rootDir: tempDir });
      expect(staticResult.isStaticExport).toBe(true);
      expect(staticResult.settings.outputDirectory).toBe("dist");

      // Astro SSR config
      fs.writeFileSync(
        path.join(tempDir, "astro.config.mjs"),
        "import { defineConfig } from 'astro/config'; export default defineConfig({ output: 'server' });"
      );
      const ssrResult = inferHostingBuildSettings(analysisStatic, { rootDir: tempDir });
      expect(ssrResult.isSSR).toBe(true);
      expect(ssrResult.settings.outputDirectory).toBeNull();
    });

    it("classifies React + Vite and Vue as Static Export (dist)", () => {
      const analysisVite = makeBaseAnalysis({
        primaryFramework: "react-vite",
        packageJson: {
          exists: true,
          valid: true,
          scripts: { build: "vite build" },
          dependencies: ["react", "vite"],
          devDependencies: []
        }
      });
      const result = inferHostingBuildSettings(analysisVite, { rootDir: tempDir });
      expect(result.isStaticExport).toBe(true);
      expect(result.settings.outputDirectory).toBe("dist");
    });

    it("strictly prevents internal framework artifacts (.next, .svelte-kit) from being used as outputDirectory", () => {
      // Simulate an analysis that claimed .next as output
      const analysis = makeBaseAnalysis({
        primaryFramework: "nextjs",
        packageJson: {
          exists: true,
          valid: true,
          scripts: { build: "next build" },
          dependencies: ["next"],
          devDependencies: []
        }
      });

      const result = inferHostingBuildSettings(analysis, { rootDir: tempDir });
      expect(result.settings.outputDirectory).not.toBe(".next");
      expect(result.settings.outputDirectory).toBeNull();
    });

    it("preserves valid explicit overrides in vercel.json without marking uncertain", () => {
      fs.writeFileSync(
        path.join(tempDir, "vercel.json"),
        JSON.stringify({ buildCommand: "custom-build-cmd", outputDirectory: "custom-out" })
      );

      const analysis = makeBaseAnalysis({
        primaryFramework: "react-vite",
        packageJson: {
          exists: true,
          valid: true,
          scripts: { build: "vite build" },
          dependencies: ["react", "vite"],
          devDependencies: []
        }
      });

      const result = inferHostingBuildSettings(analysis, { rootDir: tempDir });
      expect(result.settings.buildCommand).toBe("custom-build-cmd");
      expect(result.settings.outputDirectory).toBe("custom-out");
      expect(result.isUncertain).toBe(false);
      expect(result.validationError).toBeUndefined();
    });

    it("preserves valid explicit overrides in netlify.toml without marking uncertain", () => {
      fs.writeFileSync(
        path.join(tempDir, "netlify.toml"),
        '[build]\ncommand = "npm run custom:build"\npublish = "dist/public"\n'
      );

      const analysis = makeBaseAnalysis({
        primaryFramework: "vue",
        packageJson: {
          exists: true,
          valid: true,
          scripts: { build: "vite build" },
          dependencies: ["vue"],
          devDependencies: []
        }
      });

      const result = inferHostingBuildSettings(analysis, { rootDir: tempDir });
      expect(result.settings.buildCommand).toBe("npm run custom:build");
      expect(result.settings.outputDirectory).toBe("dist/public");
      expect(result.isUncertain).toBe(false);
      expect(result.validationError).toBeUndefined();
    });

    it("rejects explicit outputDirectory pointing to internal framework cache (.next) in vercel.json without silent null replacement", () => {
      fs.writeFileSync(
        path.join(tempDir, "vercel.json"),
        JSON.stringify({ outputDirectory: ".next" })
      );

      const analysis = makeBaseAnalysis({
        primaryFramework: "nextjs",
        packageJson: {
          exists: true,
          valid: true,
          scripts: { build: "next build" },
          dependencies: ["next"],
          devDependencies: []
        }
      });

      const result = inferHostingBuildSettings(analysis, { rootDir: tempDir });

      // Invariant: Never silently overwrite explicit user configuration with null
      expect(result.settings.outputDirectory).toBe(".next");
      expect(result.isUncertain).toBe(true);
      expect(result.validationError).toBeDefined();
      expect(result.validationError).toContain('Invalid explicit output directory in vercel.json: ".next"');
      expect(result.validationError).toContain("internal framework cache directory");
      expect(result.warnings.some((w) => w.includes(".next"))).toBe(true);
    });

    it("rejects explicit publish directory pointing to internal framework cache (.nuxt) in netlify.toml without silent null replacement", () => {
      fs.writeFileSync(
        path.join(tempDir, "netlify.toml"),
        '[build]\npublish = ".nuxt"\n'
      );

      const analysis = makeBaseAnalysis({
        primaryFramework: "nuxt",
        packageJson: {
          exists: true,
          valid: true,
          scripts: { build: "nuxi build" },
          dependencies: ["nuxt"],
          devDependencies: []
        }
      });

      const result = inferHostingBuildSettings(analysis, { rootDir: tempDir });

      // Invariant: Retains configured value, flags uncertain, returns validation error
      expect(result.settings.outputDirectory).toBe(".nuxt");
      expect(result.isUncertain).toBe(true);
      expect(result.validationError).toBeDefined();
      expect(result.validationError).toContain('Invalid explicit output directory in netlify.toml: ".nuxt"');
      expect(result.warnings.some((w) => w.includes(".nuxt"))).toBe(true);
    });

    it("rejects explicit outputDirectory pointing to ./.svelte-kit or .astro in vercel.json", () => {
      fs.writeFileSync(
        path.join(tempDir, "vercel.json"),
        JSON.stringify({ outputDirectory: "./.svelte-kit" })
      );

      const analysis = makeBaseAnalysis({
        primaryFramework: "sveltekit",
        packageJson: {
          exists: true,
          valid: true,
          scripts: { build: "vite build" },
          dependencies: ["@sveltejs/kit"],
          devDependencies: []
        }
      });

      const result = inferHostingBuildSettings(analysis, { rootDir: tempDir });
      expect(result.settings.outputDirectory).toBe("./.svelte-kit");
      expect(result.isUncertain).toBe(true);
      expect(result.validationError).toBeDefined();
      expect(result.validationError).toContain("./.svelte-kit");
    });

    it("sets rootDirectory correctly for monorepo subprojects", () => {
      const analysis = makeBaseAnalysis({
        category: "monorepo",
        subprojects: [
          {
            name: "web-client",
            relativePath: "apps/web",
            category: "web",
            primaryFramework: "react-vite",
            frameworks: ["react-vite"],
            languages: ["typescript"],
            scripts: { build: "vite build" },
            buildScript: "vite build",
            inferredOutputDir: "dist"
          }
        ]
      });

      const result = inferHostingBuildSettings(analysis, { rootDir: tempDir });
      expect(result.settings.rootDirectory).toBe("apps/web");
    });
  });

  // --------------------------------------------------------------------------
  // 4. Provider Error Sanitization & Whitelisting
  // --------------------------------------------------------------------------
  describe("4. Provider Error Sanitization & Whitelisting", () => {
    it("completely discards raw response text and returns whitelisted error code", () => {
      const rawText = JSON.stringify({
        error: {
          code: "FORBIDDEN",
          message: "Bearer ghp_supersecret token rejected for user_1234"
        }
      });

      const result = parseWhitelistedHostingError(403, rawText);
      expect(result.code).toBe("FORBIDDEN");
      expect(result.safeMessage).toContain("permission denied");
      expect(result.safeMessage).not.toContain("ghp_supersecret");
      expect(result.safeMessage).not.toContain("Bearer");
    });

    it("falls back to deterministic status-code-based codes when raw body is invalid or unknown", () => {
      const result401 = parseWhitelistedHostingError(401, "raw unparseable text with secret_token_xyz");
      expect(result401.code).toBe("UNAUTHORIZED");
      expect(result401.safeMessage).toContain("authentication failed");
      expect(result401.safeMessage).not.toContain("secret_token_xyz");

      const result429 = parseWhitelistedHostingError(429, "");
      expect(result429.code).toBe("RATE_LIMITED");
      expect(result429.safeMessage).toContain("rate limit exceeded");
    });
  });

  // --------------------------------------------------------------------------
  // 5. Fail-Closed Malformed Environment Response Guard
  // --------------------------------------------------------------------------
  describe("5. Fail-Closed Malformed Environment Response Guard", () => {
    it("throws typed MALFORMED_PROVIDER_RESPONSE error on non-object / non-array payloads", () => {
      expect(() => assertValidHostingEnvResponse("invalid string")).toThrowError(
        /not a valid JSON object or collection/
      );
      expect(() => assertValidHostingEnvResponse(null)).toThrowError(
        /not a valid JSON object or collection/
      );
      expect(() => assertValidHostingEnvResponse(12345)).toThrowError(
        /not a valid JSON object or collection/
      );
    });

    it("throws when required container property is missing or not an array", () => {
      expect(() => assertValidHostingEnvResponse({}, "envs")).toThrowError(
        /missing required array container "envs"/
      );
      expect(() => assertValidHostingEnvResponse({ envs: "not-an-array" }, "envs")).toThrowError(
        /missing required array container "envs"/
      );
    });

    it("throws when item in collection lacks a valid key string", () => {
      const badCollection = [{ id: "1" }, { id: "2", key: "VALID_KEY" }];
      expect(() => assertValidHostingEnvResponse(badCollection)).toThrowError(
        /missing a valid "key" identifier/
      );
    });

    it("validates well-formed collection and sanitizes metadata while stripping secret values", () => {
      const rawVercelResponse = {
        envs: [
          {
            id: "env_1",
            key: "DATABASE_URL",
            value: "postgres://user:super_secret_password@db.com:5432/main",
            type: "encrypted",
            target: ["production", "preview"],
            configurationId: "cfg_1",
            createdAt: 1700000000000,
            updatedAt: 1700000050000
          },
          {
            id: "env_2",
            key: "NEXT_PUBLIC_API_URL",
            value: "https://api.example.com",
            type: "plain",
            target: ["production"]
          }
        ]
      };

      const validated = assertValidHostingEnvResponse(rawVercelResponse, "envs");
      expect(validated.length).toBe(2);

      const sanitized = sanitizeHostingEnvMetadataList(
        validated,
        (item) => (Array.isArray(item.target) ? (item.target as any) : ["production"]),
        (item) => (item.type as any) ?? "encrypted"
      );

      expect(sanitized.length).toBe(2);
      expect(sanitized[0]?.key).toBe("DATABASE_URL");
      expect(sanitized[0]?.targets).toEqual(["production", "preview"]);

      // Verify 'value' is completely scrubbed from serialized metadata
      const serialized = JSON.stringify(sanitized);
      expect(serialized).not.toContain("super_secret_password");
      expect(serialized).not.toContain("postgres://");
      expect(serialized).not.toContain("https://api.example.com");
      expect(serialized).not.toContain('"value"');
    });
  });
});
