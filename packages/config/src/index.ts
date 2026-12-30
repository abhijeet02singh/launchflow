import { z } from "zod";
import {
  ANDROID_PROVIDERS,
  LaunchFlowError,
  VALID_INIT_TARGETS,
  WEB_PROVIDERS,
  type SetupPlan
} from "@launchflow/core";

export const PACKAGE_NAME = "@launchflow/config" as const;
export const IMPLEMENTED = true as const;

const FORBIDDEN_SECRET_VALUE_REGEX =
  /\b(?:gh[pousr]_[A-Za-z0-9_]{16,255}|github_pat_[A-Za-z0-9_]{16,255}|sk_live_[A-Za-z0-9]{10,}|Bearer\s+[A-Za-z0-9._~+/=-]{8,})\b/i;

export const PlannedFileActionSchema = z.object({
  path: z.string().min(1),
  action: z.enum(["create", "keep-existing"]),
  pipeline: z.enum(["shared", "web", "android"]),
  purpose: z.string().min(1)
});

export const SecretChecklistItemSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .regex(
        /^[A-Z][A-Z0-9_]*$/,
        "Secret checklist name must be an uppercase environment variable identifier (e.g. VERCEL_TOKEN) and never a raw secret value."
      ),
    pipeline: z.enum(["web", "android"]),
    provider: z.string().min(1),
    description: z.string().min(1),
    whereToConfigure: z.string().min(1)
  })
  .superRefine((item, ctx) => {
    if (
      FORBIDDEN_SECRET_VALUE_REGEX.test(item.description) ||
      FORBIDDEN_SECRET_VALUE_REGEX.test(item.whereToConfigure)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Secret checklist item "${item.name}" appears to contain a raw secret value, which is strictly prohibited.`
      });
    }
  });

export const SetupPrerequisiteItemSchema = z.object({
  id: z.string().min(1),
  pipeline: z.enum(["shared", "web", "android"]),
  description: z.string().min(1),
  status: z.enum(["satisfied", "action-required"]),
  remediation: z.string().optional()
});

export const WebSetupPipelinePlanSchema = z.object({
  pipelineId: z.literal("web"),
  triggerType: z.literal("branch-push-or-manual"),
  provider: z.enum(WEB_PROVIDERS),
  providerDisplayName: z.string().min(1),
  targetDirectory: z.string().min(1),
  deploymentBranch: z.string().min(1),
  buildCommand: z.string().nullable(),
  outputDirectory: z.string().nullable(),
  lintScript: z.string().nullable(),
  typecheckScript: z.string().nullable(),
  testScript: z.string().nullable(),
  generateGitHubAction: z.boolean(),
  workflowFile: z.string().min(1),
  plannedFiles: z.array(PlannedFileActionSchema),
  requiredCommands: z.array(z.string()),
  prerequisites: z.array(SetupPrerequisiteItemSchema),
  secretsChecklist: z.array(SecretChecklistItemSchema)
});

export const AndroidSetupPipelinePlanSchema = z
  .object({
    pipelineId: z.literal("android"),
    triggerType: z.literal("explicit-release-only"),
    provider: z.enum(ANDROID_PROVIDERS),
    providerDisplayName: z.string().min(1),
    targetDirectory: z.string().min(1),
    buildProfile: z.string().min(1),
    artifactType: z.literal("apk"),
    applicationId: z.string().nullable(),
    versionName: z.string().nullable(),
    versionCode: z.number().int().positive().nullable(),
    publishToGitHubReleases: z.boolean(),
    syncReleaseMetadata: z.boolean(),
    generateGitHubAction: z.boolean(),
    workflowFile: z.string().min(1),
    plannedFiles: z.array(PlannedFileActionSchema),
    requiredCommands: z.array(z.string()),
    prerequisites: z.array(SetupPrerequisiteItemSchema),
    secretsChecklist: z.array(SecretChecklistItemSchema)
  })
  .superRefine((androidPlan, ctx) => {
    if (androidPlan.provider !== "eas") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Android provider "${androidPlan.provider}" is not implemented in Phase 3/4 and cannot produce an executable Android pipeline plan.`
      });
    }
  });

export const SetupPlanSchema = z
  .object({
    schemaVersion: z.literal("1.0"),
    createdAt: z.string().min(1),
    status: z.enum(["ready", "incomplete-prerequisites", "unsupported", "cancelled"]),
    mode: z.enum(["interactive", "non-interactive"]),
    projectSummary: z.object({
      name: z.string().min(1),
      rootDir: z.string().min(1),
      category: z.enum(["web", "android", "fullstack-mobile", "backend", "monorepo", "unknown"]),
      primaryFramework: z.string().min(1),
      frameworks: z.array(z.string().min(1)),
      packageManager: z.enum(["pnpm", "npm", "yarn", "bun", "unknown"]),
      isMonorepo: z.boolean(),
      isGitRepo: z.boolean(),
      currentBranch: z.string().nullable(),
      githubRepo: z.string().nullable()
    }),
    selectedTarget: z.enum(VALID_INIT_TARGETS).nullable(),
    webPipeline: WebSetupPipelinePlanSchema.optional(),
    androidPipeline: AndroidSetupPipelinePlanSchema.optional(),
    requiredWorkflows: z.array(z.string()),
    plannedFiles: z.array(PlannedFileActionSchema),
    requiredCommands: z.array(z.string()),
    prerequisites: z.array(SetupPrerequisiteItemSchema),
    secretsChecklist: z.array(SecretChecklistItemSchema),
    warnings: z.array(z.string()),
    unsupportedCapabilities: z.array(z.string()),
    plannedActions: z.array(z.string())
  })
  .superRefine((plan, ctx) => {
    if (plan.status === "cancelled") {
      if (
        plan.plannedActions.length > 0 ||
        plan.requiredWorkflows.length > 0 ||
        plan.plannedFiles.length > 0
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "A cancelled SetupPlan must not contain plannedActions, requiredWorkflows, or plannedFiles."
        });
      }
      return;
    }

    if (plan.status === "unsupported") {
      if (plan.requiredWorkflows.length > 0 || plan.plannedActions.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "An unsupported SetupPlan cannot produce executable workflows or planned actions."
        });
      }
      if (plan.unsupportedCapabilities.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "An unsupported SetupPlan must explain why in unsupportedCapabilities."
        });
      }
      return;
    }

    if (plan.selectedTarget === "web") {
      if (!plan.webPipeline) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Target "web" requires a populated webPipeline.'
        });
      }
      if (plan.androidPipeline !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Target "web" must not contain an androidPipeline.'
        });
      }
    } else if (plan.selectedTarget === "android") {
      if (!plan.androidPipeline) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Target "android" requires a populated androidPipeline.'
        });
      }
      if (plan.webPipeline !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Target "android" must not contain a webPipeline.'
        });
      }
    } else if (plan.selectedTarget === "both") {
      if (!plan.webPipeline || !plan.androidPipeline) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Target "both" requires both independent webPipeline and androidPipeline plans.'
        });
      }
    } else {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "An active SetupPlan must specify selectedTarget ('web', 'android', or 'both')."
      });
    }
  });

export function validateSetupPlan(candidate: unknown): SetupPlan {
  const parsed = SetupPlanSchema.safeParse(candidate);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join(".") || "plan"}: ${i.message}`).join("; ");
    throw new LaunchFlowError(
      `Invalid SetupPlan model: ${details}`,
      "INVALID_SETUP_PLAN",
      "Ensure target pipelines, provider compatibility, and secret checklist rules are satisfied."
    );
  }
  return parsed.data as SetupPlan;
}

export {
  LaunchFlowYamlSchema,
  parseAndValidateLaunchFlowYaml,
  serializeLaunchFlowYaml,
  validateLaunchFlowYamlConfig
} from "./launchflow-yaml-schema.js";

export {
  PINNED_GITHUB_ACTIONS,
  computeSha256,
  generateConfigBundleFromPlan
} from "./config-generator.js";

export {
  MIN_CUSTOM_SECRET_LENGTH,
  assertNoSecretValues,
  collectEnvironmentSecretValues,
  containsSecretValue,
  findSecretValuePath
} from "./secret-guards.js";
