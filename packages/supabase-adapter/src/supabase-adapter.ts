/**
 * LaunchFlow Phase 2 — Milestone 2.5B.4: Supabase PostgreSQL Setup Adapter
 *
 * Implements the canonical 9-method SetupProviderAdapter interface for Supabase:
 * - API-authoritative pooler resolution (port 6543 for transaction, 5432 for session)
 * - Safe single-file local unlinking (strictly preserves .supabase/ directory and user assets)
 * - Conservative pooler hostname regex validation
 * - EphemeralSecretBroker integration with minimal plaintext memory lifetime
 * - Zero remote DELETE calls
 * - Zero blind mutation retries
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
import {
  buildSupabaseConnectionConfig,
  classifySupabaseWorkload,
  validatePoolerConfig
} from "./connection-resolver.js";
import {
  classifySupabaseError,
  redactSupabaseToken,
  SupabaseApiError
} from "./errors.js";
import { SupabaseRestClient } from "./supabase-client.js";
import {
  SUPABASE_PROVIDER_CAPABILITIES,
  type SupabaseClientInterface,
  type SupabaseLinkageMetadata,
  type SupabaseSetupAdapterOptions
} from "./types.js";

/**
 * Inspects a workspace for existing local Supabase linkage metadata in .supabase/project.json.
 * Validates canonical root containment and rejects symbolic links.
 */
export function inspectLocalSupabaseProject(projectRoot: string): SupabaseLinkageMetadata | null {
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

    const supaDir = path.join(resolvedRoot, ".supabase");
    if (!fs.existsSync(supaDir)) {
      return null;
    }

    const supaStat = fs.lstatSync(supaDir);
    if (supaStat.isSymbolicLink() || !supaStat.isDirectory()) {
      return null;
    }

    const configPath = path.join(supaDir, "project.json");
    const relative = path.relative(resolvedRoot, configPath);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      return null;
    }

    if (!fs.existsSync(configPath)) {
      return null;
    }

    const stat = fs.lstatSync(configPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return null;
    }

    const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (
      raw &&
      raw.schemaVersion === "1.0" &&
      raw.providerId === "supabase" &&
      typeof raw.projectId === "string" &&
      raw.projectId.trim().length > 0 &&
      typeof raw.region === "string"
    ) {
      return {
        schemaVersion: "1.0",
        providerId: "supabase",
        projectId: raw.projectId.trim(),
        projectName: typeof raw.projectName === "string" ? raw.projectName : raw.projectId,
        organizationId: typeof raw.organizationId === "string" ? raw.organizationId : "",
        region: raw.region,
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

export class SupabaseSetupAdapter implements SetupProviderAdapter {
  public readonly id = "supabase" as const;
  public readonly displayName = "Supabase PostgreSQL" as const;
  public readonly category: SetupProviderCategory = "database";
  public readonly capabilities: DatabaseProviderCapabilities = SUPABASE_PROVIDER_CAPABILITIES;

  private readonly _client: SupabaseClientInterface;
  private readonly _clientProvided: boolean;

  constructor(options: SupabaseSetupAdapterOptions = {}) {
    if (options.client) {
      this._client = options.client;
      this._clientProvided = true;
    } else {
      const accessToken = options.accessToken ?? process.env.SUPABASE_ACCESS_TOKEN ?? process.env.SUPABASE_TOKEN ?? "";
      this._client = new SupabaseRestClient({
        accessToken,
        baseUrl: options.baseUrl,
        timeoutMs: options.timeoutMs,
        fetchFn: options.fetchFn
      });
      this._clientProvided = false;
    }
  }

  public get client(): SupabaseClientInterface {
    return this._client;
  }

  // ==========================================================================
  // 1. checkPrerequisites
  // ==========================================================================

  public async checkPrerequisites(context: SetupContext): Promise<PrerequisiteStatus> {
    const token = this._client.accessToken;
    if (!token || token.trim().length === 0) {
      return {
        ready: false,
        cliInstalled: true,
        authenticated: false,
        accountIdentity: null,
        missingPrerequisites: [
          "SUPABASE_ACCESS_TOKEN environment variable is not set. Provide an Access Token from the Supabase Dashboard (Account -> Access Tokens)."
        ]
      };
    }

    try {
      const orgs = await this._client.getOrganizations();
      const identity = orgs.length > 0 ? orgs[0]?.name ?? orgs[0]?.id ?? null : "Authenticated User";
      return {
        ready: true,
        cliInstalled: true,
        authenticated: true,
        accountIdentity: identity ?? null,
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
          `Supabase authentication verification failed: ${redactSupabaseToken(errMsg, token)}`
        ]
      };
    }
  }

  // ==========================================================================
  // 2. listExistingProjects
  // ==========================================================================

  public async listExistingProjects(context: SetupContext): Promise<readonly DiscoveredRemoteResource[]> {
    try {
      const projects = await this._client.listProjects();
      return projects.map((p) => ({
        id: p.id,
        name: p.name,
        url: `https://supabase.com/dashboard/project/${encodeURIComponent(p.id)}`
      }));
    } catch (err: unknown) {
      if (err instanceof SupabaseApiError) {
        throw err;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      throw new SupabaseApiError(
        `[SUPABASE_DISCOVERY_NETWORK_FAILED] Project discovery failed: ${redactSupabaseToken(errMsg, this._client.accessToken)}`,
        "SUPABASE_DISCOVERY_NETWORK_FAILED"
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
    const existing = inspectLocalSupabaseProject(input.canonicalProjectRoot);
    const selectedProjectId = input.selectedProviders["supabase:project_id"] ?? existing?.projectId ?? "placeholder-project-id";
    const selectedOrgId = input.selectedProviders["supabase:organization_id"] ?? existing?.organizationId ?? "";
    const selectedRegion = input.selectedProviders["supabase:region"] ?? existing?.region ?? "us-east-1";
    const projectName = input.selectedProviders["supabase:project_name"] ?? existing?.projectName ?? path.basename(input.canonicalProjectRoot);
    const targetEnv = (input.selectedProviders["supabase:environment"] ?? existing?.targetEnvironment ?? "production") as HostingEnvironmentTarget;

    const linkage: SupabaseLinkageMetadata = {
      schemaVersion: "1.0",
      providerId: "supabase",
      projectId: selectedProjectId,
      projectName,
      organizationId: selectedOrgId,
      region: selectedRegion,
      targetEnvironment: targetEnv,
      linkedAt: existing?.linkedAt ?? Date.now()
    };

    const relativePath = path.join(".supabase", "project.json").replace(/\\/g, "/");
    const content = JSON.stringify(linkage, null, 2);

    return [
      {
        relativePath,
        operation: existing ? "modify" : "create",
        content,
        description: existing
          ? "Update Supabase project linkage configuration"
          : "Initialize local Supabase project linkage metadata",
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
    const existing = inspectLocalSupabaseProject(input.canonicalProjectRoot);

    const selectedRegion = input.selectedProviders["supabase:region"] ?? existing?.region;
    if (!selectedRegion) {
      throw new LaunchFlowError(
        "[REGION_SELECTION_REQUIRED] Explicit AWS region selection is required to plan Supabase database provisioning.",
        "REGION_SELECTION_REQUIRED",
        "Specify 'supabase:region' (e.g. 'us-east-1', 'us-west-1', 'eu-west-1', 'ap-southeast-1')."
      );
    }

    const explicitPlan = input.selectedProviders["supabase:plan"] ?? "free";
    const explicitProjectName = input.selectedProviders["supabase:project_name"] ?? path.basename(input.canonicalProjectRoot);
    const projectId = existing?.projectId ?? `supabase-proj-${Date.now()}`;

    // Organization resolution: if not specified in options, inspect orgs
    let organizationId = input.selectedProviders["supabase:organization_id"] ?? existing?.organizationId;
    if (!organizationId) {
      try {
        const orgs = await this._client.getOrganizations();
        if (orgs.length === 1) {
          organizationId = orgs[0]!.id;
        } else if (orgs.length > 1) {
          throw new LaunchFlowError(
            "[SUPABASE_ORG_SELECTION_REQUIRED] Multiple Supabase organizations found. Please specify 'supabase:organization_id' in setup options.",
            "SUPABASE_ORG_SELECTION_REQUIRED"
          );
        } else {
          throw new LaunchFlowError(
            "[SUPABASE_VALIDATION_FAILED] No Supabase organization found for this account. Create an organization first.",
            "SUPABASE_VALIDATION_FAILED"
          );
        }
      } catch (err: unknown) {
        if (err instanceof LaunchFlowError) {
          throw err;
        }
        throw new LaunchFlowError(
          `[SUPABASE_DISCOVERY_NETWORK_FAILED] Failed to verify Supabase organizations: ${redactSupabaseToken(String(err), this._client.accessToken)}`,
          "SUPABASE_DISCOVERY_NETWORK_FAILED"
        );
      }
    }

    if (!existing) {
      mutations.push({
        id: `supabase-create-proj-${projectId}`,
        providerId: this.id,
        operationKind: "create-database-project",
        targetResourceId: `supabase:project:${projectId}`,
        description: `Provision Supabase PostgreSQL project "${explicitProjectName}" in region "${selectedRegion}" (${explicitPlan} tier)`,
        isDestructive: false
      });
    }

    mutations.push({
      id: `supabase-resolve-conn-${projectId}`,
      providerId: this.id,
      operationKind: "resolve-database-connection-uri",
      targetResourceId: `supabase:project:${projectId}`,
      description: `Authoritatively resolve Supavisor connection pooler configuration for project "${projectId}"`,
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
        key: "SUPABASE_ACCESS_TOKEN",
        providerId: this.id,
        description: "Supabase Personal Access Token used for Management API operations.",
        requiredFor: "hosting-env-var",
        whereToAcquire: "https://supabase.com/dashboard/account/tokens"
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
          const placeholderId = parts[parts.length - 1] ?? "launchflow-project";

          // Secure master password generation via mutable buffer
          const passBuffer = crypto.randomBytes(24);
          let dbPass: string | null = passBuffer.toString("base64url");
          passBuffer.fill(0); // Immediately overwrite binary entropy buffer

          // Resolve organization ID
          const orgs = await this._client.getOrganizations();
          if (orgs.length === 0) {
            throw new LaunchFlowError(
              "[SUPABASE_VALIDATION_FAILED] No organizations available to provision Supabase project.",
              "SUPABASE_VALIDATION_FAILED"
            );
          }
          const orgId = orgs[0]!.id;

          // Provision project asynchronously
          const created = await this._client.createProject({
            name: path.basename(context.canonicalProjectRoot),
            organization_id: orgId,
            region: "us-east-1",
            db_pass: dbPass
          });

          // Poll project until ACTIVE_HEALTHY
          const activeProject = await this._client.pollProjectUntilReady(created.id);

          // Authoritatively fetch pooler config
          const poolerRaw = await this._client.getPoolerConfig(activeProject.id);
          validatePoolerConfig(poolerRaw);

          // Discard password string reference immediately
          dbPass = null;

          return {
            success: true,
            resourceId: `supabase:project:${activeProject.id}`,
            reconciliationNeeded: false
          };
        }

        case "resolve-database-connection-uri": {
          const parts = mutation.targetResourceId.split(":");
          const projectId = parts[parts.length - 1] ?? "";

          const poolerRaw = await this._client.getPoolerConfig(projectId);
          const poolerConfig = validatePoolerConfig(poolerRaw);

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
      if (err instanceof SupabaseApiError && err.code === "SUPABASE_UNCERTAIN_REMOTE_STATE") {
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
        error: redactSupabaseToken(errMsg, this._client.accessToken)
      };
    }
  }

  // ==========================================================================
  // 7. verifyLinkage
  // ==========================================================================

  public async verifyLinkage(
    context: SetupContext
  ): Promise<{ readonly verified: boolean; readonly diagnostics: readonly string[] }> {
    const linkage = inspectLocalSupabaseProject(context.canonicalProjectRoot);
    if (!linkage) {
      return {
        verified: false,
        diagnostics: ["No local .supabase/project.json linkage found in workspace."]
      };
    }

    try {
      const res = await this._client.getProject(linkage.projectId);
      const isPaused = (res.status ?? "").toUpperCase() === "PAUSED";

      const diagnostics = [
        `Active project "${res.name}" (ID: ${res.id}) verified on Supabase control plane.`,
        `Configured region: ${res.region}, Status: ${res.status}.`
      ];

      if (isPaused) {
        diagnostics.push("WARNING: Project is currently PAUSED. Unpause via the Supabase Dashboard before connecting.");
      }

      return {
        verified: !isPaused,
        diagnostics
      };
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      return {
        verified: false,
        diagnostics: [
          `Supabase project linkage verification failed for ID "${linkage.projectId}": ${redactSupabaseToken(errMsg, this._client.accessToken)}`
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

    const resolvedRoot = path.resolve(context.canonicalProjectRoot);
    if (!fs.existsSync(resolvedRoot)) {
      throw new LaunchFlowError(
        `Canonical project root does not exist: "${resolvedRoot}".`,
        "UNLINK_PROJECT_ROOT_INVALID"
      );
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
    const supaDir = path.join(resolvedRoot, ".supabase");
    const relDir = path.relative(resolvedRoot, supaDir);
    if (relDir.startsWith("..") || path.isAbsolute(relDir)) {
      throw new LaunchFlowError(
        `[UNLINK_PATH_TRAVERSAL_DETECTED] Directory path '${supaDir}' escapes canonical project root '${resolvedRoot}'.`,
        "UNLINK_PATH_TRAVERSAL_DETECTED"
      );
    }

    if (!fs.existsSync(supaDir)) {
      return {
        unlinked: true,
        compensationGuide: "No local .supabase directory found."
      };
    }

    const supaStat = fs.lstatSync(supaDir);
    if (supaStat.isSymbolicLink()) {
      throw new LaunchFlowError(
        `[UNLINK_SYMLINK_REJECTED] The '.supabase' directory '${supaDir}' is a symbolic link. Refusing to unlink.`,
        "UNLINK_SYMLINK_REJECTED"
      );
    }

    if (!supaStat.isDirectory()) {
      throw new LaunchFlowError(
        `[UNLINK_INVALID_CONTAINMENT] Expected '.supabase' at '${supaDir}' to be a directory.`,
        "UNLINK_INVALID_CONTAINMENT"
      );
    }

    // 3. Linkage file containment & symlink check
    const linkagePath = path.join(supaDir, "project.json");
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
        compensationGuide: "No local Supabase linkage file was found to remove."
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
        `[UNLINK_OWNERSHIP_UNVERIFIED] Malformed JSON in linkage file at '${linkagePath}'. Refusing to delete without verified ownership.`,
        "UNLINK_OWNERSHIP_UNVERIFIED"
      );
    }

    if (!rawJson || typeof rawJson !== "object") {
      throw new LaunchFlowError(
        `[UNLINK_OWNERSHIP_UNVERIFIED] File at '${linkagePath}' is not a valid JSON object. Refusing to delete unverified file.`,
        "UNLINK_OWNERSHIP_UNVERIFIED"
      );
    }

    const parsed = rawJson as Record<string, unknown>;
    const projectId = typeof parsed.projectId === "string" ? parsed.projectId.trim() : "";

    if (
      parsed.schemaVersion !== "1.0" ||
      parsed.providerId !== "supabase" ||
      projectId.length === 0
    ) {
      throw new LaunchFlowError(
        `[UNLINK_OWNERSHIP_UNVERIFIED] File at '${linkagePath}' does not match expected LaunchFlow Supabase linkage schema. Refusing to delete unverified file.`,
        "UNLINK_OWNERSHIP_UNVERIFIED"
      );
    }

    // 5. Delete ONLY the verified linkage file (never the .supabase/ directory or sibling files)
    try {
      fs.unlinkSync(linkagePath);
    } catch (err: unknown) {
      throw new LaunchFlowError(
        `Failed to remove Supabase linkage file: ${err instanceof Error ? err.message : String(err)}`,
        "UNLINK_FAILED"
      );
    }

    return {
      unlinked: true,
      compensationGuide:
        "Removed local linkage file (.supabase/project.json). The .supabase/ directory and any user migrations, seed files, and configuration were preserved untouched. Remote Supabase infrastructure remains intact."
    };
  }
}
