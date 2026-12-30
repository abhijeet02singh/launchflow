import { z } from "zod";
import {
  LaunchFlowError,
  WEB_PROVIDERS,
  type LaunchFlowYamlConfig
} from "@launchflow/core";
import { parseDocument, stringify } from "yaml";

const FORBIDDEN_SECRET_VALUE_REGEX =
  /\b(?:gh[pousr]_[A-Za-z0-9_]{16,255}|github_pat_[A-Za-z0-9_]{16,255}|sk_live_[A-Za-z0-9]{10,}|Bearer\s+[A-Za-z0-9._~+/=-]{8,})\b/i;

const SAFE_BRANCH_OR_PATH_REGEX = /^[A-Za-z0-9._/-]+$/;
const SAFE_BUILD_CMD_REGEX = /^[A-Za-z0-9._/:=\s-]+$/;

export const LaunchFlowYamlSchema = z
  .object({
    name: z.string().min(1),
    project: z.object({
      type: z.enum(["auto", "web", "android", "fullstack-mobile", "backend", "monorepo", "unknown"]),
      framework: z.enum([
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
      ]),
      packageManager: z.enum(["pnpm", "npm", "yarn", "bun", "unknown"])
    }),
    triggers: z.object({
      ci: z.array(z.enum(["push", "pull_request"])).min(1),
      web: z
        .object({
          branches: z
            .array(
              z
                .string()
                .min(1)
                .regex(SAFE_BRANCH_OR_PATH_REGEX, "Branch name contains unsafe characters.")
            )
            .min(1)
        })
        .optional(),
      android: z
        .object({
          manual: z.literal(true)
        })
        .optional()
    }),
    web: z
      .object({
        enabled: z.boolean(),
        provider: z.enum(WEB_PROVIDERS),
        targetDirectory: z
          .string()
          .min(1)
          .regex(SAFE_BRANCH_OR_PATH_REGEX, "Target directory contains unsafe characters."),
        build: z.object({
          command: z
            .string()
            .regex(SAFE_BUILD_CMD_REGEX, "Build command contains unsafe shell metacharacters.")
            .nullable(),
          output: z
            .string()
            .regex(SAFE_BRANCH_OR_PATH_REGEX, "Output directory contains unsafe characters.")
            .nullable()
        })
      })
      .optional(),
    android: z
      .object({
        enabled: z.boolean(),
        provider: z.literal("eas"),
        platform: z.literal("android"),
        targetDirectory: z
          .string()
          .min(1)
          .regex(SAFE_BRANCH_OR_PATH_REGEX, "Target directory contains unsafe characters."),
        profile: z
          .string()
          .min(1)
          .regex(/^[A-Za-z0-9_-]+$/, "EAS profile name contains unsafe characters."),
        artifact: z.literal("apk"),
        applicationId: z
          .string()
          .regex(/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/, "Invalid Android applicationId")
          .optional()
      })
      .optional(),
    release: z
      .object({
        provider: z.literal("github"),
        versioning: z.literal("semantic"),
        changelog: z.boolean(),
        publishApk: z.boolean(),
        syncMetadata: z.boolean()
      })
      .optional()
  })
  .superRefine((cfg, ctx) => {
    const serialized = JSON.stringify(cfg);
    if (FORBIDDEN_SECRET_VALUE_REGEX.test(serialized)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "launchflow.yml must never contain embedded secret values or tokens."
      });
    }

    if (!cfg.web && !cfg.android) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "launchflow.yml must configure at least one pipeline (`web` or `android`)."
      });
    }

    if (cfg.web?.enabled && !cfg.triggers.web) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "When `web.enabled` is true, `triggers.web.branches` must be configured."
      });
    }

    if (cfg.android?.enabled && cfg.triggers.android?.manual !== true) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Android production releases must have `triggers.android.manual: true` so web pushes never trigger APK builds."
      });
    }
  });

/**
 * Validates a LaunchFlowYamlConfig object using Zod.
 */
export function validateLaunchFlowYamlConfig(candidate: unknown): LaunchFlowYamlConfig {
  const res = LaunchFlowYamlSchema.safeParse(candidate);
  if (!res.success) {
    const details = res.error.issues
      .map((i) => `${i.path.join(".") || "config"}: ${i.message}`)
      .join("; ");
    throw new LaunchFlowError(
      `Invalid launchflow.yml configuration: ${details}`,
      "INVALID_LAUNCHFLOW_YAML",
      "Check launchflow.yml schema requirements."
    );
  }
  return res.data as LaunchFlowYamlConfig;
}

/**
 * Parses and validates a YAML string as `LaunchFlowYamlConfig`.
 */
export function parseAndValidateLaunchFlowYaml(yamlText: string): LaunchFlowYamlConfig {
  const doc = parseDocument(yamlText);
  if (doc.errors.length > 0) {
    throw new LaunchFlowError(
      `YAML syntax error in launchflow.yml: ${doc.errors[0]?.message ?? "invalid YAML"}`,
      "YAML_SYNTAX_ERROR"
    );
  }
  return validateLaunchFlowYamlConfig(doc.toJS());
}

/**
 * Serializes a validated `LaunchFlowYamlConfig` deterministically with normalized LF line endings.
 */
export function serializeLaunchFlowYaml(config: LaunchFlowYamlConfig): string {
  const validated = validateLaunchFlowYamlConfig(config);
  const rawYaml = stringify(validated, {
    indent: 2,
    lineWidth: 0
  });
  return `# Generated by LaunchFlow — Universal Automation Engine\n# Web and Android pipelines are strictly isolated.\n\n${rawYaml.replace(/\r\n/g, "\n")}`;
}

