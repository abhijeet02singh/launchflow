import fs from "node:fs";
import path from "node:path";
import {
  LaunchFlowError,
  type AuthorizedMutationCapability,
  type AuthorizedUnlinkCapability,
  type BackendHostingBuildSettings,
  type DiscoveredRemoteResource,
  type HostingEnvironmentTarget,
  type MutationExecutionResult,
  type PlannedFileMutation,
  type PlannedRemoteMutation,
  type PrerequisiteStatus,
  type ProjectAnalysis,
  type SecretRequirement,
  type SetupContext,
  type SetupPlanInput,
  type SetupProviderAdapter,
  type SetupProviderCapabilities,
  type SetupProviderCategory
} from "@launchflow/core";
import { redactSecrets } from "@launchflow/logger";
import {
  classifyHostingEnvironmentVariable,
  inferBackendHostingBuildSettings,
  isPublicSecretExplicitlyConfirmed
} from "@launchflow/setup-engine";
import { RenderRestClient } from "./render-rest-client.js";
import type {
  RenderCreateServiceInput,
  RenderLinkageMetadata,
  RenderOwner,
  RenderService,
  RenderSetupAdapterOptions,
  RenderSetupClientInterface,
  RenderUpdateServiceInput
} from "./types.js";

/**
 * Validates whether an explicit replacement authorization was provided for an existing environment variable.
 * Rejects global wildcards and provider-wide flags.
 * Requires exact service, variable key, and target-environment binding:
 * "allow-env-replacement:<SERVICE_ID>:<KEY>:<TARGET_ENV> === 'true'".
 */
export function isEnvReplacementExplicitlyAuthorized(
  serviceId: string,
  key: string,
  targetEnvironment: HostingEnvironmentTarget,
  selectedProviders: Readonly<Record<string, string>>
): boolean {
  if (!serviceId || !key || !targetEnvironment || !selectedProviders) {
    return false;
  }
  const confirmationKey = `allow-env-replacement:${serviceId.trim()}:${key.trim()}:${targetEnvironment.trim()}`;
  return selectedProviders[confirmationKey] === "true";
}

/**
 * Inspects a workspace for existing local Render linkage metadata in .render/service.json.
 */
export function inspectLocalRenderService(projectRoot: string): RenderLinkageMetadata | null {
  if (!projectRoot) {
    return null;
  }
  const configPath = path.join(projectRoot, ".render", "service.json");
  if (!fs.existsSync(configPath)) {
    return null;
  }

  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (
      raw &&
      raw.schemaVersion === "1.0" &&
      typeof raw.serviceId === "string" &&
      typeof raw.ownerId === "string"
    ) {
      return {
        schemaVersion: "1.0",
        serviceId: raw.serviceId,
        ownerId: raw.ownerId,
        serviceType: typeof raw.serviceType === "string" ? raw.serviceType : "web_service",
        serviceName: typeof raw.serviceName === "string" ? raw.serviceName : undefined,
        repo: typeof raw.repo === "string" ? raw.repo : undefined,
        branch: typeof raw.branch === "string" ? raw.branch : undefined,
        rootDir: typeof raw.rootDir === "string" ? raw.rootDir : undefined,
        targetEnvironment:
          raw.targetEnvironment === "production" ||
          raw.targetEnvironment === "preview" ||
          raw.targetEnvironment === "development"
            ? raw.targetEnvironment
            : undefined,
        linkedAt: typeof raw.linkedAt === "number" ? raw.linkedAt : Date.now()
      };
    }
    return null;
  } catch {
    return null;
  }
}

export class RenderSetupAdapter implements SetupProviderAdapter {
  public readonly id = "render" as const;
  public readonly displayName = "Render" as const;
  public readonly category: SetupProviderCategory = "backend-hosting";

  public readonly capabilities: SetupProviderCapabilities = {
    supportsReadOnlyDiscovery: true,
    supportsLocalConfigGen: true,
    supportsLocalLinkageFile: true,
    supportsRemoteResourceCreation: true,
    supportsRemoteSecretProvisioning: true,
    supportsRemoteUnlink: true
  };

  private readonly _options: RenderSetupAdapterOptions;

  constructor(options: RenderSetupAdapterOptions = {}) {
    this._options = options;
  }

  private _resolveClient(context: SetupContext): RenderSetupClientInterface {
    if (this._options.client) {
      return this._options.client;
    }

    const apiKey = process.env["RENDER_API_KEY"]?.trim();

    if (!apiKey) {
      throw new LaunchFlowError(
        "Render API key not found in environment. Set RENDER_API_KEY.",
        "RENDER_API_KEY_MISSING",
        "Set RENDER_API_KEY in environment or configure via LaunchFlow credential broker."
      );
    }

    return new RenderRestClient({
      apiKey,
      timeoutMs: context.timeoutMs ?? 15000
    });
  }

  // ==========================================================================
  // 1. Prerequisites Check & Authentication
  // ==========================================================================

  public async checkPrerequisites(context: SetupContext): Promise<PrerequisiteStatus> {
    const apiKey = process.env["RENDER_API_KEY"]?.trim() || this._options.client?.apiKey;

    if (!apiKey) {
      return {
        ready: false,
        cliInstalled: true,
        authenticated: false,
        accountIdentity: null,
        missingPrerequisites: [
          "Render API key missing. Set RENDER_API_KEY in environment or credential broker."
        ]
      };
    }

    try {
      const client = this._resolveClient(context);
      const owners = await client.getOwners();

      if (owners.length === 0) {
        return {
          ready: false,
          cliInstalled: true,
          authenticated: true,
          accountIdentity: null,
          missingPrerequisites: [
            "Authenticated with Render, but no owners or workspaces are accessible with this API key."
          ]
        };
      }

      const primaryOwner = owners[0]!;
      const accountIdentity = `${primaryOwner.name} (${primaryOwner.email || primaryOwner.id}) [${primaryOwner.type}]`;

      const explicitOwnerId =
        this._options.ownerId ??
        process.env["RENDER_OWNER_ID"]?.trim();

      if (owners.length > 1 && !explicitOwnerId) {
        return {
          ready: false,
          cliInstalled: true,
          authenticated: true,
          accountIdentity: `${accountIdentity} (Multiple workspaces available: ${owners.map((o) => `${o.name} [${o.id}]`).join(", ")}. Specify RENDER_OWNER_ID to target a specific workspace).`,
          missingPrerequisites: [
            `User belongs to multiple Render workspaces (${owners.map((o) => `${o.name} (${o.id})`).join(", ")}). RENDER_OWNER_ID must be explicitly set.`
          ]
        };
      }

      if (explicitOwnerId) {
        const found = owners.find((o) => o.id === explicitOwnerId || o.name === explicitOwnerId);
        if (!found) {
          return {
            ready: false,
            cliInstalled: true,
            authenticated: true,
            accountIdentity,
            missingPrerequisites: [
              `Workspace with RENDER_OWNER_ID "${explicitOwnerId}" not found in accessible Render workspaces (${owners.map((o) => `${o.name} [${o.id}]`).join(", ")}).`
            ]
          };
        }
        return {
          ready: true,
          cliInstalled: true,
          authenticated: true,
          accountIdentity: `${found.name} (${found.email || found.id}) [${found.type}]`,
          missingPrerequisites: []
        };
      }

      return {
        ready: true,
        cliInstalled: true,
        authenticated: true,
        accountIdentity,
        missingPrerequisites: []
      };
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      return {
        ready: false,
        cliInstalled: true,
        authenticated: false,
        accountIdentity: null,
        missingPrerequisites: [`Render authentication failed: ${redactSecrets(errMsg)}`]
      };
    }
  }

  // ==========================================================================
  // 2. Service Discovery
  // ==========================================================================

  public async listExistingProjects(context: SetupContext): Promise<readonly DiscoveredRemoteResource[]> {
    const client = this._resolveClient(context);
    try {
      const explicitOwnerId =
        this._options.ownerId ??
        process.env["RENDER_OWNER_ID"]?.trim();

      const services = await client.listServices({ ownerId: explicitOwnerId });

      const resources: DiscoveredRemoteResource[] = [];
      for (const s of services) {
        resources.push({
          id: s.id,
          name: s.name,
          url: `https://dashboard.render.com/web/${s.id}`
        });
      }

      return resources;
    } catch (err: unknown) {
      throw new LaunchFlowError(
        `Failed to list Render services: ${err instanceof Error ? err.message : String(err)}`,
        "RENDER_DISCOVERY_FAILED",
        "Verify network connectivity and Render API key permissions."
      );
    }
  }

  // ==========================================================================
  // 3. Local Linkage Planning (.render/service.json)
  // ==========================================================================

  public async planLocalFiles(
    input: SetupPlanInput,
    context: SetupContext
  ): Promise<readonly PlannedFileMutation[]> {
    const existingLinkage = inspectLocalRenderService(context.canonicalProjectRoot);
    const serviceId = input.selectedProviders["render:service-id"];
    const serviceName =
      input.selectedProviders["render:service-name"] ??
      path.basename(context.canonicalProjectRoot);
    const ownerId =
      input.selectedProviders["render:owner-id"] ??
      this._options.ownerId ??
      process.env["RENDER_OWNER_ID"]?.trim() ??
      "";

    // Relink protection: If local linkage already exists and points to a different service,
    // require explicit authorization via "render:authorize-relink: 'true'".
    if (existingLinkage && serviceId && existingLinkage.serviceId !== serviceId) {
      const isRelinkAuthorized = input.selectedProviders["render:authorize-relink"] === "true";
      if (!isRelinkAuthorized) {
        throw new LaunchFlowError(
          `Local repository is already linked to Render service "${existingLinkage.serviceId}". ` +
          `Relinking to "${serviceId}" requires explicit authorization flag "render:authorize-relink: 'true'".`,
          "RELINK_UNAUTHORIZED"
        );
      }
    }

    const targetEnv: HostingEnvironmentTarget =
      (input.selectedProviders["render:env-target"] as HostingEnvironmentTarget) ?? "production";

    const effectiveServiceId = serviceId ?? `pending-service-${serviceName}`;
    const linkageMetadata: RenderLinkageMetadata = {
      schemaVersion: "1.0",
      serviceId: effectiveServiceId,
      ownerId: ownerId || "pending-owner",
      serviceType: "web_service",
      serviceName,
      repo: input.selectedProviders["render:repo"],
      branch: input.selectedProviders["render:branch"],
      rootDir: input.selectedProviders["render:root-dir"],
      targetEnvironment: targetEnv,
      linkedAt: Date.now()
    };

    const relativeConfigPath = path.join(".render", "service.json").replace(/\\/g, "/");

    return [
      {
        relativePath: relativeConfigPath,
        classification: "local-linkage",
        operation: existingLinkage ? "modify" : "create",
        content: JSON.stringify(linkageMetadata, null, 2) + "\n",
        description: `Write local Render linkage metadata to ${relativeConfigPath}`
      }
    ];
  }

  // ==========================================================================
  // 4. Remote Mutations Planning
  // ==========================================================================

  public async planRemoteMutations(
    input: SetupPlanInput,
    context: SetupContext
  ): Promise<readonly PlannedRemoteMutation[]> {
    const mutations: PlannedRemoteMutation[] = [];
    const serviceId = input.selectedProviders["render:service-id"];
    const serviceName =
      input.selectedProviders["render:service-name"] ??
      path.basename(context.canonicalProjectRoot);
    const ownerId =
      input.selectedProviders["render:owner-id"] ??
      this._options.ownerId ??
      process.env["RENDER_OWNER_ID"]?.trim() ??
      "";

    // 1. Service Creation or Connection
    let effectiveServiceId = serviceId;
    if (!effectiveServiceId) {
      const selectedPlan = input.selectedProviders["render:plan"];
      if (!selectedPlan || selectedPlan.trim().length === 0) {
        throw new LaunchFlowError(
          "[PLAN_SELECTION_REQUIRED] Explicit plan selection ('free' or paid tier) is required for Render service creation. Specify 'render:plan'.",
          "RENDER_PLAN_SELECTION_REQUIRED",
          "Set 'render:plan' explicitly in selectedProviders (e.g., 'free', 'starter', 'standard', 'pro', 'pro_plus')."
        );
      }
      const planTier = selectedPlan.trim().toLowerCase();

      mutations.push({
        id: `render:create-service:${serviceName}:${planTier}`,
        providerId: "render",
        operationKind: "create-backend-service",
        targetResourceId: `render:service:${serviceName}:${planTier}`,
        description: `Create new Render web service "${serviceName}" with explicit plan "${planTier}" under owner "${ownerId || "default"}"`,
        isDestructive: false
      });
      effectiveServiceId = `pending-service-${serviceName}`;
    } else {
      mutations.push({
        id: `render:connect-service:${effectiveServiceId}`,
        providerId: "render",
        operationKind: "connect-backend-service",
        targetResourceId: `render:service:${effectiveServiceId}`,
        description: `Connect local workspace to existing Render service "${effectiveServiceId}"`,
        isDestructive: false
      });
    }

    // 2. Service Build & Runtime Configuration Updates
    const analysis = (context as unknown as { readonly analysis?: ProjectAnalysis }).analysis;
    const targetEnv: HostingEnvironmentTarget =
      (input.selectedProviders["render:env-target"] as HostingEnvironmentTarget) ?? "production";

    if (analysis) {
      const buildInference = inferBackendHostingBuildSettings(analysis, {
        rootDir: context.canonicalProjectRoot
      });

      if (buildInference.settings.runtime !== "unknown") {
        const selectedPlan = input.selectedProviders["render:plan"];
        const planTier = selectedPlan ? selectedPlan.trim().toLowerCase() : undefined;
        mutations.push({
          id: `render:config:${effectiveServiceId}:${targetEnv}`,
          providerId: "render",
          operationKind: "update-backend-config",
          targetResourceId: `render:config:${effectiveServiceId}:${targetEnv}`,
          description:
            `Update Render backend configuration for service "${effectiveServiceId}" on "${targetEnv}": ` +
            `runtime="${buildInference.settings.runtime}", ` +
            (planTier ? `plan="${planTier}", ` : "") +
            `start="${buildInference.settings.startCommand ?? "default"}", ` +
            `build="${buildInference.settings.buildCommand ?? "none"}", ` +
            `root="${buildInference.settings.rootDirectory ?? "/"}"`,
          isDestructive: false
        });
      }

      // 3. Public-Secret Warning & Confirmation Check
      const rawAnalysis = analysis as unknown as {
        readonly environment?: { readonly variables?: readonly { readonly name: string; readonly sensitive?: boolean }[] };
      };
      if (rawAnalysis.environment?.variables) {
        for (const v of rawAnalysis.environment.variables) {
          const classification = classifyHostingEnvironmentVariable(v.name, targetEnv);
          if (classification.warning?.requiresExplicitConfirmation) {
            const isConfirmed = isPublicSecretExplicitlyConfirmed(
              v.name,
              targetEnv,
              input.selectedProviders
            );
            if (!isConfirmed) {
              throw new LaunchFlowError(
                `[PUBLIC_SECRET_UNCONFIRMED] Public-prefixed sensitive variable "${v.name}" targeted for ${targetEnv} requires explicit confirmation via ` +
                `"allow-public-secret:${v.name}:${targetEnv}". It will be bundled into public client assets.`,
                "PUBLIC_SECRET_UNCONFIRMED"
              );
            }
          }
        }
      }

      // 4. Plan Environment Variables
      const envCandidateKeys = new Set<string>();
      for (const envKey of buildInference.settings.environmentRequirements) {
        envCandidateKeys.add(envKey);
      }
      if (rawAnalysis.environment?.variables) {
        for (const v of rawAnalysis.environment.variables) {
          envCandidateKeys.add(v.name);
        }
      }
      const envVarsCsv = input.selectedProviders["render:env-vars"];
      if (envVarsCsv) {
        for (const k of envVarsCsv.split(",").map((s) => s.trim()).filter(Boolean)) {
          envCandidateKeys.add(k);
        }
      }

      for (const envKey of envCandidateKeys) {
        const isDelete = input.selectedProviders[`delete-env:${envKey}`] === "true";
        if (isDelete) {
          mutations.push({
            id: `render:delete-env:${effectiveServiceId}:${targetEnv}/${envKey}`,
            providerId: "render",
            operationKind: "delete-env-var",
            targetResourceId: `render:env:${effectiveServiceId}:${targetEnv}/${envKey}`,
            description: `Delete environment variable "${envKey}" from Render service "${effectiveServiceId}" on "${targetEnv}"`,
            isDestructive: true
          });
        } else {
          mutations.push({
            id: `render:set-env:${effectiveServiceId}:${targetEnv}/${envKey}`,
            providerId: "render",
            operationKind: "add-env-var",
            targetResourceId: `render:env:${effectiveServiceId}:${targetEnv}/${envKey}`,
            description: `Set environment variable "${envKey}" on Render service "${effectiveServiceId}" on "${targetEnv}"`,
            isDestructive: false
          });
        }
      }
    }

    return mutations;
  }

  // ==========================================================================
  // 5. Secret Requirements
  // ==========================================================================

  public getSecretRequirements(input: SetupPlanInput): readonly SecretRequirement[] {
    const requirements: SecretRequirement[] = [
      {
        key: "RENDER_API_KEY",
        providerId: "render",
        description: "Render API key used to authenticate REST API operations.",
        requiredFor: "hosting-env-var",
        whereToAcquire: "Generate in Render Dashboard -> Account Settings -> API Keys."
      }
    ];

    const envKeys = new Set<string>();
    const envVarsCsv = input.selectedProviders["render:env-vars"];
    if (envVarsCsv) {
      envVarsCsv
        .split(",")
        .map((k) => k.trim())
        .filter(Boolean)
        .forEach((k) => envKeys.add(k));
    }

    for (const [key, val] of Object.entries(input.selectedProviders)) {
      if (key.startsWith("require-secret:") && val === "true") {
        envKeys.add(key.replace(/^require-secret:/, ""));
      }
    }

    for (const envKey of envKeys) {
      requirements.push({
        key: envKey,
        providerId: "render",
        description: `Ephemeral environment variable secret for "${envKey}" on Render.`,
        requiredFor: "hosting-env-var",
        whereToAcquire: "Provide the secret value securely during setup session."
      });
    }

    return requirements;
  }

  // ==========================================================================
  // 6. Capability-Bound Mutation Execution
  // ==========================================================================

  public async executeApprovedMutation(
    mutation: PlannedRemoteMutation,
    capability: AuthorizedMutationCapability,
    ephemeralSecret: string | null,
    context: SetupContext
  ): Promise<MutationExecutionResult> {
    const client = this._resolveClient(context);

    // 1. Mandatory capability checks
    if (capability.providerId !== "render") {
      throw new LaunchFlowError(
        `[CAPABILITY_PROVIDER_MISMATCH] Capability provider mismatch: expected "render", received "${capability.providerId}".`,
        "CAPABILITY_PROVIDER_MISMATCH"
      );
    }

    if (path.resolve(capability.canonicalProjectRoot) !== path.resolve(context.canonicalProjectRoot)) {
      throw new LaunchFlowError(
        `[CAPABILITY_ROOT_MISMATCH] Capability canonical project root mismatch: expected "${context.canonicalProjectRoot}", received "${capability.canonicalProjectRoot}".`,
        "CAPABILITY_ROOT_MISMATCH"
      );
    }

    if (capability.mutationId !== mutation.id) {
      throw new LaunchFlowError(
        `[CAPABILITY_MUTATION_MISMATCH] Capability mutationId "${capability.mutationId}" does not match mutation ID "${mutation.id}".`,
        "CAPABILITY_MUTATION_MISMATCH"
      );
    }

    if (capability.operationKind !== mutation.operationKind) {
      throw new LaunchFlowError(
        `[CAPABILITY_OPERATION_MISMATCH] Capability operationKind "${capability.operationKind}" does not match mutation operationKind "${mutation.operationKind}".`,
        "CAPABILITY_OPERATION_MISMATCH"
      );
    }

    if (capability.targetResourceId !== mutation.targetResourceId) {
      throw new LaunchFlowError(
        `[CAPABILITY_RESOURCE_MISMATCH] Capability targetResourceId "${capability.targetResourceId}" does not match mutation targetResourceId "${mutation.targetResourceId}".`,
        "CAPABILITY_RESOURCE_MISMATCH"
      );
    }

    // Check environment binding
    if (capability.targetEnvironment) {
      const allowedEnvs: HostingEnvironmentTarget[] = ["production", "preview", "development"];
      if (!allowedEnvs.includes(capability.targetEnvironment)) {
        throw new LaunchFlowError(
          `[CAPABILITY_ENVIRONMENT_MISMATCH] Capability targetEnvironment "${capability.targetEnvironment}" is not supported by Render.`,
          "CAPABILITY_ENVIRONMENT_MISMATCH"
        );
      }
    }

    // Strict cross-environment capability verification immediately before transmission
    if (
      mutation.operationKind === "update-backend-config" ||
      mutation.operationKind === "add-env-var" ||
      mutation.operationKind === "update-env-var" ||
      mutation.operationKind === "delete-env-var"
    ) {
      let mutationEnvId = "";
      if (mutation.operationKind === "update-backend-config") {
        const raw = mutation.targetResourceId.replace(/^render:config:/, "");
        if (raw.includes(":")) {
          mutationEnvId = raw.split(":")[1] ?? "";
        }
      } else {
        const raw = mutation.targetResourceId.replace(/^render:env:/, "");
        const [svcPart] = raw.split("/");
        if (svcPart && svcPart.includes(":")) {
          mutationEnvId = svcPart.split(":")[1] ?? "";
        }
      }

      if (mutationEnvId) {
        const envLower = mutationEnvId.toLowerCase();
        const capLower = capability.targetEnvironment.toLowerCase();

        // Exact match check
        if (
          (envLower === "production" || envLower === "preview" || envLower === "development") &&
          envLower !== capLower
        ) {
          throw new LaunchFlowError(
            `[CAPABILITY_ENVIRONMENT_MISMATCH] Capability target environment mismatch: mutation targets environment "${mutationEnvId}", but capability was issued for "${capability.targetEnvironment}".`,
            "CAPABILITY_ENVIRONMENT_MISMATCH"
          );
        }

        // Semantic protection: preview or dev capability cannot mutate production environment ID
        if (
          (envLower.includes("prod") || envLower.includes("production")) &&
          capLower !== "production"
        ) {
          throw new LaunchFlowError(
            `[CAPABILITY_ENVIRONMENT_MISMATCH] Cross-environment capability violation: capability for "${capability.targetEnvironment}" cannot authorize mutation on production environment "${mutationEnvId}".`,
            "CAPABILITY_ENVIRONMENT_MISMATCH"
          );
        }

        // Semantic protection: production capability cannot mutate non-production environment ID
        if (
          capLower === "production" &&
          (envLower.includes("prev") || envLower.includes("preview") || envLower.includes("dev") || envLower.includes("staging"))
        ) {
          throw new LaunchFlowError(
            `[CAPABILITY_ENVIRONMENT_MISMATCH] Cross-environment capability violation: capability for "production" cannot authorize mutation on non-production environment "${mutationEnvId}".`,
            "CAPABILITY_ENVIRONMENT_MISMATCH"
          );
        }
      }

      // Single-service multi-environment conflict check against local linkage
      const localLinkage = inspectLocalRenderService(context.canonicalProjectRoot);
      if (localLinkage && localLinkage.serviceId) {
        let targetServiceId = "";
        if (mutation.operationKind === "update-backend-config") {
          targetServiceId = mutation.targetResourceId.replace(/^render:config:/, "").split(":")[0]!;
        } else {
          const raw = mutation.targetResourceId.replace(/^render:env:/, "");
          targetServiceId = raw.split("/")[0]!.split(":")[0]!;
        }

        if (targetServiceId === localLinkage.serviceId) {
          const linkedEnv = localLinkage.targetEnvironment ?? "production";
          if (linkedEnv !== capability.targetEnvironment) {
            throw new LaunchFlowError(
              `[CAPABILITY_ENVIRONMENT_MISMATCH] Single-service multi-environment conflict: Render service "${localLinkage.serviceId}" is linked to environment "${linkedEnv}". Render services cannot simultaneously host multiple environments. A separate Render service instance is required for "${capability.targetEnvironment}".`,
              "CAPABILITY_ENVIRONMENT_MISMATCH"
            );
          }
        }
      }
    }

    try {
      switch (mutation.operationKind) {
        case "create-backend-service": {
          // targetResourceId format: render:service:${ownerId}/${serviceName}:${planTier} or render:service:${serviceName}:${planTier}
          const raw = mutation.targetResourceId.replace(/^render:service:/, "");
          let serviceName = raw;
          let explicitPlan: string | undefined;
          let resourceOwnerId: string | undefined;

          if (raw.includes("/")) {
            const [ownerPart, nameAndPlan] = raw.split("/");
            resourceOwnerId = ownerPart;
            const [namePart, planPart] = nameAndPlan!.split(":");
            serviceName = namePart!;
            explicitPlan = planPart;
          } else {
            const parts = raw.split(":");
            serviceName = parts[0]!;
            explicitPlan = parts[1];
          }

          explicitPlan =
            explicitPlan ??
            (context as unknown as { readonly selectedProviders?: Record<string, string> }).selectedProviders?.["render:plan"];

          if (!explicitPlan || explicitPlan.trim().length === 0) {
            throw new LaunchFlowError(
              "[PLAN_SELECTION_REQUIRED] Explicit plan selection ('free' or paid tier) is required for Render service creation. Specify 'render:plan'.",
              "RENDER_PLAN_SELECTION_REQUIRED",
              "Specify 'render:plan' explicitly in selectedProviders (e.g. 'free', 'starter', 'standard', 'pro', 'pro_plus')."
            );
          }
          const planTier = explicitPlan.trim().toLowerCase();

          const explicitOwnerId =
            resourceOwnerId && resourceOwnerId !== "default"
              ? resourceOwnerId
              : this._options.ownerId ?? process.env["RENDER_OWNER_ID"]?.trim();

          let ownerId = explicitOwnerId;
          if (!ownerId) {
            const owners = await client.getOwners();
            if (owners.length === 0) {
              throw new LaunchFlowError(
                "No Render owners accessible with current API key.",
                "RENDER_NO_OWNERS"
              );
            }
            ownerId = owners[0]!.id;
          }

          const analysis = (context as unknown as { readonly analysis?: ProjectAnalysis }).analysis;
          let buildSettings: BackendHostingBuildSettings | undefined;
          if (analysis) {
            try {
              const buildInference = inferBackendHostingBuildSettings(analysis, {
                rootDir: context.canonicalProjectRoot
              });
              buildSettings = buildInference.settings;
            } catch {
              // ignore
            }
          }

          const runtimeEnv = buildSettings?.runtime !== "unknown" ? (buildSettings?.runtime ?? "node") : "node";

          const createInput: RenderCreateServiceInput = {
            type: "web_service",
            name: serviceName,
            ownerId: ownerId.trim(),
            serviceDetails: {
              env: runtimeEnv,
              plan: planTier,
              buildCommand: buildSettings?.buildCommand ?? undefined,
              startCommand: buildSettings?.startCommand ?? undefined,
              healthCheckPath: buildSettings?.healthCheck?.path ?? undefined
            }
          };

          const service = await client.createService(createInput);

          return {
            success: true,
            resourceId: service.id,
            reconciliationNeeded: false
          };
        }

        case "connect-backend-service": {
          // targetResourceId format: render:service:${serviceId}
          const raw = mutation.targetResourceId.replace(/^render:service:/, "");
          const serviceId = raw.split(":")[0]!;
          const service = await client.getService(serviceId);

          if (!service) {
            return {
              success: false,
              resourceId: mutation.targetResourceId,
              error: `Render service "${serviceId}" was not found.`,
              reconciliationNeeded: false
            };
          }

          return {
            success: true,
            resourceId: service.id,
            reconciliationNeeded: false
          };
        }

        case "update-backend-config": {
          // targetResourceId format: render:config:${serviceId}:${targetEnv} or render:config:${serviceId}
          const raw = mutation.targetResourceId.replace(/^render:config:/, "");
          const serviceId = raw.split(":")[0]!;

          const analysis = (context as unknown as { readonly analysis?: ProjectAnalysis }).analysis;
          let buildSettings: BackendHostingBuildSettings | undefined;
          if (analysis) {
            try {
              const buildInference = inferBackendHostingBuildSettings(analysis, {
                rootDir: context.canonicalProjectRoot
              });
              buildSettings = buildInference.settings;
            } catch {
              // fallback
            }
          }

          const updateInput: RenderUpdateServiceInput = {
            serviceDetails: {
              buildCommand: buildSettings?.buildCommand ?? undefined,
              startCommand: buildSettings?.startCommand ?? undefined,
              healthCheckPath: buildSettings?.healthCheck?.path ?? undefined,
              env: buildSettings?.runtime !== "unknown" ? buildSettings?.runtime : undefined
            }
          };

          await client.updateService(serviceId, updateInput);

          return {
            success: true,
            resourceId: mutation.targetResourceId,
            reconciliationNeeded: false
          };
        }

        case "add-env-var":
        case "update-env-var": {
          if (!ephemeralSecret || ephemeralSecret.trim().length === 0) {
            throw new LaunchFlowError(
              `Ephemeral secret value missing for mutation "${mutation.id}".`,
              "EPHEMERAL_SECRET_MISSING"
            );
          }

          // targetResourceId format: render:env:${serviceId}:${targetEnv}/${key} or render:env:${serviceId}/${key}
          const raw = mutation.targetResourceId.replace(/^render:env:/, "");
          const [svcPart, envKey] = raw.split("/");
          if (!svcPart || !envKey) {
            throw new LaunchFlowError(
              `Invalid targetResourceId format for Render env var: "${mutation.targetResourceId}".`,
              "INVALID_TARGET_RESOURCE_ID"
            );
          }
          const serviceId = svcPart.split(":")[0]!;

          // Check for existing variable replacement authorization
          const activeVars = await client.listEnvVars(serviceId);
          const alreadyExists = activeVars.some((v) => v.key === envKey);

          if (alreadyExists) {
            const isAuthorized = isEnvReplacementExplicitlyAuthorized(
              serviceId,
              envKey,
              capability.targetEnvironment ?? "production",
              (context as unknown as { readonly selectedProviders?: Record<string, string> }).selectedProviders ?? {}
            );

            if (!isAuthorized) {
              throw new LaunchFlowError(
                `[ENV_REPLACEMENT_UNAUTHORIZED] Environment variable replacement for "${envKey}" in Render service "${serviceId}" on "${capability.targetEnvironment ?? "production"}" requires explicit authorization. ` +
                `Confirmation "allow-env-replacement:${serviceId}:${envKey}:${capability.targetEnvironment ?? "production"} === 'true'" was not provided.`,
                "ENV_REPLACEMENT_UNAUTHORIZED"
              );
            }
          }

          await client.upsertEnvVar({
            serviceId,
            key: envKey,
            value: ephemeralSecret
          });

          return {
            success: true,
            resourceId: mutation.targetResourceId,
            reconciliationNeeded: false
          };
        }

        case "delete-env-var": {
          // targetResourceId format: render:env:${serviceId}:${targetEnv}/${key} or render:env:${serviceId}/${key}
          const raw = mutation.targetResourceId.replace(/^render:env:/, "");
          const [svcPart, envKey] = raw.split("/");
          if (!svcPart || !envKey) {
            throw new LaunchFlowError(
              `Invalid targetResourceId format for Render env var: "${mutation.targetResourceId}".`,
              "INVALID_TARGET_RESOURCE_ID"
            );
          }
          const serviceId = svcPart.split(":")[0]!;

          await client.deleteEnvVar({
            serviceId,
            key: envKey
          });

          return {
            success: true,
            resourceId: mutation.targetResourceId,
            reconciliationNeeded: false
          };
        }

        default:
          throw new LaunchFlowError(
            `Unsupported Render mutation operation kind: "${mutation.operationKind}".`,
            "UNSUPPORTED_OPERATION_KIND"
          );
      }
    } catch (err: unknown) {
      if (
        err instanceof LaunchFlowError &&
        (err.code.startsWith("CAPABILITY_") ||
          err.code === "ENV_REPLACEMENT_UNAUTHORIZED" ||
          err.code === "EPHEMERAL_SECRET_MISSING" ||
          err.code === "RENDER_PLAN_SELECTION_REQUIRED" ||
          err.code === "UNSUPPORTED_OPERATION_KIND")
      ) {
        throw err;
      }

      // If the error occurred during or after HTTP request transmission (e.g. timeout, network drop),
      // we must mark state as UNCERTAIN_REMOTE_STATE.
      const isTimeout =
        (err as LaunchFlowError)?.code === "RENDER_TIMEOUT" ||
        (err as LaunchFlowError)?.code === "RENDER_NETWORK_ERROR" ||
        (err as Error)?.name === "AbortError" ||
        (err as Error)?.message?.toLowerCase().includes("timeout") ||
        (err as Error)?.message?.toLowerCase().includes("timed out");

      if (isTimeout) {
        return {
          success: false,
          resourceId: mutation.targetResourceId,
          error: `Render operation timed out post-transmission. Remote state is uncertain: ${err instanceof Error ? err.message : String(err)}`,
          reconciliationNeeded: true
        };
      }

      return {
        success: false,
        resourceId: mutation.targetResourceId,
        error: `Render execution error: ${err instanceof Error ? err.message : String(err)}`,
        reconciliationNeeded: true
      };
    }
  }

  // ==========================================================================
  // 7. Linkage Verification
  // ==========================================================================

  public async verifyLinkage(
    context: SetupContext
  ): Promise<{ readonly verified: boolean; readonly diagnostics: readonly string[] }> {
    const local = inspectLocalRenderService(context.canonicalProjectRoot);
    if (!local) {
      return {
        verified: false,
        diagnostics: ["No local Render linkage metadata found (.render/service.json)."]
      };
    }

    try {
      const client = this._resolveClient(context);
      const service = await client.getService(local.serviceId);
      if (!service) {
        return {
          verified: false,
          diagnostics: [`Render service "${local.serviceId}" not found remotely.`]
        };
      }

      return {
        verified: true,
        diagnostics: [
          `Linked to Render service "${service.name}" (${service.id}) under owner "${service.ownerId}".`
        ]
      };
    } catch (err: unknown) {
      return {
        verified: false,
        diagnostics: [
          `Verification query failed: ${err instanceof Error ? err.message : String(err)}`
        ]
      };
    }
  }

  // ==========================================================================
  // 8. Uncertain-State Reconciliation
  // ==========================================================================

  public async reconcileUncertainState(
    mutation: PlannedRemoteMutation,
    context: SetupContext
  ): Promise<MutationExecutionResult> {
    const client = this._resolveClient(context);

    try {
      switch (mutation.operationKind) {
        case "create-backend-service": {
          const raw = mutation.targetResourceId.replace(/^render:service:/, "");
          let serviceName = raw;
          let ownerId = this._options.ownerId ?? process.env["RENDER_OWNER_ID"]?.trim();
          if (raw.includes("/")) {
            const [ownerPart, nameAndPlan] = raw.split("/");
            if (ownerPart && ownerPart !== "default") {
              ownerId = ownerPart;
            }
            serviceName = nameAndPlan!.split(":")[0]!;
          } else {
            serviceName = raw.split(":")[0]!;
          }

          const services = await client.listServices({ ownerId });
          const match = services.find(
            (s) => s.name.toLowerCase() === serviceName.toLowerCase()
          );

          if (match) {
            // Because Render does not support client idempotency tokens or CAS receipts on service creation,
            // the presence of a service matching name cannot conclusively prove attribution.
            // Under strict Phase 2 safety invariants, we preserve UNCERTAIN_REMOTE_STATE and require
            // human-assisted reconciliation.
            return {
              success: false,
              resourceId: match.id,
              error:
                `A Render service named "${serviceName}" exists remotely (${match.id}), but LaunchFlow cannot conclusively prove attribution ` +
                "because Render lacks client idempotency tokens on service creation. Human verification is required via the Render dashboard.",
              reconciliationNeeded: true
            };
          }

          // If service is absent after request transmission, we cannot rule out delayed background provisioning.
          return {
            success: false,
            resourceId: mutation.targetResourceId,
            error:
              `Render service creation for "${serviceName}" timed out post-transmission. No matching service was found immediately, ` +
              "but delayed background provisioning cannot be ruled out. Human verification is required via the Render dashboard.",
            reconciliationNeeded: true
          };
        }

        case "update-backend-config": {
          return {
            success: false,
            resourceId: mutation.targetResourceId,
            error:
              "Render service configuration update state is uncertain: request timed out and Render lacks transactional CAS receipts on service configuration. A delayed in-flight write cannot be ruled out. Verify settings in the Render dashboard.",
            reconciliationNeeded: true
          };
        }

        case "add-env-var":
        case "update-env-var": {
          return {
            success: false,
            resourceId: mutation.targetResourceId,
            error:
              `Environment variable write for mutation "${mutation.id}" timed out post-transmission. ` +
              "Because secret values cannot be read back in plaintext over the API, LaunchFlow cannot confirm whether the intended value took effect. Human inspection required via the Render dashboard.",
            reconciliationNeeded: true
          };
        }

        case "delete-env-var": {
          return {
            success: false,
            resourceId: mutation.targetResourceId,
            error:
              `Environment variable deletion for mutation "${mutation.id}" timed out post-transmission. ` +
              "Variable absence could be pre-existing or caused by mutation. Verify in the Render dashboard.",
            reconciliationNeeded: true
          };
        }

        default:
          return {
            success: false,
            resourceId: mutation.targetResourceId,
            error: `Cannot safely reconcile mutation of kind "${mutation.operationKind}". Human inspection required.`,
            reconciliationNeeded: true
          };
      }
    } catch (err: unknown) {
      return {
        success: false,
        resourceId: mutation.targetResourceId,
        error: `Reconciliation check failed: ${err instanceof Error ? err.message : String(err)}`,
        reconciliationNeeded: true
      };
    }
  }

  // ==========================================================================
  // 9. Safe Local Unlinking
  // ==========================================================================

  public async unlinkRemote(
    capability: AuthorizedUnlinkCapability,
    context: SetupContext
  ): Promise<{ readonly unlinked: boolean; readonly compensationGuide?: string | undefined }> {
    if (capability.providerId !== "render") {
      throw new LaunchFlowError(
        `[CAPABILITY_PROVIDER_MISMATCH] Capability provider mismatch: expected "render", received "${capability.providerId}".`,
        "CAPABILITY_PROVIDER_MISMATCH"
      );
    }

    if (path.resolve(capability.canonicalProjectRoot) !== path.resolve(context.canonicalProjectRoot)) {
      throw new LaunchFlowError(
        `Capability canonical project root mismatch: expected "${context.canonicalProjectRoot}", received "${capability.canonicalProjectRoot}".`,
        "CAPABILITY_ROOT_MISMATCH"
      );
    }

    const configPath = path.join(context.canonicalProjectRoot, ".render", "service.json");
    if (fs.existsSync(configPath)) {
      try {
        fs.unlinkSync(configPath);
        // Clean up empty directory if possible
        const dirPath = path.dirname(configPath);
        if (fs.existsSync(dirPath) && fs.readdirSync(dirPath).length === 0) {
          fs.rmdirSync(dirPath);
        }
      } catch (err: unknown) {
        throw new LaunchFlowError(
          `Failed to unlink local Render configuration: ${err instanceof Error ? err.message : String(err)}`,
          "UNLINK_FAILED"
        );
      }
    }

    return {
      unlinked: true,
      compensationGuide:
        "Local Render linkage (.render/service.json) removed. Remote Render services remain intact on Render."
    };
  }
}
