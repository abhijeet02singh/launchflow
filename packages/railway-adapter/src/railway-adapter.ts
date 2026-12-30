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
  isPublicSecretExplicitlyConfirmed,
  type BackendBuildInferenceResult
} from "@launchflow/setup-engine";
import { RailwayGraphQLClient } from "./railway-graphql-client.js";
import type {
  RailwayCreateProjectInput,
  RailwayCreateServiceInput,
  RailwayLinkageMetadata,
  RailwayPermissionsStatus,
  RailwayProjectWithDetails,
  RailwayService,
  RailwaySetupAdapterOptions,
  RailwaySetupClientInterface,
  RailwayTeam
} from "./types.js";

/**
 * Validates whether an explicit replacement authorization was provided for an existing environment variable.
 * Rejects global wildcards and provider-wide flags.
 * Requires exact project, service, environment, variable key, and target-environment binding:
 * "allow-env-replacement:<PROJECT_ID>:<SERVICE_ID>:<ENV_ID>:<KEY>:<TARGET_ENV> === 'true'".
 */
export function isEnvReplacementExplicitlyAuthorized(
  projectId: string,
  serviceId: string,
  environmentId: string,
  key: string,
  targetEnvironment: HostingEnvironmentTarget,
  selectedProviders: Readonly<Record<string, string>>
): boolean {
  if (!projectId || !serviceId || !environmentId || !key || !targetEnvironment || !selectedProviders) {
    return false;
  }
  const confirmationKey = `allow-env-replacement:${projectId.trim()}:${serviceId.trim()}:${environmentId.trim()}:${key.trim()}:${targetEnvironment.trim()}`;
  return selectedProviders[confirmationKey] === "true";
}

/**
 * Inspects a workspace for existing local Railway linkage metadata in .railway/config.json.
 */
export function inspectLocalRailwayProject(projectRoot: string): RailwayLinkageMetadata | null {
  if (!projectRoot) {
    return null;
  }
  const configPath = path.join(projectRoot, ".railway", "config.json");
  if (!fs.existsSync(configPath)) {
    return null;
  }

  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (
      raw &&
      raw.schemaVersion === "1.0" &&
      typeof raw.projectId === "string" &&
      typeof raw.serviceId === "string" &&
      typeof raw.environmentId === "string"
    ) {
      return {
        schemaVersion: "1.0",
        projectId: raw.projectId,
        serviceId: raw.serviceId,
        environmentId: raw.environmentId,
        teamId: typeof raw.teamId === "string" ? raw.teamId : null,
        projectName: typeof raw.projectName === "string" ? raw.projectName : undefined,
        serviceName: typeof raw.serviceName === "string" ? raw.serviceName : undefined,
        linkedAt: typeof raw.linkedAt === "number" ? raw.linkedAt : Date.now()
      };
    }
    return null;
  } catch {
    return null;
  }
}

export class RailwaySetupAdapter implements SetupProviderAdapter {
  public readonly id = "railway" as const;
  public readonly displayName = "Railway" as const;
  public readonly category: SetupProviderCategory = "backend-hosting";

  public readonly capabilities: SetupProviderCapabilities = {
    supportsReadOnlyDiscovery: true,
    supportsLocalConfigGen: true,
    supportsLocalLinkageFile: true,
    supportsRemoteResourceCreation: true,
    supportsRemoteSecretProvisioning: true,
    supportsRemoteUnlink: true
  };

  private readonly _options: RailwaySetupAdapterOptions;

  constructor(options: RailwaySetupAdapterOptions = {}) {
    this._options = options;
  }

  /**
   * Resolves the active Railway client using injected instance or environment credentials.
   */
  private _resolveClient(context: SetupContext): RailwaySetupClientInterface {
    if (this._options.client) {
      return this._options.client;
    }

    const token =
      process.env["RAILWAY_TOKEN"]?.trim() ||
      process.env["RAILWAY_API_TOKEN"]?.trim();

    if (!token) {
      throw new LaunchFlowError(
        "Railway token is missing or unset. Provide RAILWAY_TOKEN in your environment or credential broker.",
        "RAILWAY_TOKEN_MISSING",
        "Set RAILWAY_TOKEN in environment or configure via LaunchFlow credential broker."
      );
    }

    return new RailwayGraphQLClient({
      token,
      timeoutMs: context.timeoutMs ?? 15000
    });
  }

  // ==========================================================================
  // 1. Prerequisites & Authentication Verification
  // ==========================================================================

  public async checkPrerequisites(context: SetupContext): Promise<PrerequisiteStatus> {
    const token =
      process.env["RAILWAY_TOKEN"]?.trim() ||
      process.env["RAILWAY_API_TOKEN"]?.trim() ||
      (this._options.client ? this._options.client.token : undefined);

    if (!token) {
      return {
        ready: false,
        cliInstalled: true,
        authenticated: false,
        accountIdentity: null,
        missingPrerequisites: [
          "RAILWAY_TOKEN is unset. Generate a project or personal token in Railway Account Settings."
        ]
      };
    }

    try {
      const client = this._resolveClient(context);
      const me = await client.getMe();
      const accountIdentity = me.user.email || me.user.name || me.user.id;

      // Check if user belongs to multiple teams/workspaces
      // If multiple teams exist and none is selected, report requirement for explicit team selection
      if (me.teams.length > 1 && !process.env["RAILWAY_TEAM_ID"]) {
        return {
          ready: false,
          cliInstalled: true,
          authenticated: true,
          accountIdentity: `${accountIdentity} (Multiple workspaces available: ${me.teams.map((t) => t.name).join(", ")}. Specify RAILWAY_TEAM_ID to target a specific team).`,
          missingPrerequisites: [
            `User belongs to multiple teams (${me.teams.map((t) => `${t.name} (${t.id})`).join(", ")}). RAILWAY_TEAM_ID must be explicitly set.`
          ]
        };
      }

      if (process.env["RAILWAY_TEAM_ID"]) {
        const teamId = process.env["RAILWAY_TEAM_ID"].trim();
        const found = me.teams.find((t) => t.id === teamId || t.name === teamId);
        if (!found) {
          return {
            ready: false,
            cliInstalled: true,
            authenticated: true,
            accountIdentity,
            missingPrerequisites: [
              `Team with RAILWAY_TEAM_ID "${teamId}" not found in user's teams (${me.teams.map((t) => `${t.name} [${t.id}]`).join(", ")}).`
            ]
          };
        }
        return {
          ready: true,
          cliInstalled: true,
          authenticated: true,
          accountIdentity: `${accountIdentity} (team: ${found.name} [${found.id}])`,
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
        missingPrerequisites: [`Railway authentication failed: ${redactSecrets(errMsg)}`]
      };
    }
  }

  // ==========================================================================
  // 2. Project & Service Discovery
  // ==========================================================================

  public async listExistingProjects(context: SetupContext): Promise<readonly DiscoveredRemoteResource[]> {
    const client = this._resolveClient(context);
    try {
      const projects = await client.listProjects();
      const resources: DiscoveredRemoteResource[] = [];

      for (const p of projects) {
        resources.push({
          id: p.id,
          name: p.name,
          url: `https://railway.app/project/${p.id}`
        });

        // Also index individual services under this project
        for (const s of p.services) {
          resources.push({
            id: `service:${p.id}/${s.id}`,
            name: `${p.name} / ${s.name}`,
            url: `https://railway.app/project/${p.id}/service/${s.id}`
          });
        }
      }

      return resources;
    } catch (err: unknown) {
      throw new LaunchFlowError(
        `Failed to list Railway projects: ${err instanceof Error ? err.message : String(err)}`,
        "RAILWAY_DISCOVERY_FAILED"
      );
    }
  }

  // ==========================================================================
  // 3. Local Linkage Planning
  // ==========================================================================

  public async planLocalFiles(
    input: SetupPlanInput,
    context: SetupContext
  ): Promise<readonly PlannedFileMutation[]> {
    const mutations: PlannedFileMutation[] = [];
    const root = context.canonicalProjectRoot;
    const existing = inspectLocalRailwayProject(root);

    const projectId = input.selectedProviders["railway:project-id"] || existing?.projectId;
    const serviceId = input.selectedProviders["railway:service-id"] || existing?.serviceId;
    const environmentId = input.selectedProviders["railway:environment-id"] || existing?.environmentId;
    const teamId = input.selectedProviders["railway:team-id"] || existing?.teamId;

    if (existing && projectId && existing.projectId !== projectId) {
      if (input.selectedProviders["railway:authorize-relink"] !== "true") {
        throw new LaunchFlowError(
          `Local repository is already linked to Railway project "${existing.projectId}". Explicit relink authorization required.`,
          "RAILWAY_RELINK_UNAUTHORIZED"
        );
      }
    }

    const effectiveProjectId =
      projectId || input.selectedProviders["railway:project-name"] || (root ? path.basename(root) : "unnamed-project");
    const effectiveServiceId = serviceId || input.selectedProviders["railway:service-name"] || "web";
    const effectiveEnvironmentId = environmentId || "production";

    const content = JSON.stringify(
      {
        schemaVersion: "1.0",
        projectId: effectiveProjectId,
        serviceId: effectiveServiceId,
        environmentId: effectiveEnvironmentId,
        teamId: teamId || null,
        linkedAt: existing?.linkedAt ?? Date.now()
      },
      null,
      2
    );

    mutations.push({
      relativePath: ".railway/config.json",
      operation: existing ? "modify" : "create",
      content,
      description: existing
        ? `Update local Railway linkage in .railway/config.json (Project: ${effectiveProjectId}, Service: ${effectiveServiceId}, Environment: ${effectiveEnvironmentId})`
        : `Create local Railway linkage in .railway/config.json (Project: ${effectiveProjectId}, Service: ${effectiveServiceId}, Environment: ${effectiveEnvironmentId})`,
      classification: "local-linkage"
    });

    return mutations;
  }

  // ==========================================================================
  // 4. Remote Mutations Planning
  // ==========================================================================

  public async planRemoteMutations(
    input: SetupPlanInput,
    context: SetupContext
  ): Promise<readonly PlannedRemoteMutation[]> {
    const mutations: PlannedRemoteMutation[] = [];
    const existing = inspectLocalRailwayProject(context.canonicalProjectRoot);

    const projectId = input.selectedProviders["railway:project-id"] || existing?.projectId;
    const serviceId = input.selectedProviders["railway:service-id"] || existing?.serviceId;
    const environmentId = input.selectedProviders["railway:environment-id"] || existing?.environmentId || "production";
    const projectName =
      input.selectedProviders["railway:project-name"] ||
      (context.canonicalProjectRoot ? path.basename(context.canonicalProjectRoot) : "unnamed-project");
    const serviceName = input.selectedProviders["railway:service-name"] || "api";

    // 1. Plan project creation if not existing
    let effectiveProjectId = projectId;
    if (!effectiveProjectId) {
      mutations.push({
        id: `railway:create-project:${projectName}`,
        providerId: "railway",
        operationKind: "create-hosting-project",
        targetResourceId: `railway:project:${projectName}`,
        description: `Create new Railway project "${projectName}"`,
        isDestructive: false
      });
      effectiveProjectId = `pending-project-${projectName}`;
    }

    // 2. Plan service creation or connection
    let effectiveServiceId = serviceId;
    if (!effectiveServiceId) {
      mutations.push({
        id: `railway:create-service:${effectiveProjectId}/${serviceName}`,
        providerId: "railway",
        operationKind: "create-backend-service",
        targetResourceId: `railway:service:${effectiveProjectId}/${serviceName}`,
        description: `Create new Railway service "${serviceName}" in project "${effectiveProjectId}"`,
        isDestructive: false
      });
      effectiveServiceId = `pending-service-${serviceName}`;
    } else {
      mutations.push({
        id: `railway:connect-service:${effectiveProjectId}/${effectiveServiceId}`,
        providerId: "railway",
        operationKind: "connect-backend-service",
        targetResourceId: `railway:service:${effectiveProjectId}/${effectiveServiceId}`,
        description: `Connect local workspace to existing Railway service "${effectiveServiceId}"`,
        isDestructive: false
      });
    }

    // 3. Plan backend configuration updates
    const analysis = (context as unknown as { readonly analysis?: ProjectAnalysis }).analysis;
    const targetEnv: HostingEnvironmentTarget =
      (input.selectedProviders["railway:env-target"] as HostingEnvironmentTarget) ?? "production";

    if (analysis) {
      const buildInference = inferBackendHostingBuildSettings(analysis, {
        rootDir: context.canonicalProjectRoot
      });

      if (buildInference.settings.runtime !== "unknown") {
        mutations.push({
          id: `railway:config:${effectiveProjectId}/${environmentId}/${effectiveServiceId}`,
          providerId: "railway",
          operationKind: "update-backend-config",
          targetResourceId: `railway:config:${effectiveProjectId}/${environmentId}/${effectiveServiceId}`,
          description:
            `Update Railway backend configuration for service "${effectiveServiceId}" on environment "${environmentId}": ` +
            `start="${buildInference.settings.startCommand ?? "default"}", build="${buildInference.settings.buildCommand ?? "none"}", root="${buildInference.settings.rootDirectory ?? "/"}"`,
          isDestructive: false
        });
      }

      // Check analysis variables for public secrets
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

      // 4. Plan environment variables
      const envCandidateKeys = new Set<string>();
      for (const envKey of buildInference.settings.environmentRequirements) {
        envCandidateKeys.add(envKey);
      }
      if (rawAnalysis.environment?.variables) {
        for (const v of rawAnalysis.environment.variables) {
          envCandidateKeys.add(v.name);
        }
      }
      const envVarsCsv = input.selectedProviders["railway:env-vars"];
      if (envVarsCsv) {
        for (const k of envVarsCsv.split(",").map((s) => s.trim()).filter(Boolean)) {
          envCandidateKeys.add(k);
        }
      }

      for (const envKey of envCandidateKeys) {
        const isDelete = input.selectedProviders[`delete-env:${envKey}`] === "true";
        if (isDelete) {
          mutations.push({
            id: `railway:delete-env:${effectiveProjectId}/${environmentId}/${effectiveServiceId}/${envKey}`,
            providerId: "railway",
            operationKind: "delete-env-var",
            targetResourceId: `railway:env:${effectiveProjectId}/${environmentId}/${effectiveServiceId}/${envKey}`,
            description: `Delete environment variable "${envKey}" from Railway service "${effectiveServiceId}" on environment "${environmentId}"`,
            isDestructive: true
          });
        } else {
          mutations.push({
            id: `railway:add-env:${effectiveProjectId}/${environmentId}/${effectiveServiceId}/${envKey}`,
            providerId: "railway",
            operationKind: "add-env-var",
            targetResourceId: `railway:env:${effectiveProjectId}/${environmentId}/${effectiveServiceId}/${envKey}`,
            description: `Add environment variable "${envKey}" to Railway service "${effectiveServiceId}" on environment "${environmentId}"`,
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
        key: "RAILWAY_TOKEN",
        providerId: "railway",
        description: "Railway API Token or Project Token used to authenticate GraphQL operations.",
        requiredFor: "hosting-env-var",
        whereToAcquire: "Generate in Railway Dashboard -> Account Settings -> Tokens."
      }
    ];

    const envKeys = new Set<string>();
    const envVarsCsv = input.selectedProviders["railway:env-vars"];
    if (envVarsCsv) {
      envVarsCsv.split(",").map((k) => k.trim()).filter(Boolean).forEach((k) => envKeys.add(k));
    }

    for (const [key, val] of Object.entries(input.selectedProviders)) {
      if (key.startsWith("require-secret:") && val === "true") {
        envKeys.add(key.replace(/^require-secret:/, ""));
      }
    }

    for (const k of envKeys) {
      requirements.push({
        key: k,
        providerId: "railway",
        description: `Backend runtime secret requirement for variable "${k}".`,
        requiredFor: "hosting-env-var",
        whereToAcquire: `Obtain value for ${k} from your credential vault or service provider.`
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
    // 1. Strict pre-transmission capability verification
    if (capability.providerId !== "railway") {
      throw new LaunchFlowError(
        `[CAPABILITY_PROVIDER_MISMATCH] Capability provider mismatch: expected "railway", received "${capability.providerId}".`,
        "CAPABILITY_PROVIDER_MISMATCH"
      );
    }

    if (capability.mutationId !== mutation.id) {
      throw new LaunchFlowError(
        `[CAPABILITY_MUTATION_MISMATCH] Capability mutation ID mismatch: expected "${mutation.id}", received "${capability.mutationId}".`,
        "CAPABILITY_MUTATION_MISMATCH"
      );
    }

    if (capability.operationKind !== mutation.operationKind) {
      throw new LaunchFlowError(
        `[CAPABILITY_OPERATION_MISMATCH] Capability operation kind mismatch: expected "${mutation.operationKind}", received "${capability.operationKind}".`,
        "CAPABILITY_OPERATION_MISMATCH"
      );
    }

    if (capability.targetResourceId !== mutation.targetResourceId) {
      throw new LaunchFlowError(
        `[CAPABILITY_RESOURCE_MISMATCH] Capability target resource mismatch: expected "${mutation.targetResourceId}", received "${capability.targetResourceId}".`,
        "CAPABILITY_RESOURCE_MISMATCH"
      );
    }

    if (path.resolve(capability.canonicalProjectRoot) !== path.resolve(context.canonicalProjectRoot)) {
      throw new LaunchFlowError(
        `[CAPABILITY_ROOT_MISMATCH] Capability canonical project root mismatch: expected "${context.canonicalProjectRoot}", received "${capability.canonicalProjectRoot}".`,
        "CAPABILITY_ROOT_MISMATCH"
      );
    }

    // 2. Strict environment binding check for environment-scoped operations
    if (
      mutation.operationKind === "update-backend-config" ||
      mutation.operationKind === "add-env-var" ||
      mutation.operationKind === "update-env-var" ||
      mutation.operationKind === "delete-env-var"
    ) {
      let mutationEnvId = "";
      if (mutation.operationKind === "update-backend-config") {
        const parts = mutation.targetResourceId.replace(/^railway:config:/, "").split("/");
        mutationEnvId = parts[1] ?? "";
      } else {
        const raw = mutation.targetResourceId.replace(/^railway:env:/, "");
        if (raw.includes(":") && raw.includes("/")) {
          mutationEnvId = raw.split(":")[0]!.split("/")[1] ?? "";
        } else {
          mutationEnvId = raw.split("/")[1] ?? "";
        }
      }

      if (mutationEnvId) {
        const envLower = mutationEnvId.toLowerCase();
        const capLower = capability.targetEnvironment.toLowerCase();

        // If mutation specifies exact standard environment name, must match capability targetEnvironment exactly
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
    }

    const client = this._resolveClient(context);

    try {
      switch (mutation.operationKind) {
        case "create-hosting-project": {
          const projectName = mutation.targetResourceId.replace(/^railway:project:/, "");
          const teamId = process.env["RAILWAY_TEAM_ID"];
          const project = await client.createProject({
            name: projectName,
            teamId: teamId || undefined
          });

          return {
            success: true,
            resourceId: project.id,
            reconciliationNeeded: false
          };
        }

        case "create-backend-service": {
          // targetResourceId format: railway:service:${projectId}/${serviceName}
          const raw = mutation.targetResourceId.replace(/^railway:service:/, "");
          const parts = raw.split("/");
          const projectId = parts[0]!;
          const serviceName = parts[1]!;

          const service = await client.createService({
            projectId,
            name: serviceName
          });

          return {
            success: true,
            resourceId: service.id,
            reconciliationNeeded: false
          };
        }

        case "connect-backend-service": {
          // targetResourceId format: railway:service:${projectId}/${serviceId}
          const raw = mutation.targetResourceId.replace(/^railway:service:/, "");
          const parts = raw.split("/");
          const projectId = parts[0]!;
          const serviceId = parts[1]!;

          const project = await client.getProject(projectId);
          if (!project) {
            return {
              success: false,
              resourceId: mutation.targetResourceId,
              error: `Railway project "${projectId}" was not found.`,
              reconciliationNeeded: false
            };
          }

          const service = project.services.find((s) => s.id === serviceId);
          if (!service) {
            return {
              success: false,
              resourceId: mutation.targetResourceId,
              error: `Railway service "${serviceId}" was not found in project "${projectId}".`,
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
          // targetResourceId format: railway:config:${projectId}/${environmentId}/${serviceId}
          const raw = mutation.targetResourceId.replace(/^railway:config:/, "");
          const parts = raw.split("/");
          const projectId = parts[0]!;
          const environmentId = parts[1]!;
          const serviceId = parts[2]!;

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

          await client.updateServiceInstance(serviceId, environmentId, {
            buildCommand: buildSettings?.buildCommand ?? null,
            startCommand: buildSettings?.startCommand ?? null,
            rootDirectory: buildSettings?.rootDirectory ?? null,
            healthcheckPath: buildSettings?.healthCheck?.path ?? null
          });

          return {
            success: true,
            resourceId: mutation.targetResourceId,
            reconciliationNeeded: false
          };
        }

        case "add-env-var": {
          if (!ephemeralSecret || ephemeralSecret.trim().length === 0) {
            throw new LaunchFlowError(
              `Ephemeral secret value missing for mutation "${mutation.id}".`,
              "EPHEMERAL_SECRET_MISSING"
            );
          }

          // targetResourceId format: railway:env:${projectId}/${environmentId}/${serviceId}/${key}
          const raw = mutation.targetResourceId.replace(/^railway:env:/, "");
          let projectId: string;
          let environmentId: string;
          let serviceId: string;
          let envKey: string;

          if (raw.includes(":") && raw.includes("/")) {
            // Check for mixed format like: prj/env/svc:KEY:env
            const mainParts = raw.split(":");
            const pathParts = mainParts[0]!.split("/");
            projectId = pathParts[0]!;
            environmentId = pathParts[1]!;
            serviceId = pathParts[2]!;
            envKey = mainParts[1]!;
          } else {
            const parts = raw.split("/");
            projectId = parts[0]!;
            environmentId = parts[1]!;
            serviceId = parts[2]!;
            envKey = parts[3]!;
          }

          await client.upsertVariable({
            projectId,
            environmentId,
            serviceId,
            name: envKey,
            value: ephemeralSecret
          });

          return {
            success: true,
            resourceId: mutation.targetResourceId,
            reconciliationNeeded: false
          };
        }

        case "update-env-var": {
          if (!ephemeralSecret || ephemeralSecret.trim().length === 0) {
            throw new LaunchFlowError(
              `Ephemeral secret value missing for mutation "${mutation.id}".`,
              "EPHEMERAL_SECRET_MISSING"
            );
          }

          const raw = mutation.targetResourceId.replace(/^railway:env:/, "");
          let projectId: string;
          let environmentId: string;
          let serviceId: string;
          let envKey: string;

          if (raw.includes(":") && raw.includes("/")) {
            const mainParts = raw.split(":");
            const pathParts = mainParts[0]!.split("/");
            projectId = pathParts[0]!;
            environmentId = pathParts[1]!;
            serviceId = pathParts[2]!;
            envKey = mainParts[1]!;
          } else {
            const parts = raw.split("/");
            projectId = parts[0]!;
            environmentId = parts[1]!;
            serviceId = parts[2]!;
            envKey = parts[3]!;
          }

          // Explicit authorization check for variable replacement
          const selected = (context as unknown as { readonly selectedProviders?: Record<string, string> }).selectedProviders ?? {};
          if (!isEnvReplacementExplicitlyAuthorized(projectId, serviceId, environmentId, envKey, capability.targetEnvironment, selected)) {
            throw new LaunchFlowError(
              `Environment variable replacement for "${envKey}" in Railway service "${serviceId}" on "${capability.targetEnvironment}" requires explicit authorization. ` +
              `Confirmation "allow-env-replacement:${projectId}:${serviceId}:${environmentId}:${envKey}:${capability.targetEnvironment} === 'true'" was not provided.`,
              "ENV_REPLACEMENT_UNAUTHORIZED"
            );
          }

          await client.upsertVariable({
            projectId,
            environmentId,
            serviceId,
            name: envKey,
            value: ephemeralSecret
          });

          return {
            success: true,
            resourceId: mutation.targetResourceId,
            reconciliationNeeded: false
          };
        }

        case "delete-env-var": {
          const raw = mutation.targetResourceId.replace(/^railway:env:/, "");
          let projectId: string;
          let environmentId: string;
          let serviceId: string;
          let envKey: string;

          if (raw.includes(":") && raw.includes("/")) {
            const mainParts = raw.split(":");
            const pathParts = mainParts[0]!.split("/");
            projectId = pathParts[0]!;
            environmentId = pathParts[1]!;
            serviceId = pathParts[2]!;
            envKey = mainParts[1]!;
          } else {
            const parts = raw.split("/");
            projectId = parts[0]!;
            environmentId = parts[1]!;
            serviceId = parts[2]!;
            envKey = parts[3]!;
          }

          await client.deleteVariable({
            projectId,
            environmentId,
            serviceId,
            name: envKey
          });

          return {
            success: true,
            resourceId: mutation.targetResourceId,
            reconciliationNeeded: false
          };
        }

        default:
          throw new LaunchFlowError(
            `Unsupported Railway mutation operation kind: "${mutation.operationKind}".`,
            "UNSUPPORTED_OPERATION_KIND"
          );
      }
    } catch (err: unknown) {
      if (err instanceof LaunchFlowError && err.code.startsWith("CAPABILITY_")) {
        // Pre-transmission error: no uncertainty, no reconciliation required
        return {
          success: false,
          resourceId: mutation.targetResourceId,
          error: err.message,
          reconciliationNeeded: false
        };
      }

      // If the error occurred during or after HTTP request transmission (e.g. timeout, network drop),
      // we must mark state as UNCERTAIN_REMOTE_STATE.
      const isTimeout =
        (err as LaunchFlowError)?.code === "RAILWAY_TIMEOUT" ||
        (err as Error)?.name === "AbortError" ||
        (err as Error)?.message?.toLowerCase().includes("timeout") ||
        (err as Error)?.message?.toLowerCase().includes("timed out");

      if (isTimeout) {
        return {
          success: false,
          resourceId: mutation.targetResourceId,
          error: `Railway operation timed out post-transmission. Remote state is uncertain: ${err instanceof Error ? err.message : String(err)}`,
          reconciliationNeeded: true
        };
      }

      return {
        success: false,
        resourceId: mutation.targetResourceId,
        error: `Railway execution error: ${err instanceof Error ? err.message : String(err)}`,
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
    const local = inspectLocalRailwayProject(context.canonicalProjectRoot);
    if (!local) {
      return {
        verified: false,
        diagnostics: ["No local Railway linkage metadata found (.railway/config.json)."]
      };
    }

    try {
      const client = this._resolveClient(context);
      const project = await client.getProject(local.projectId);
      if (!project) {
        return {
          verified: false,
          diagnostics: [`Railway project "${local.projectId}" not found remotely.`]
        };
      }

      const service = project.services.find((s) => s.id === local.serviceId);
      if (!service) {
        return {
          verified: false,
          diagnostics: [
            `Railway service "${local.serviceId}" not found in project "${local.projectId}".`
          ]
        };
      }

      const env = project.environments.find((e) => e.id === local.environmentId);
      if (!env) {
        return {
          verified: false,
          diagnostics: [
            `Railway environment "${local.environmentId}" not found in project "${local.projectId}".`
          ]
        };
      }

      return {
        verified: true,
        diagnostics: [
          `Linked to Railway project "${project.name}" (${project.id}), service "${service.name}" (${service.id}), environment "${env.name}" (${env.id}).`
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
        case "create-hosting-project": {
          const projectName = mutation.targetResourceId.replace(/^railway:project:/, "");
          const projects = await client.listProjects();
          const match = projects.find(
            (p) => p.name.toLowerCase() === projectName.toLowerCase()
          );

          if (match) {
            // Because Railway does not support client request tokens or CAS receipts on createProject,
            // the presence of a project matching name cannot conclusively prove attribution.
            // Under strict Phase 2 safety invariants, we preserve UNCERTAIN_REMOTE_STATE and require
            // human-assisted reconciliation.
            return {
              success: false,
              resourceId: match.id,
              error:
                `A Railway project named "${projectName}" exists remotely (${match.id}), but LaunchFlow cannot conclusively prove attribution ` +
                "because Railway lacks client idempotency tokens on project creation. Human verification is required.",
              reconciliationNeeded: true
            };
          }

          // If site/project is absent after request transmission, we cannot rule out a delayed background creation.
          return {
            success: false,
            resourceId: mutation.targetResourceId,
            error:
              `Railway project creation timed out. No matching project "${projectName}" was found immediately, ` +
              "but delayed asynchronous processing cannot be ruled out. Human verification is required via the Railway dashboard.",
            reconciliationNeeded: true
          };
        }

        case "create-backend-service": {
          const raw = mutation.targetResourceId.replace(/^railway:service:/, "");
          const parts = raw.split("/");
          const projectId = parts[0]!;
          const serviceName = parts[1]!;

          const project = await client.getProject(projectId);
          if (project) {
            const serviceMatch = project.services.find(
              (s) => s.name.toLowerCase() === serviceName.toLowerCase()
            );
            if (serviceMatch) {
              return {
                success: false,
                resourceId: serviceMatch.id,
                error:
                  `Service "${serviceName}" exists in project "${projectId}", but attribution cannot be verified without transactional receipts. ` +
                  "Human verification is required via Railway dashboard.",
                reconciliationNeeded: true
              };
            }
          }

          return {
            success: false,
            resourceId: mutation.targetResourceId,
            error:
              `Service creation for "${serviceName}" in project "${projectId}" timed out post-transmission. ` +
              "Service not immediately discovered, but delayed provisioning may complete. Verify in Railway dashboard.",
            reconciliationNeeded: true
          };
        }

        case "update-backend-config": {
          return {
            success: false,
            resourceId: mutation.targetResourceId,
            error:
              "Railway service configuration update state is uncertain: request timed out and Railway lacks transactional CAS receipts on service instance configuration. A delayed in-flight write cannot be ruled out. Verify settings in Railway dashboard.",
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
              "Because secret values cannot be read back in plaintext over the API, LaunchFlow cannot confirm whether the intended value took effect. Human inspection required.",
            reconciliationNeeded: true
          };
        }

        case "delete-env-var": {
          return {
            success: false,
            resourceId: mutation.targetResourceId,
            error:
              `Environment variable deletion for mutation "${mutation.id}" timed out post-transmission. ` +
              "Variable absence could be pre-existing or caused by mutation. Verify in Railway dashboard.",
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
    if (capability.providerId !== "railway") {
      throw new LaunchFlowError(
        `[CAPABILITY_PROVIDER_MISMATCH] Capability provider mismatch: expected "railway", received "${capability.providerId}".`,
        "CAPABILITY_PROVIDER_MISMATCH"
      );
    }

    if (path.resolve(capability.canonicalProjectRoot) !== path.resolve(context.canonicalProjectRoot)) {
      throw new LaunchFlowError(
        `Capability canonical project root mismatch: expected "${context.canonicalProjectRoot}", received "${capability.canonicalProjectRoot}".`,
        "CAPABILITY_ROOT_MISMATCH"
      );
    }

    const configPath = path.join(context.canonicalProjectRoot, ".railway", "config.json");
    if (fs.existsSync(configPath)) {
      try {
        fs.unlinkSync(configPath);
      } catch (err: unknown) {
        throw new LaunchFlowError(
          `Failed to unlink local Railway configuration: ${err instanceof Error ? err.message : String(err)}`,
          "UNLINK_FAILED"
        );
      }
    }

    return {
      unlinked: true,
      compensationGuide:
        "Local Railway linkage (.railway/config.json) removed. Remote Railway project and services remain intact on Railway."
    };
  }
}
