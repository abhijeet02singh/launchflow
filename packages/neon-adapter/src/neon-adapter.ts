import fs from "node:fs";
import path from "node:path";
import {
  LaunchFlowError,
  type AuthorizedMutationCapability,
  type AuthorizedUnlinkCapability,
  type DatabaseProviderCapabilities,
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
  type SetupProviderCategory
} from "@launchflow/core";
import { NeonRestClient } from "./neon-client.js";
import { classifyNeonWorkload } from "./connection-resolver.js";
import { redactNeonApiKey, NeonApiError } from "./errors.js";
import type {
  NeonLinkageMetadata,
  NeonSetupAdapterOptions,
  NeonSetupClientInterface
} from "./types.js";

/**
 * Inspects a workspace for existing local Neon linkage metadata in .neon/project.json.
 */
export function inspectLocalNeonProject(projectRoot: string): NeonLinkageMetadata | null {
  if (!projectRoot) {
    return null;
  }
  const configPath = path.join(projectRoot, ".neon", "project.json");
  if (!fs.existsSync(configPath)) {
    return null;
  }

  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (
      raw &&
      raw.schemaVersion === "1.0" &&
      raw.providerId === "neon" &&
      typeof raw.projectId === "string" &&
      typeof raw.branchId === "string" &&
      typeof raw.regionId === "string"
    ) {
      return {
        schemaVersion: "1.0",
        providerId: "neon",
        projectId: raw.projectId,
        branchId: raw.branchId,
        regionId: raw.regionId,
        pgVersion: typeof raw.pgVersion === "number" ? raw.pgVersion : 16,
        targetEnvironment:
          raw.targetEnvironment === "production" ||
          raw.targetEnvironment === "preview" ||
          raw.targetEnvironment === "development"
            ? raw.targetEnvironment
            : "production",
        linkedAt: typeof raw.linkedAt === "number" ? raw.linkedAt : Date.now()
      };
    }
    return null;
  } catch {
    return null;
  }
}

export class NeonSetupAdapter implements SetupProviderAdapter {
  public readonly id = "neon" as const;
  public readonly displayName = "Neon PostgreSQL" as const;
  public readonly category: SetupProviderCategory = "database";

  public readonly capabilities: DatabaseProviderCapabilities = {
    supportsReadOnlyDiscovery: true,
    supportsLocalConfigGen: true,
    supportsLocalLinkageFile: true,
    supportsRemoteResourceCreation: true,
    supportsRemoteSecretProvisioning: true,
    supportsRemoteUnlink: false, // In accordance with Milestone 2.5 safety: no remote deletion
    supportedEngines: ["postgresql"],
    supportsConnectionPooling: true,
    supportsBranching: true,
    supportsPointInTimeRecovery: true,
    supportsIpAllowlisting: true,
    supportedRegions: [
      "aws-us-east-1",
      "aws-us-east-2",
      "aws-us-west-2",
      "aws-eu-central-1",
      "aws-eu-west-1",
      "aws-ap-southeast-1",
      "aws-ap-southeast-2"
    ],
    requiresExplicitPlanSelection: true,
    defaultPlanTier: "free"
  };

  private readonly _client: NeonSetupClientInterface;
  private readonly _clientProvided: boolean;

  constructor(options: NeonSetupAdapterOptions = {}) {
    if (options.client) {
      this._client = options.client;
      this._clientProvided = true;
    } else {
      const apiKey = options.apiKey ?? process.env.NEON_API_KEY ?? "";
      this._client = new NeonRestClient({
        apiKey,
        baseUrl: options.baseUrl,
        timeoutMs: options.timeoutMs,
        fetchFn: options.fetchFn
      });
      this._clientProvided = false;
    }
  }

  public get client(): NeonSetupClientInterface {
    return this._client;
  }

  // ==========================================================================
  // 1. checkPrerequisites
  // ==========================================================================

  public async checkPrerequisites(context: SetupContext): Promise<PrerequisiteStatus> {
    const apiKey = this._client.apiKey;
    if (!apiKey || apiKey.trim().length === 0) {
      return {
        ready: false,
        cliInstalled: true,
        authenticated: false,
        accountIdentity: null,
        missingPrerequisites: [
          "NEON_API_KEY environment variable is not set. Provide an API key from the Neon Console."
        ]
      };
    }

    try {
      const me = await this._client.getMe();
      const accountIdentity = me.user.email ?? me.user.name ?? me.user.id;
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
        missingPrerequisites: [
          `Neon authentication verification failed: ${redactNeonApiKey(errMsg, apiKey)}`
        ]
      };
    }
  }

  // ==========================================================================
  // 2. listExistingProjects
  // ==========================================================================

  public async listExistingProjects(context: SetupContext): Promise<readonly DiscoveredRemoteResource[]> {
    try {
      const res = await this._client.listProjects();
      return res.projects.map((p) => ({
        id: p.id,
        name: p.name,
        url: `https://console.neon.tech/app/projects/${encodeURIComponent(p.id)}`
      }));
    } catch {
      return [];
    }
  }

  // ==========================================================================
  // 3. planLocalFiles
  // ==========================================================================

  public async planLocalFiles(
    input: SetupPlanInput,
    context: SetupContext
  ): Promise<readonly PlannedFileMutation[]> {
    const existing = inspectLocalNeonProject(input.canonicalProjectRoot);
    const selectedProjectId = input.selectedProviders["neon:project_id"] ?? existing?.projectId ?? "placeholder-project-id";
    const selectedBranchId = input.selectedProviders["neon:branch_id"] ?? existing?.branchId ?? "placeholder-branch-id";
    const selectedRegion = input.selectedProviders["neon:region"] ?? existing?.regionId ?? "aws-us-east-2";
    const targetEnv = (input.selectedProviders["neon:environment"] ?? existing?.targetEnvironment ?? "production") as HostingEnvironmentTarget;

    const linkage: NeonLinkageMetadata = {
      schemaVersion: "1.0",
      providerId: "neon",
      projectId: selectedProjectId,
      branchId: selectedBranchId,
      regionId: selectedRegion,
      pgVersion: 16,
      targetEnvironment: targetEnv,
      linkedAt: existing?.linkedAt ?? Date.now()
    };

    const relativePath = path.join(".neon", "project.json").replace(/\\/g, "/");
    const content = JSON.stringify(linkage, null, 2);

    return [
      {
        relativePath,
        operation: existing ? "modify" : "create",
        content,
        description: existing
          ? "Update Neon project linkage configuration"
          : "Initialize local Neon project linkage metadata",
        classification: "local-linkage"
      }
    ];
  }

  // ==========================================================================
  // 4. planRemoteMutations
  // ==========================================================================

  public async planRemoteMutations(
    input: SetupPlanInput,
    context: SetupContext
  ): Promise<readonly PlannedRemoteMutation[]> {
    const mutations: PlannedRemoteMutation[] = [];
    const existing = inspectLocalNeonProject(input.canonicalProjectRoot);

    const targetEnv = (input.selectedProviders["neon:environment"] ?? existing?.targetEnvironment ?? "production") as HostingEnvironmentTarget;
    const selectedRegion = input.selectedProviders["neon:region"] ?? existing?.regionId;
    const explicitProjectName = input.selectedProviders["neon:project_name"] ?? path.basename(input.canonicalProjectRoot);

    if (!selectedRegion) {
      throw new LaunchFlowError(
        "[REGION_SELECTION_REQUIRED] Explicit region selection is required to plan Neon database provisioning.",
        "REGION_SELECTION_REQUIRED",
        "Specify 'neon:region' (e.g. 'aws-us-east-1', 'aws-us-east-2', 'aws-eu-central-1')."
      );
    }

    const projectId = existing?.projectId ?? `neon-proj-${Date.now()}`;
    const branchId = existing?.branchId ?? (targetEnv === "production" ? "main" : `br-${targetEnv}`);

    if (!existing) {
      mutations.push({
        id: `neon-create-proj-${projectId}`,
        providerId: this.id,
        operationKind: "create-database-project",
        targetResourceId: `neon:project:${projectId}`,
        description: `Provision Neon PostgreSQL project "${explicitProjectName}" in region "${selectedRegion}"`,
        isDestructive: false
      });
    }

    if (targetEnv !== "production" && (!existing || existing.branchId !== branchId)) {
      mutations.push({
        id: `neon-create-branch-${branchId}`,
        providerId: this.id,
        operationKind: "create-database-branch",
        targetResourceId: `neon:branch:${projectId}:${branchId}`,
        description: `Create copy-on-write Neon database branch "${branchId}" for environment "${targetEnv}"`,
        isDestructive: false
      });
    }

    return mutations;
  }

  // ==========================================================================
  // 5. getSecretRequirements
  // ==========================================================================

  public getSecretRequirements(input: SetupPlanInput): readonly SecretRequirement[] {
    return [
      {
        key: "NEON_API_KEY",
        providerId: this.id,
        description: "Neon API Key used for serverless PostgreSQL project and branch management.",
        requiredFor: "hosting-env-var",
        whereToAcquire: "https://console.neon.tech/app/settings/api-keys"
      }
    ];
  }

  // ==========================================================================
  // 6. executeApprovedMutation
  // ==========================================================================

  public async executeApprovedMutation(
    mutation: PlannedRemoteMutation,
    capability: AuthorizedMutationCapability,
    ephemeralSecret: string | null,
    context: SetupContext
  ): Promise<MutationExecutionResult> {
    // 1. Strict capability verification
    if (capability.providerId !== this.id) {
      throw new LaunchFlowError(
        `[CAPABILITY_PROVIDER_MISMATCH] Capability provider mismatch: expected "${this.id}", received "${capability.providerId}".`,
        "CAPABILITY_PROVIDER_MISMATCH"
      );
    }

    if (capability.operationKind !== mutation.operationKind) {
      throw new LaunchFlowError(
        `[CAPABILITY_OPERATION_MISMATCH] Capability operation kind mismatch: capability="${capability.operationKind}", mutation="${mutation.operationKind}".`,
        "CAPABILITY_OPERATION_MISMATCH"
      );
    }

    if (capability.mutationId !== mutation.id) {
      throw new LaunchFlowError(
        `[CAPABILITY_MUTATION_MISMATCH] Capability mutation ID mismatch: capability="${capability.mutationId}", mutation="${mutation.id}".`,
        "CAPABILITY_MUTATION_MISMATCH"
      );
    }

    if (capability.targetResourceId !== mutation.targetResourceId) {
      throw new LaunchFlowError(
        `[CAPABILITY_RESOURCE_MISMATCH] Capability target resource mismatch: capability="${capability.targetResourceId}", mutation="${mutation.targetResourceId}".`,
        "CAPABILITY_RESOURCE_MISMATCH"
      );
    }

    if (path.resolve(capability.canonicalProjectRoot) !== path.resolve(context.canonicalProjectRoot)) {
      throw new LaunchFlowError(
        "[CAPABILITY_PROJECT_ROOT_MISMATCH] Capability project root mismatch: capability canonicalProjectRoot does not match current workspace.",
        "CAPABILITY_PROJECT_ROOT_MISMATCH"
      );
    }

    try {
      switch (mutation.operationKind) {
        case "create-database-project": {
          const parts = mutation.targetResourceId.split(":");
          const projectName = parts[parts.length - 1] ?? "launchflow-project";

          const created = await this._client.createProject({
            name: projectName,
            region_id: "aws-us-east-2"
          });

          return {
            success: true,
            resourceId: `neon:project:${created.project.id}`,
            reconciliationNeeded: false
          };
        }

        case "create-database-branch": {
          const parts = mutation.targetResourceId.split(":");
          const projectId = parts[2] ?? "";
          const branchName = parts[3] ?? "preview";

          const branch = await this._client.createBranch(projectId, {
            name: branchName
          });

          return {
            success: true,
            resourceId: `neon:branch:${projectId}:${branch.branch.id}`,
            reconciliationNeeded: false
          };
        }

        case "create-logical-database": {
          const parts = mutation.targetResourceId.split(":");
          const projectId = parts[2] ?? "";
          const branchId = parts[3] ?? "";
          const dbName = parts[4] ?? "app_db";

          const createdDb = await this._client.createDatabase(projectId, branchId, {
            name: dbName,
            owner_name: "neondb_owner"
          });

          return {
            success: true,
            resourceId: `neon:database:${projectId}:${branchId}:${createdDb.database.name}`,
            reconciliationNeeded: false
          };
        }

        case "create-database-role": {
          const parts = mutation.targetResourceId.split(":");
          const projectId = parts[2] ?? "";
          const branchId = parts[3] ?? "";
          const roleName = parts[4] ?? "app_user";

          const createdRole = await this._client.createRole(projectId, branchId, {
            name: roleName
          });

          return {
            success: true,
            resourceId: `neon:role:${projectId}:${branchId}:${createdRole.role.name}`,
            reconciliationNeeded: false
          };
        }

        case "reset-database-password": {
          const parts = mutation.targetResourceId.split(":");
          const projectId = parts[2] ?? "";
          const branchId = parts[3] ?? "";
          const roleName = parts[4] ?? "";

          await this._client.resetRolePassword(projectId, branchId, roleName);

          return {
            success: true,
            resourceId: `neon:role:${projectId}:${branchId}:${roleName}`,
            reconciliationNeeded: false
          };
        }

        case "resolve-database-connection-uri": {
          const parts = mutation.targetResourceId.split(":");
          const projectId = parts[2] ?? "";
          const dbName = parts[3] ?? "neondb";
          const roleName = parts[4] ?? "neondb_owner";

          await this._client.getConnectionUri(projectId, {
            database_name: dbName,
            role_name: roleName,
            pooled: true
          });

          return {
            success: true,
            resourceId: mutation.targetResourceId,
            reconciliationNeeded: false
          };
        }

        default:
          throw new LaunchFlowError(
            `Unsupported mutation operation kind "${mutation.operationKind}" for provider "${this.id}".`,
            "UNSUPPORTED_OPERATION_KIND"
          );
      }
    } catch (err: unknown) {
      if (err instanceof NeonApiError && err.code === "NEON_UNCERTAIN_REMOTE_STATE") {
        return {
          success: false,
          reconciliationNeeded: true,
          error: err.message
        };
      }

      const errMsg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        reconciliationNeeded: false,
        error: redactNeonApiKey(errMsg, this._client.apiKey)
      };
    }
  }

  // ==========================================================================
  // 7. verifyLinkage
  // ==========================================================================

  public async verifyLinkage(
    context: SetupContext
  ): Promise<{ readonly verified: boolean; readonly diagnostics: readonly string[] }> {
    const linkage = inspectLocalNeonProject(context.canonicalProjectRoot);
    if (!linkage) {
      return {
        verified: false,
        diagnostics: ["No local .neon/project.json linkage found in workspace."]
      };
    }

    try {
      const res = await this._client.getProject(linkage.projectId);
      return {
        verified: true,
        diagnostics: [
          `Active project "${res.project.name}" (ID: ${res.project.id}) verified on Neon control plane.`,
          `Configured region: ${res.project.region_id}, Postgres version: ${res.project.pg_version}.`,
          "Provider linkage verified successfully. Note: Database wire connectivity is separate and unchecked."
        ]
      };
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      return {
        verified: false,
        diagnostics: [
          `Neon project linkage verification failed for ID "${linkage.projectId}": ${redactNeonApiKey(errMsg, this._client.apiKey)}`
        ]
      };
    }
  }

  // ==========================================================================
  // 8. reconcileUncertainState
  // ==========================================================================

  public async reconcileUncertainState(
    mutation: PlannedRemoteMutation,
    context: SetupContext
  ): Promise<MutationExecutionResult> {
    // In accordance with Correction F-01:
    // Does NOT assume matching name or timestamp proves success.
    // Does NOT assume absence from GET /projects proves failure.
    // Preserves UNCERTAIN_REMOTE_STATE and requires fresh approved plan.
    return {
      success: false,
      reconciliationNeeded: true,
      error:
        `Automated reconciliation cannot authoritatively correlate unconfirmed mutation "${mutation.id}" (${mutation.operationKind}) without cryptographic trace ID. Manual intervention and a fresh approved plan are required.`
    };
  }

  // ==========================================================================
  // 9. unlinkRemote
  // ==========================================================================

  public async unlinkRemote(
    capability: AuthorizedUnlinkCapability,
    context: SetupContext
  ): Promise<{ readonly unlinked: boolean; readonly compensationGuide?: string | undefined }> {
    if (capability.providerId !== this.id) {
      throw new LaunchFlowError(
        `Unlink capability provider mismatch: expected "${this.id}", received "${capability.providerId}".`,
        "UNLINK_PROVIDER_MISMATCH"
      );
    }

    if (path.resolve(capability.canonicalProjectRoot) !== path.resolve(context.canonicalProjectRoot)) {
      throw new LaunchFlowError(
        "Unlink capability project root mismatch.",
        "UNLINK_PROJECT_ROOT_MISMATCH"
      );
    }

    // In accordance with Correction F-03:
    // Exclusively removes local linkage metadata (.neon/project.json).
    // ZERO remote DELETE calls are executed.
    const configPath = path.join(context.canonicalProjectRoot, ".neon", "project.json");
    if (fs.existsSync(configPath)) {
      try {
        fs.unlinkSync(configPath);
      } catch {
        // ignore
      }
    }

    const neonDir = path.join(context.canonicalProjectRoot, ".neon");
    if (fs.existsSync(neonDir)) {
      try {
        fs.rmdirSync(neonDir);
      } catch {
        // ignore if not empty
      }
    }

    return {
      unlinked: true,
      compensationGuide:
        "Removed local linkage metadata (.neon/project.json). Remote Neon infrastructure (projects, branches, databases, and compute) remains completely intact in the Neon console."
    };
  }
}
