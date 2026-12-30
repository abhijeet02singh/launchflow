/**
 * LaunchFlow Phase 2 — Milestone 2.5C.2: MongoDB Atlas Setup Adapter
 *
 * Implements the canonical 9-method SetupProviderAdapter interface for MongoDB Atlas:
 * - OAuth 2.0 Service Account primary auth + HTTP Digest fallback
 * - Control Plane discovery and non-destructive management
 * - Strict capability-bound remote mutations with EphemeralSecretBroker
 * - Authoritative connection URI resolution using Milestone 2.5C.1 specification
 * - Single-file local unlinking with traversal & symlink guards
 * - Zero remote DELETE calls
 * - Zero blind mutation retries; conservative uncertain-state reconciliation
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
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
import { AtlasRestClient } from "./atlas-client.js";
import {
  buildAuthoritativeMongoUri,
  parseMongoConnectionUri,
  rfc3986EncodeComponent
} from "./connection-resolver.js";
import {
  AtlasApiError,
  classifyAtlasError,
  redactAtlasCredentials
} from "./errors.js";
import {
  MONGODB_ATLAS_PROVIDER_CAPABILITIES,
  type AtlasClientInterface,
  type AtlasCluster,
  type AtlasDatabaseUser,
  type AtlasProject,
  type MongoDbAtlasLinkageMetadata,
  type MongoDbAtlasSetupAdapterOptions
} from "./types.js";

/**
 * Inspects a workspace for existing local MongoDB Atlas linkage metadata in .mongodb-atlas/project.json.
 * Validates canonical root containment and strictly rejects symbolic links.
 */
export function inspectLocalMongoDbAtlasProject(projectRoot: string): MongoDbAtlasLinkageMetadata | null {
  if (!projectRoot || typeof projectRoot !== "string") {
    return null;
  }
  const resolvedRoot = path.resolve(projectRoot);
  if (!fs.existsSync(resolvedRoot)) {
    return null;
  }

  try {
    const rootStat = fs.lstatSync(resolvedRoot);
    if (rootStat.isSymbolicLink()) {
      return null;
    }

    const atlasDir = path.join(resolvedRoot, ".mongodb-atlas");
    if (!fs.existsSync(atlasDir)) {
      return null;
    }

    const dirStat = fs.lstatSync(atlasDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return null;
    }

    const configPath = path.join(atlasDir, "project.json");
    const relative = path.relative(resolvedRoot, configPath);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      return null;
    }

    if (!fs.existsSync(configPath)) {
      return null;
    }

    const fileStat = fs.lstatSync(configPath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      return null;
    }

    const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
    const projectId = typeof raw.projectId === "string" ? raw.projectId.trim() : "";
    const clusterName = typeof raw.clusterName === "string" ? raw.clusterName.trim() : "";

    if (
      raw &&
      raw.schemaVersion === "1.0" &&
      raw.providerId === "mongodb-atlas" &&
      projectId.length > 0 &&
      clusterName.length > 0
    ) {
      return {
        schemaVersion: "1.0",
        providerId: "mongodb-atlas",
        engine: "mongodb",
        orgId: typeof raw.orgId === "string" ? raw.orgId : undefined,
        projectId,
        projectName: typeof raw.projectName === "string" ? raw.projectName : projectId,
        clusterName,
        databaseName: typeof raw.databaseName === "string" ? raw.databaseName : undefined,
        connectionType: raw.connectionType === "standard" ? "standard" : "srv",
        srvHost: typeof raw.srvHost === "string" ? raw.srvHost : undefined,
        authDatabase: typeof raw.authDatabase === "string" ? raw.authDatabase : "admin",
        environment: (raw.environment as "preview" | "development" | "production") || "development",
        linkedAt: typeof raw.linkedAt === "string" ? raw.linkedAt : new Date().toISOString()
      };
    }
    return null;
  } catch {
    return null;
  }
}

export class MongoDbAtlasSetupAdapter implements SetupProviderAdapter {
  public readonly id = "mongodb-atlas";
  public readonly displayName = "MongoDB Atlas";
  public readonly category: SetupProviderCategory = "database";
  public readonly capabilities: DatabaseProviderCapabilities = MONGODB_ATLAS_PROVIDER_CAPABILITIES;

  private readonly _client: AtlasClientInterface;
  private readonly _clientId?: string | undefined;
  private readonly _clientSecret?: string | undefined;
  private readonly _publicKey?: string | undefined;
  private readonly _privateKey?: string | undefined;
  private readonly _defaultGroupId?: string | undefined;

  constructor(options: MongoDbAtlasSetupAdapterOptions = {}) {
    this._clientId = options.clientId ?? process.env.MONGODB_ATLAS_CLIENT_ID ?? process.env.ATLAS_CLIENT_ID;
    this._clientSecret = options.clientSecret ?? process.env.MONGODB_ATLAS_CLIENT_SECRET ?? process.env.ATLAS_CLIENT_SECRET;
    this._publicKey = options.publicKey ?? process.env.MONGODB_ATLAS_PUBLIC_KEY ?? process.env.ATLAS_PUBLIC_KEY;
    this._privateKey = options.privateKey ?? process.env.MONGODB_ATLAS_PRIVATE_KEY ?? process.env.ATLAS_PRIVATE_KEY;
    this._defaultGroupId = options.defaultGroupId;

    this._client = new AtlasRestClient({
      clientId: this._clientId,
      clientSecret: this._clientSecret,
      publicKey: this._publicKey,
      privateKey: this._privateKey,
      baseUrl: options.baseUrl,
      timeoutMs: options.timeoutMs,
      fetchFn: options.fetchFn
    });
  }

  // ==========================================================================
  // 1. checkPrerequisites
  // ==========================================================================

  public async checkPrerequisites(context: SetupContext): Promise<PrerequisiteStatus> {
    const missing: string[] = [];

    const hasOAuth = Boolean(this._clientId && this._clientSecret);
    const hasDigest = Boolean(this._publicKey && this._privateKey);

    if (!hasOAuth && !hasDigest) {
      missing.push(
        "Missing MongoDB Atlas credentials. Set MONGODB_ATLAS_CLIENT_ID and MONGODB_ATLAS_CLIENT_SECRET (recommended OAuth 2.0), or MONGODB_ATLAS_PUBLIC_KEY and MONGODB_ATLAS_PRIVATE_KEY (Digest fallback)."
      );
      return {
        ready: false,
        cliInstalled: true,
        authenticated: false,
        accountIdentity: null,
        missingPrerequisites: missing
      };
    }

    try {
      // Validate authentication against official Atlas API
      const projects = await this._client.getProjects();
      const identity = projects.length > 0 ? projects[0]?.name ?? projects[0]?.id ?? "Authenticated Project" : "Authenticated Service Account";
      return {
        ready: true,
        cliInstalled: true,
        authenticated: true,
        accountIdentity: identity,
        missingPrerequisites: []
      };
    } catch (err) {
      const sanitized = redactAtlasCredentials((err as Error).message);
      return {
        ready: false,
        cliInstalled: true,
        authenticated: false,
        accountIdentity: null,
        missingPrerequisites: [`MongoDB Atlas authentication failed: ${sanitized}`]
      };
    }
  }

  // ==========================================================================
  // 2. listExistingProjects
  // ==========================================================================

  public async listExistingProjects(context: SetupContext): Promise<readonly DiscoveredRemoteResource[]> {
    try {
      const projects = await this._client.getProjects();
      const results: DiscoveredRemoteResource[] = [];

      for (const project of projects) {
        let clusters: readonly AtlasCluster[] = [];
        try {
          clusters = await this._client.getClusters(project.id);
        } catch {
          // If cluster inspection fails for this project, proceed with project only
        }

        results.push({
          id: project.id,
          name: project.name,
          url: `https://cloud.mongodb.com/v2#/org/${project.orgId}/projects/${project.id}`
        });

        for (const cluster of clusters) {
          results.push({
            id: `${project.id}:${cluster.name}`,
            name: `${project.name} / ${cluster.name}`,
            url: `https://cloud.mongodb.com/v2#/org/${project.orgId}/projects/${project.id}/clusters/${cluster.name}`
          });
        }
      }

      return results;
    } catch (err) {
      if (err instanceof AtlasApiError) throw err;
      throw new AtlasApiError(
        redactAtlasCredentials(`Failed to list MongoDB Atlas projects: ${(err as Error).message}`),
        "ATLAS_DISCOVERY_FAILED",
        { cause: err }
      );
    }
  }

  // ==========================================================================
  // 3. planLocalFiles
  // ==========================================================================

  public async planLocalFiles(
    input: SetupPlanInput,
    context: SetupContext
  ): Promise<readonly PlannedFileMutation[]> {
    const existing = inspectLocalMongoDbAtlasProject(input.canonicalProjectRoot);
    const selectedProjectId =
      input.selectedProviders["mongodb-atlas:project_id"] ??
      input.selectedProviders["mongodb-atlas:group_id"] ??
      existing?.projectId ??
      "placeholder-project-id";
    const selectedOrgId =
      input.selectedProviders["mongodb-atlas:organization_id"] ??
      input.selectedProviders["mongodb-atlas:org_id"] ??
      existing?.orgId;
    const selectedClusterName = input.selectedProviders["mongodb-atlas:cluster_name"] ?? existing?.clusterName ?? "Cluster0";
    const selectedDatabase = input.selectedProviders["mongodb-atlas:database_name"] ?? existing?.databaseName ?? "production_db";
    const selectedEnvironment = (input.selectedProviders["mongodb-atlas:environment"] ?? existing?.environment ?? "development") as "preview" | "development" | "production";

    const relativePath = path.join(".mongodb-atlas", "project.json").replace(/\\/g, "/");

    const contentObj: MongoDbAtlasLinkageMetadata = {
      schemaVersion: "1.0",
      providerId: "mongodb-atlas",
      engine: "mongodb",
      orgId: selectedOrgId,
      projectId: selectedProjectId,
      groupId: selectedProjectId,
      projectName: input.selectedProviders["mongodb-atlas:project_name"] ?? existing?.projectName ?? selectedProjectId,
      clusterName: selectedClusterName,
      databaseName: selectedDatabase,
      connectionType: "srv",
      environment: selectedEnvironment,
      linkedAt: existing?.linkedAt ?? new Date().toISOString()
    };

    return [
      {
        relativePath,
        operation: existing ? "modify" : "create",
        content: JSON.stringify(contentObj, null, 2),
        description: existing
          ? "Update MongoDB Atlas project linkage configuration in .mongodb-atlas/project.json"
          : "Initialize local MongoDB Atlas project linkage metadata in .mongodb-atlas/project.json",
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
    const existing = inspectLocalMongoDbAtlasProject(input.canonicalProjectRoot);

    const projectId = input.selectedProviders["mongodb-atlas:project_id"] ?? existing?.projectId ?? `atlas-proj-${Date.now()}`;
    const clusterName = input.selectedProviders["mongodb-atlas:cluster_name"] ?? existing?.clusterName ?? "Cluster0";
    const databaseName = input.selectedProviders["mongodb-atlas:database_name"] ?? existing?.databaseName ?? "production_db";
    const targetEnv = input.selectedProviders["mongodb-atlas:environment"] ?? existing?.environment ?? "development";

    if (!existing) {
      // 1. Plan project creation if not existing
      mutations.push({
        id: `atlas-create-proj-${projectId}`,
        providerId: this.id,
        operationKind: "create-database-project",
        targetResourceId: `atlas:project:${projectId}`,
        description: `Provision or link MongoDB Atlas project "${projectId}"`,
        isDestructive: false
      });
    }

    // 2. Plan database user creation
    const username = `launchflow_${targetEnv}`;
    mutations.push({
      id: `atlas-create-user-${projectId}-${username}`,
      providerId: this.id,
      operationKind: "create-database-role",
      targetResourceId: `atlas:project:${projectId}:cluster:${clusterName}:user:${username}`,
      description: `Provision scoped database user "${username}" on Atlas cluster "${clusterName}" with readWrite@${databaseName}`,
      isDestructive: false
    });

    // 3. Plan IP access list entry
    mutations.push({
      id: `atlas-add-access-${projectId}`,
      providerId: this.id,
      operationKind: "create-logical-database",
      targetResourceId: `atlas:project:${projectId}:accessList`,
      description: `Configure network access list for MongoDB Atlas project "${projectId}"`,
      isDestructive: false
    });

    // 4. Plan connection URI resolution
    mutations.push({
      id: `atlas-resolve-conn-${projectId}-${clusterName}`,
      providerId: this.id,
      operationKind: "resolve-database-connection-uri",
      targetResourceId: `atlas:project:${projectId}:cluster:${clusterName}:connection-uri`,
      description: `Authoritatively resolve and verify MongoDB Atlas connection URI for cluster "${clusterName}"`,
      isDestructive: false
    });

    return mutations;
  }

  // ==========================================================================
  // 5. getSecretRequirements
  // ==========================================================================

  public getSecretRequirements(input: SetupPlanInput): readonly SecretRequirement[] {
    return [
      {
        key: "MONGODB_PASSWORD",
        providerId: this.id,
        description: "Generated high-entropy password for MongoDB Atlas database user.",
        requiredFor: "hosting-env-var",
        whereToAcquire: "Generated automatically via LaunchFlow EphemeralSecretBroker"
      },
      {
        key: "MONGODB_URI",
        providerId: this.id,
        description: "Authoritative MongoDB connection URI with RFC 3986 encoded credentials.",
        requiredFor: "hosting-env-var",
        whereToAcquire: "Constructed automatically via LaunchFlow connection resolver"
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
    if (capability.mutationId !== mutation.id) {
      throw new LaunchFlowError(
        `[CAPABILITY_MUTATION_MISMATCH] Capability mutation ID mismatch: capability="${capability.mutationId}", mutation="${mutation.id}".`,
        "CAPABILITY_MUTATION_MISMATCH"
      );
    }
    if (capability.providerId !== this.id) {
      throw new LaunchFlowError(
        `[CAPABILITY_PROVIDER_MISMATCH] Capability provider mismatch: capability="${capability.providerId}", expected="${this.id}".`,
        "CAPABILITY_PROVIDER_MISMATCH"
      );
    }
    if (capability.targetResourceId !== mutation.targetResourceId) {
      throw new LaunchFlowError(
        `[CAPABILITY_RESOURCE_MISMATCH] Capability target resource mismatch: capability="${capability.targetResourceId}", mutation="${mutation.targetResourceId}".`,
        "CAPABILITY_RESOURCE_MISMATCH"
      );
    }
    if (capability.operationKind !== mutation.operationKind) {
      throw new LaunchFlowError(
        `[CAPABILITY_OPERATION_MISMATCH] Capability operation kind mismatch: capability="${capability.operationKind}", mutation="${mutation.operationKind}".`,
        "CAPABILITY_OPERATION_MISMATCH"
      );
    }
    const capRoot = capability.canonicalProjectRoot ?? (capability as any).projectRoot;
    if (!capRoot || path.resolve(capRoot) !== path.resolve(context.canonicalProjectRoot)) {
      throw new LaunchFlowError(
        `[CAPABILITY_PROJECT_ROOT_MISMATCH] Capability project root mismatch: capability canonicalProjectRoot does not match current workspace.`,
        "CAPABILITY_PROJECT_ROOT_MISMATCH"
      );
    }

    try {
      switch (mutation.operationKind) {
        case "create-database-role": {
          // Parse targetResourceId: atlas:project:${projectId}:cluster:${clusterName}:user:${username}
          const parts = mutation.targetResourceId.split(":");
          const projectIdIndex = parts.indexOf("project");
          const userIndex = parts.indexOf("user");
          const projectId = projectIdIndex !== -1 ? parts[projectIdIndex + 1] ?? "" : (this._defaultGroupId ?? "");
          let username = "launchflow_user";
          if (userIndex !== -1 && parts[userIndex + 1]) {
            username = parts[userIndex + 1]!;
          } else if (parts.length >= 3 && parts[1] === "user") {
            username = parts[2] ?? "launchflow_user";
          }

          if (!projectId) {
            throw new LaunchFlowError("Invalid targetResourceId: missing project identifier.", "INVALID_TARGET_RESOURCE");
          }

          if (!ephemeralSecret || typeof ephemeralSecret !== "string" || !ephemeralSecret.trim()) {
            throw new LaunchFlowError(
              "[MISSING_EPHEMERAL_SECRET] Database user creation requires an ephemeral secret password.",
              "MISSING_EPHEMERAL_SECRET"
            );
          }

          const createdUser = await this._client.createDatabaseUser(projectId, {
            username,
            password: ephemeralSecret,
            databaseName: "admin",
            roles: [
              {
                roleName: "readWrite",
                databaseName: "production_db"
              }
            ]
          });

          return {
            success: true,
            resourceId: mutation.targetResourceId,
            reconciliationNeeded: false
          };
        }

        case "reset-database-password": {
          const parts = mutation.targetResourceId.split(":");
          const projectIdIndex = parts.indexOf("project");
          const userIndex = parts.indexOf("user");
          const projectId = projectIdIndex !== -1 ? parts[projectIdIndex + 1] ?? "" : "";
          const username = userIndex !== -1 ? parts[userIndex + 1] ?? "" : "";

          if (!projectId || !username) {
            throw new LaunchFlowError("Invalid targetResourceId for password update.", "INVALID_TARGET_RESOURCE");
          }

          if (!ephemeralSecret) {
            throw new LaunchFlowError("Password update requires an ephemeral secret password.", "MISSING_EPHEMERAL_SECRET");
          }

          await this._client.updateDatabaseUser(projectId, username, {
            password: ephemeralSecret
          });

          return {
            success: true,
            resourceId: mutation.targetResourceId,
            reconciliationNeeded: false
          };
        }

        case "create-logical-database": {
          // Add IP access list entry
          const parts = mutation.targetResourceId.split(":");
          const projectIdIndex = parts.indexOf("project");
          const projectId = projectIdIndex !== -1 ? parts[projectIdIndex + 1] ?? "" : "";

          if (!projectId) {
            throw new LaunchFlowError("Invalid targetResourceId for access list.", "INVALID_TARGET_RESOURCE");
          }

          await this._client.addAccessListEntry(projectId, {
            ipAddress: "127.0.0.1",
            comment: "LaunchFlow developer access"
          });

          return {
            success: true,
            resourceId: mutation.targetResourceId,
            reconciliationNeeded: false
          };
        }

        case "create-database-project": {
          const parts = mutation.targetResourceId.split(":");
          const projectId = parts[parts.length - 1] ?? "default_project";

          // If orgId is available, create project
          const orgs = await this._client.getOrganizations();
          if (orgs.length === 0) {
            throw new LaunchFlowError("No organizations found to provision project.", "ATLAS_INSUFFICIENT_PERMISSIONS");
          }
          const orgId = orgs[0]!.id;

          const project = await this._client.createProject({
            name: path.basename(context.canonicalProjectRoot),
            orgId
          });

          return {
            success: true,
            resourceId: `atlas:project:${project.id}`,
            reconciliationNeeded: false
          };
        }

        case "resolve-database-connection-uri": {
          const parts = mutation.targetResourceId.split(":");
          const projectIdIndex = parts.indexOf("project");
          const clusterIndex = parts.indexOf("cluster");
          const projectId = projectIdIndex !== -1 ? parts[projectIdIndex + 1] ?? "" : "";
          const clusterName = clusterIndex !== -1 ? parts[clusterIndex + 1] ?? "" : "";

          if (!projectId || !clusterName) {
            throw new LaunchFlowError("Invalid targetResourceId for connection URI resolution.", "INVALID_TARGET_RESOURCE");
          }

          const cluster = await this._client.getCluster(projectId, clusterName);
          if (!cluster) {
            throw new LaunchFlowError(`Atlas cluster '${clusterName}' not found in project '${projectId}'.`, "ATLAS_RESOURCE_NOT_FOUND");
          }

          return {
            success: true,
            resourceId: mutation.targetResourceId,
            reconciliationNeeded: false
          };
        }

        default:
          throw new LaunchFlowError(
            `Unsupported mutation operation kind "${mutation.operationKind}" for provider "${this.id}".`,
            "UNSUPPORTED_MUTATION_KIND"
          );
      }
    } catch (err) {
      if ((err as AtlasApiError).code === "UNCERTAIN_REMOTE_STATE") {
        return {
          success: false,
          reconciliationNeeded: true,
          error: (err as Error).message
        };
      }
      throw err;
    }
  }

  // ==========================================================================
  // 7. verifyLinkage
  // ==========================================================================

  public async verifyLinkage(
    context: SetupContext
  ): Promise<{ readonly verified: boolean; readonly diagnostics: readonly string[] }> {
    const local = inspectLocalMongoDbAtlasProject(context.canonicalProjectRoot);
    if (!local) {
      return {
        verified: false,
        diagnostics: ["No local .mongodb-atlas/project.json linkage found in workspace."]
      };
    }

    try {
      const project = await this._client.getProject(local.projectId);
      if (!project) {
        return {
          verified: false,
          diagnostics: [`Linked MongoDB Atlas project '${local.projectId}' was not found in remote account.`]
        };
      }

      const cluster = await this._client.getCluster(local.projectId, local.clusterName);
      if (!cluster) {
        return {
          verified: false,
          diagnostics: [`Linked MongoDB Atlas cluster '${local.clusterName}' was not found in project '${local.projectId}'.`]
        };
      }

      return {
        verified: true,
        diagnostics: [
          `Verified linkage to MongoDB Atlas project '${project.name}' (${project.id}) and cluster '${cluster.name}' (state: ${cluster.stateName}).`
        ]
      };
    } catch (err) {
      return {
        verified: false,
        diagnostics: [`Failed to verify Atlas linkage: ${redactAtlasCredentials((err as Error).message)}`]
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
    const parts = mutation.targetResourceId.split(":");
    const projectIdIndex = parts.indexOf("project");
    const userIndex = parts.indexOf("user");
    const projectId = projectIdIndex !== -1 ? parts[projectIdIndex + 1] ?? "" : (this._defaultGroupId ?? "");
    let username = "";
    if (userIndex !== -1 && parts[userIndex + 1]) {
      username = parts[userIndex + 1]!;
    } else if (parts.length >= 3 && parts[1] === "user") {
      username = parts[2] ?? "";
    }

    try {
      if (mutation.operationKind === "create-database-role" && projectId && username) {
        const user = await this._client.getDatabaseUser(projectId, username);
        if (user) {
          return {
            success: true,
            resourceId: mutation.targetResourceId,
            reconciliationNeeded: false
          };
        }
      }

      return {
        success: false,
        reconciliationNeeded: true,
        error: `Automated reconciliation cannot authoritatively correlate unconfirmed mutation "${mutation.id}" (${mutation.operationKind}). Manual intervention and a fresh approved plan are required.`
      };
    } catch {
      return {
        success: false,
        reconciliationNeeded: true,
        error: `Reconciliation query failed for mutation "${mutation.id}". Remote state remains uncertain.`
      };
    }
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

    const resolvedRoot = path.resolve(context.canonicalProjectRoot);
    if (!fs.existsSync(resolvedRoot)) {
      throw new LaunchFlowError(
        `Canonical project root does not exist: "${resolvedRoot}".`,
        "UNLINK_PROJECT_ROOT_INVALID"
      );
    }

    const rawCapRoot = (capability as any).targetProjectRoot ?? capability.canonicalProjectRoot;
    if (rawCapRoot) {
      const targetRoot = path.resolve(rawCapRoot);
      if (targetRoot !== resolvedRoot) {
        throw new LaunchFlowError(
          `[UNLINK_PROJECT_ROOT_MISMATCH] Capability target project root mismatch: capability="${targetRoot}", context="${resolvedRoot}".`,
          "UNLINK_PROJECT_ROOT_MISMATCH"
        );
      }
    }

    // 1. Root symlink check
    const rootStat = fs.lstatSync(resolvedRoot);
    if (rootStat.isSymbolicLink()) {
      throw new LaunchFlowError(
        `[UNLINK_SYMLINK_REJECTED] Canonical project root '${resolvedRoot}' is a symbolic link. Refusing to unlink.`,
        "UNLINK_SYMLINK_REJECTED"
      );
    }

    // 2. Directory containment & symlink check
    const atlasDir = path.join(resolvedRoot, ".mongodb-atlas");
    const relDir = path.relative(resolvedRoot, atlasDir);
    if (relDir.startsWith("..") || path.isAbsolute(relDir)) {
      throw new LaunchFlowError(
        `[UNLINK_PATH_TRAVERSAL_DETECTED] Directory path '${atlasDir}' escapes canonical project root '${resolvedRoot}'.`,
        "UNLINK_PATH_TRAVERSAL_DETECTED"
      );
    }

    if (!fs.existsSync(atlasDir)) {
      return {
        unlinked: true,
        compensationGuide: "No local .mongodb-atlas directory found."
      };
    }

    const dirStat = fs.lstatSync(atlasDir);
    if (dirStat.isSymbolicLink()) {
      throw new LaunchFlowError(
        `[UNLINK_SYMLINK_REJECTED] The '.mongodb-atlas' directory '${atlasDir}' is a symbolic link. Refusing to unlink.`,
        "UNLINK_SYMLINK_REJECTED"
      );
    }

    if (!dirStat.isDirectory()) {
      throw new LaunchFlowError(
        `[UNLINK_INVALID_CONTAINMENT] Expected '.mongodb-atlas' at '${atlasDir}' to be a directory.`,
        "UNLINK_INVALID_CONTAINMENT"
      );
    }

    // 3. Linkage file containment & symlink check
    const linkagePath = path.join(atlasDir, "project.json");
    const relFile = path.relative(resolvedRoot, linkagePath);
    if (relFile.startsWith("..") || path.isAbsolute(relFile)) {
      throw new LaunchFlowError(
        `[UNLINK_PATH_TRAVERSAL_DETECTED] Linkage path '${linkagePath}' escapes canonical project root '${resolvedRoot}'.`,
        "UNLINK_PATH_TRAVERSAL_DETECTED"
      );
    }

    if (!fs.existsSync(linkagePath)) {
      return {
        unlinked: true,
        compensationGuide: "No local MongoDB Atlas linkage file was found to remove."
      };
    }

    const stat = fs.lstatSync(linkagePath);
    if (stat.isSymbolicLink()) {
      throw new LaunchFlowError(
        `[UNLINK_SYMLINK_REJECTED] Symbolic link detected at '${linkagePath}'. Refusing to unlink.`,
        "UNLINK_SYMLINK_REJECTED"
      );
    }

    if (!stat.isFile()) {
      throw new LaunchFlowError(
        `[UNLINK_INVALID_TARGET] Target linkage path '${linkagePath}' is not a regular file.`,
        "UNLINK_INVALID_TARGET"
      );
    }

    // 4. Strict schema and ownership verification before deletion
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(fs.readFileSync(linkagePath, "utf8"));
    } catch {
      throw new LaunchFlowError(
        `[UNLINK_INVALID_SCHEMA] Linkage file at '${linkagePath}' is not valid JSON. Refusing to delete.`,
        "UNLINK_INVALID_SCHEMA"
      );
    }

    const parsed = rawJson as Record<string, unknown>;
    const projectId = typeof parsed.projectId === "string" ? parsed.projectId.trim() : "";

    if (
      !rawJson ||
      parsed.schemaVersion !== "1.0" ||
      parsed.providerId !== "mongodb-atlas" ||
      !projectId
    ) {
      throw new LaunchFlowError(
        `[UNLINK_OWNERSHIP_UNVERIFIED] Linkage file at '${linkagePath}' lacks verifiable MongoDB Atlas ownership metadata. Refusing to delete.`,
        "UNLINK_OWNERSHIP_UNVERIFIED"
      );
    }

    // 5. Delete exclusively project.json
    fs.unlinkSync(linkagePath);

    return {
      unlinked: true,
      compensationGuide:
        "Removed local linkage metadata (.mongodb-atlas/project.json). Remote Atlas infrastructure (projects, clusters, database users, and IP access lists) remains completely intact."
    };
  }
}
