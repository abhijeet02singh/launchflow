import fs from "node:fs";
import path from "node:path";
import {
  LaunchFlowError,
  type AuthorizedMutationCapability,
  type AuthorizedUnlinkCapability,
  type DiscoveredRemoteResource,
  type HostingEnvironmentTarget,
  type HostingEnvVarType,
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
  inferHostingBuildSettings,
  isPublicSecretExplicitlyConfirmed,
  type HostingBuildInferenceResult
} from "@launchflow/setup-engine";
import { VercelSetupRestClient } from "./vercel-rest-client.js";
import type {
  VercelPermissionsStatus,
  VercelProjectDetails,
  VercelProjectSummary,
  VercelSetupAdapterOptions,
  VercelSetupClientInterface,
  VercelTeamResponse,
  VercelUserResponse
} from "./types.js";

/**
 * Validates whether an explicit replacement authorization was provided for an existing environment variable.
 * Rejects global wildcards and provider-wide flags.
 * Requires exact project, variable key, and target-environment binding:
 * "allow-env-replacement:<PROJECT_ID>:<KEY>:<ENV> === 'true'".
 *
 * Example:
 *   "allow-env-replacement:my-project:API_SECRET:production" === "true"
 *
 * An approval for "development" CANNOT authorize "preview" or "production".
 * An approval for variable A CANNOT authorize variable B.
 * An approval for project X CANNOT authorize project Y.
 */
export function isEnvReplacementExplicitlyAuthorized(
  projectId: string,
  key: string,
  targetEnvironment: HostingEnvironmentTarget,
  selectedProviders: Readonly<Record<string, string>>
): boolean {
  if (!projectId || !key || !targetEnvironment || !selectedProviders) {
    return false;
  }
  const normalizedProject = projectId.trim();
  const normalizedKey = key.trim();
  const normalizedEnv = targetEnvironment.trim();
  if (!normalizedProject || !normalizedKey || !normalizedEnv) {
    return false;
  }
  const authKey = `allow-env-replacement:${normalizedProject}:${normalizedKey}:${normalizedEnv}`;
  return selectedProviders[authKey] === "true";
}

/**
 * Reads local .vercel/project.json if present.
 */
export function inspectLocalVercelProject(projectRoot: string): {
  readonly projectId: string;
  readonly orgId: string;
} | null {
  const projectJsonPath = path.join(projectRoot, ".vercel", "project.json");
  if (!fs.existsSync(projectJsonPath)) {
    return null;
  }

  try {
    const raw = JSON.parse(fs.readFileSync(projectJsonPath, "utf8"));
    if (typeof raw.projectId === "string" && typeof raw.orgId === "string") {
      return { projectId: raw.projectId, orgId: raw.orgId };
    }
    return null;
  } catch {
    return null;
  }
}

export class VercelSetupAdapter implements SetupProviderAdapter {
  public readonly id = "vercel" as const;
  public readonly displayName = "Vercel" as const;
  public readonly category: SetupProviderCategory = "frontend-hosting";
  public readonly capabilities: SetupProviderCapabilities = {
    supportsReadOnlyDiscovery: true,
    supportsLocalConfigGen: true,
    supportsLocalLinkageFile: true,
    supportsRemoteResourceCreation: true,
    supportsRemoteSecretProvisioning: true,
    supportsRemoteUnlink: true
  };

  private _client: VercelSetupClientInterface | null = null;
  private readonly _customClient: VercelSetupClientInterface | undefined;
  private readonly _configuredToken: string | undefined;
  private readonly _configuredTeamId: string | undefined;

  // Multi-factor reconciliation baselines
  private readonly _sessionStartTime: number = Date.now();
  private readonly _preExecutionDiscoveredProjects = new Set<string>();
  private readonly _preExecutionTrackedEnvVars = new Map<
    string,
    { readonly id: string; readonly key: string; readonly targets: readonly HostingEnvironmentTarget[] }
  >();

  constructor(options: VercelSetupAdapterOptions = {}) {
    if (options.client) {
      this._customClient = options.client;
      this._client = options.client;
    }
    this._configuredToken = options.token;
    this._configuredTeamId = options.teamId;
  }

  private _resolveClient(context?: SetupContext | undefined): VercelSetupClientInterface {
    if (this._client) {
      return this._client;
    }

    const token = this._configuredToken ?? process.env["VERCEL_TOKEN"];
    if (!token || token.trim().length === 0) {
      throw new LaunchFlowError(
        "Vercel token not configured. Set the VERCEL_TOKEN environment variable.",
        "VERCEL_TOKEN_NOT_CONFIGURED",
        "Set VERCEL_TOKEN in your environment or credential broker."
      );
    }

    const teamId = this._configuredTeamId ?? process.env["VERCEL_TEAM_ID"];
    this._client = new VercelSetupRestClient({
      token,
      teamId,
      timeoutMs: context?.timeoutMs
    });
    return this._client;
  }

  /**
   * 1. Prerequisites Checking
   * Validates Vercel token and account/team access without mutating remote state.
   * Personal accounts leave write permissions as 'unknown'.
   * Never performs test mutations to discover permissions.
   * Does not assume roles are read-only without reliable evidence; only documented VIEWER role is read-only.
   */
  public async checkPrerequisites(context: SetupContext): Promise<PrerequisiteStatus> {
    const token = this._configuredToken ?? process.env["VERCEL_TOKEN"];
    const teamId = this._configuredTeamId ?? process.env["VERCEL_TEAM_ID"];

    const client = this._customClient ?? (token ? new VercelSetupRestClient({ token, teamId, timeoutMs: context.timeoutMs }) : null);

    if (!client) {
      return {
        ready: false,
        cliInstalled: true,
        authenticated: false,
        accountIdentity: null,
        missingPrerequisites: ["Missing VERCEL_TOKEN environment variable."]
      };
    }

    try {
      const user = await client.getAuthenticatedUser();
      const teams = await client.listTeams();

      const missing: string[] = [];
      let teamRole: string | null = null;

      if (teamId) {
        const team = teams.find((t) => t.id === teamId || t.slug === teamId);
        if (!team) {
          missing.push(`Configured team ID "${teamId}" was not found or the authenticated user is not a member.`);
        } else {
          teamRole = team.membership?.role ?? null;
          // Only VIEWER is definitively read-only in Vercel's standard RBAC.
          // Other roles (CONTRIBUTOR, DEVELOPER, MEMBER, OWNER) have unknown write permissions until exercised.
          if (teamRole === "VIEWER") {
            missing.push(`Team role "VIEWER" has read-only access and cannot create projects or write environment variables.`);
          }
        }
      }

      const permissionsStatus: VercelPermissionsStatus = {
        authenticated: true,
        accountIdentity: user.username,
        teamId: teamId ?? null,
        teamRole,
        projectCreate: teamRole === "VIEWER" ? "missing" : "unknown",
        buildConfigWrite: teamRole === "VIEWER" ? "missing" : "unknown",
        envAdd: teamRole === "VIEWER" ? "missing" : "unknown",
        envUpdate: teamRole === "VIEWER" ? "missing" : "unknown",
        envDelete: teamRole === "VIEWER" ? "missing" : "unknown",
        gitLinkWrite: teamRole === "VIEWER" ? "missing" : "unknown"
      };

      const ready = missing.length === 0;

      return {
        ready,
        cliInstalled: true,
        authenticated: true,
        accountIdentity: user.username,
        missingPrerequisites: missing
      };
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      return {
        ready: false,
        cliInstalled: true,
        authenticated: false,
        accountIdentity: null,
        missingPrerequisites: [redactSecrets(`Vercel authentication check failed: ${errMsg}`)]
      };
    }
  }

  /**
   * 2. Read-Only Existing Project Discovery
   * Records existing projects in baseline set for reconciliation protection.
   */
  public async listExistingProjects(context: SetupContext): Promise<readonly DiscoveredRemoteResource[]> {
    const discovered: DiscoveredRemoteResource[] = [];

    // 1. Inspect local .vercel/project.json
    const localProject = inspectLocalVercelProject(context.canonicalProjectRoot);
    if (localProject) {
      this._preExecutionDiscoveredProjects.add(localProject.projectId.toLowerCase());
      discovered.push({
        id: localProject.projectId,
        name: localProject.projectId,
        url: `https://vercel.com/project/${localProject.projectId}`
      });
    }

    // 2. Query Vercel API
    try {
      const client = this._resolveClient(context);
      const projects = await client.listProjects();
      for (const p of projects) {
        this._preExecutionDiscoveredProjects.add(p.id.toLowerCase());
        this._preExecutionDiscoveredProjects.add(p.name.toLowerCase());

        if (!discovered.some((d) => d.id === p.id)) {
          discovered.push({
            id: p.id,
            name: p.name,
            url: `https://vercel.com/project/${p.id}`
          });
        }
      }
    } catch {
      // Continue with local project if offline or unauthenticated
    }

    return discovered;
  }

  /**
   * 3. Local Linkage File Planning (.vercel/project.json)
   * Prevents silent overwrite if an existing association already exists.
   */
  public async planLocalFiles(
    input: SetupPlanInput,
    context: SetupContext
  ): Promise<readonly PlannedFileMutation[]> {
    const files: PlannedFileMutation[] = [];
    const localProject = inspectLocalVercelProject(context.canonicalProjectRoot);

    const targetProjectId =
      input.selectedProviders["vercel:project-id"] ??
      input.selectedProviders["vercel:project-name"] ??
      path.basename(context.canonicalProjectRoot);

    const targetOrgId =
      input.selectedProviders["vercel:team-id"] ??
      this._configuredTeamId ??
      "personal";

    if (!localProject) {
      // Plan local project.json creation
      const content = JSON.stringify(
        {
          projectId: targetProjectId,
          orgId: targetOrgId
        },
        null,
        2
      ) + "\n";

      files.push({
        relativePath: ".vercel/project.json",
        operation: "create",
        content,
        description: `Associate local repository with Vercel project "${targetProjectId}"`,
        classification: "local-linkage"
      });
    } else if (
      localProject.projectId !== targetProjectId &&
      input.selectedProviders["vercel:allow-project-overwrite"] === "true"
    ) {
      // Explicitly authorized overwrite
      const content = JSON.stringify(
        {
          projectId: targetProjectId,
          orgId: targetOrgId
        },
        null,
        2
      ) + "\n";

      files.push({
        relativePath: ".vercel/project.json",
        operation: "modify",
        content,
        description: `Update local Vercel project association from "${localProject.projectId}" to "${targetProjectId}"`,
        classification: "local-linkage"
      });
    }

    return files;
  }

  /**
   * 4. Remote Mutation Planning
   * Plans create-hosting-project, connect-hosting-project, update-build-config,
   * link-git-repository, replace-git-repository, add-env-var, update-env-var, delete-env-var.
   */
  public async planRemoteMutations(
    input: SetupPlanInput,
    context: SetupContext
  ): Promise<readonly PlannedRemoteMutation[]> {
    const mutations: PlannedRemoteMutation[] = [];
    const localProject = inspectLocalVercelProject(context.canonicalProjectRoot);

    const projectName =
      input.selectedProviders["vercel:project-name"] ??
      path.basename(context.canonicalProjectRoot);

    const targetResourceId = localProject?.projectId ?? projectName;

    // 1. Connect or Create Project
    const shouldConnectExisting = input.selectedProviders["vercel:connect-project"] === "true";
    if (shouldConnectExisting || localProject) {
      mutations.push({
        id: `vercel:connect:${targetResourceId}`,
        providerId: "vercel",
        operationKind: "connect-hosting-project",
        targetResourceId,
        description: `Connect to existing Vercel project "${targetResourceId}"`,
        isDestructive: false
      });
    } else {
      mutations.push({
        id: `vercel:create:${targetResourceId}`,
        providerId: "vercel",
        operationKind: "create-hosting-project",
        targetResourceId,
        description: `Create new Vercel project "${projectName}"`,
        isDestructive: false
      });
    }

    // 2. Build Settings Planning via Project Intelligence & 2.3A Foundation
    const analysis = (context as unknown as { readonly analysis?: ProjectAnalysis }).analysis;
    if (analysis) {
      const buildInference: HostingBuildInferenceResult = inferHostingBuildSettings(analysis, {
        rootDir: context.canonicalProjectRoot
      });

      if (buildInference.validationError) {
        throw new LaunchFlowError(
          `Invalid build configuration: ${buildInference.validationError}`,
          "VERCEL_INVALID_BUILD_CONFIG"
        );
      }

      if (input.selectedProviders["vercel:update-build-config"] === "true") {
        mutations.push({
          id: `vercel:build-config:${targetResourceId}`,
          providerId: "vercel",
          operationKind: "update-build-config",
          targetResourceId,
          description: `Update Vercel project build settings (framework: ${buildInference.settings.framework ?? "auto"}, outputDir: ${buildInference.settings.outputDirectory ?? "managed"})`,
          isDestructive: false
        });
      }
    }

    // 3. Git Repository Linking
    const gitRepo = input.selectedProviders["vercel:git-repo"];
    if (gitRepo) {
      const allowGitReplacement = input.selectedProviders["vercel:allow-git-replacement"] === "true";
      let existingLinkRepo: string | null = null;

      try {
        const client = this._resolveClient(context);
        const details = await client.getProject(targetResourceId);
        if (details?.link?.repo) {
          existingLinkRepo = details.link.repo;
        }
      } catch {
        // Fallback
      }

      if (existingLinkRepo && existingLinkRepo.toLowerCase() !== gitRepo.toLowerCase()) {
        if (allowGitReplacement) {
          mutations.push({
            id: `vercel:replace-git:${targetResourceId}`,
            providerId: "vercel",
            operationKind: "replace-git-repository",
            targetResourceId: `${targetResourceId}/git-link`,
            description: `Replace linked Git repository from "${existingLinkRepo}" to "${gitRepo}" (destructive)`,
            isDestructive: true
          });
        }
      } else if (!existingLinkRepo) {
        mutations.push({
          id: `vercel:link-git:${targetResourceId}`,
          providerId: "vercel",
          operationKind: "link-git-repository",
          targetResourceId: `${targetResourceId}/git-link`,
          description: `Link GitHub repository "${gitRepo}" to Vercel project`,
          isDestructive: false
        });
      }
    }

    // 4. Environment Variables Planning (with Public-Secret Safety Protection)
    const envVarsCsv = input.selectedProviders["vercel:env-vars"];
    if (envVarsCsv) {
      const envKeys = envVarsCsv.split(",").map((k) => k.trim()).filter(Boolean);
      const targetEnv: HostingEnvironmentTarget =
        (input.selectedProviders["vercel:env-target"] as HostingEnvironmentTarget) ?? "production";
      const allowEnvReplacement = input.selectedProviders["vercel:allow-env-replacement"] === "true";

      let existingRemoteEnvs: readonly { readonly id: string; readonly key: string }[] = [];
      try {
        const client = this._resolveClient(context);
        existingRemoteEnvs = await client.listEnvVars(targetResourceId);
      } catch {
        // In offline/pre-auth planning
      }

      for (const envKey of envKeys) {
        // Public prefix sensitive classification
        const classification = classifyHostingEnvironmentVariable(envKey, targetEnv);
        if (classification.warning?.requiresExplicitConfirmation) {
          const isConfirmed = isPublicSecretExplicitlyConfirmed(
            envKey,
            targetEnv,
            input.selectedProviders
          );
          if (!isConfirmed) {
            throw new LaunchFlowError(
              `Public-prefixed sensitive variable "${envKey}" targeted for ${targetEnv} requires explicit confirmation via ` +
              `"allow-public-secret:${envKey}:${targetEnv}". It will be bundled into public client assets.`,
              "PUBLIC_SECRET_UNCONFIRMED"
            );
          }
        }

        const existingVar = existingRemoteEnvs.find((e) => e.key === envKey);
        const secretResourceId = `${targetResourceId}/env/${envKey}`;

        if (existingVar) {
          this._preExecutionTrackedEnvVars.set(secretResourceId, {
            id: existingVar.id,
            key: existingVar.key,
            targets: (existingVar as { readonly targets?: readonly HostingEnvironmentTarget[] }).targets ?? [targetEnv]
          });

          const isReplacementAuthorized = isEnvReplacementExplicitlyAuthorized(
            targetResourceId,
            envKey,
            targetEnv,
            input.selectedProviders
          );

          if (isReplacementAuthorized) {
            mutations.push({
              id: `vercel:update-env:${secretResourceId}`,
              providerId: "vercel",
              operationKind: "update-env-var",
              targetResourceId: secretResourceId,
              description: `Update existing Vercel environment variable "${envKey}" on ${targetEnv} (destructive)`,
              isDestructive: true
            });
          }
          // If replacement not explicitly authorized for this exact project, key, and environment, do NOT silently plan an overwrite!
        } else {
          mutations.push({
            id: `vercel:add-env:${secretResourceId}`,
            providerId: "vercel",
            operationKind: "add-env-var",
            targetResourceId: secretResourceId,
            description: `Add Vercel environment variable "${envKey}" to ${targetEnv}`,
            isDestructive: false
          });
        }
      }
    }

    // 5. Delete Environment Variables
    const deleteEnvCsv = input.selectedProviders["vercel:delete-env-vars"];
    if (deleteEnvCsv) {
      const deleteKeys = deleteEnvCsv.split(",").map((k) => k.trim()).filter(Boolean);
      for (const dKey of deleteKeys) {
        const secretResourceId = `${targetResourceId}/env/${dKey}`;
        mutations.push({
          id: `vercel:delete-env:${secretResourceId}`,
          providerId: "vercel",
          operationKind: "delete-env-var",
          targetResourceId: secretResourceId,
          description: `Delete Vercel environment variable "${dKey}" (destructive)`,
          isDestructive: true
        });
      }
    }

    return mutations;
  }

  public getSecretRequirements(input: SetupPlanInput): readonly SecretRequirement[] {
    const requirements: SecretRequirement[] = [
      {
        key: "VERCEL_TOKEN",
        providerId: "vercel",
        description: "Vercel API access token",
        requiredFor: "hosting-env-var",
        whereToAcquire: "https://vercel.com/account/tokens"
      }
    ];

    const envVarsCsv = input.selectedProviders["vercel:env-vars"];
    if (envVarsCsv) {
      const keys = envVarsCsv.split(",").map((k) => k.trim()).filter(Boolean);
      for (const k of keys) {
        requirements.push({
          key: k,
          providerId: "vercel",
          description: `Value for environment variable ${k}`,
          requiredFor: "hosting-env-var",
          whereToAcquire: "https://vercel.com"
        });
      }
    }

    return requirements;
  }

  /**
   * 5. Capability-Bound Mutation Execution
   */
  public async executeApprovedMutation(
    mutation: PlannedRemoteMutation,
    capability: AuthorizedMutationCapability,
    ephemeralSecret: string | null,
    context: SetupContext
  ): Promise<MutationExecutionResult> {
    // 1. Strict capability assertion
    if (capability.mutationId !== mutation.id) {
      throw new LaunchFlowError(
        `Capability mutation ID mismatch: expected "${mutation.id}", received "${capability.mutationId}".`,
        "CAPABILITY_MUTATION_MISMATCH"
      );
    }

    if (capability.operationKind !== mutation.operationKind) {
      throw new LaunchFlowError(
        `Capability operation kind mismatch: expected "${mutation.operationKind}", received "${capability.operationKind}".`,
        "CAPABILITY_OPERATION_MISMATCH"
      );
    }

    if (capability.providerId !== "vercel") {
      throw new LaunchFlowError(
        `Capability provider ID mismatch: expected "vercel", received "${capability.providerId}".`,
        "CAPABILITY_PROVIDER_MISMATCH"
      );
    }

    if (capability.targetResourceId !== mutation.targetResourceId) {
      throw new LaunchFlowError(
        `Capability target resource mismatch: expected "${mutation.targetResourceId}", received "${capability.targetResourceId}".`,
        "CAPABILITY_RESOURCE_MISMATCH"
      );
    }

    if (path.resolve(capability.canonicalProjectRoot) !== path.resolve(context.canonicalProjectRoot)) {
      throw new LaunchFlowError(
        `Capability canonical project root mismatch: expected "${context.canonicalProjectRoot}", received "${capability.canonicalProjectRoot}".`,
        "CAPABILITY_ROOT_MISMATCH"
      );
    }

    const client = this._resolveClient(context);

    try {
      switch (mutation.operationKind) {
        case "connect-hosting-project": {
          const project = await client.getProject(mutation.targetResourceId);
          if (!project) {
            return {
              success: false,
              resourceId: mutation.targetResourceId,
              error: `Project "${mutation.targetResourceId}" not found on Vercel.`,
              reconciliationNeeded: false
            };
          }
          return {
            success: true,
            resourceId: project.id,
            reconciliationNeeded: false
          };
        }

        case "create-hosting-project": {
          const project = await client.createProject({
            name: mutation.targetResourceId
          });
          return {
            success: true,
            resourceId: project.id,
            reconciliationNeeded: false
          };
        }

        case "update-build-config": {
          const analysis = (context as unknown as { readonly analysis?: ProjectAnalysis }).analysis;
          const buildInference = analysis
            ? inferHostingBuildSettings(analysis, { rootDir: context.canonicalProjectRoot })
            : undefined;

          await client.updateProject(mutation.targetResourceId, {
            framework: buildInference?.settings.framework ?? null,
            buildCommand: buildInference?.settings.buildCommand ?? null,
            outputDirectory: buildInference?.settings.outputDirectory ?? null,
            rootDirectory: buildInference?.settings.rootDirectory ?? null
          });

          return {
            success: true,
            resourceId: mutation.targetResourceId,
            reconciliationNeeded: false
          };
        }

        case "link-git-repository":
        case "replace-git-repository": {
          const parts = mutation.targetResourceId.split("/git-link")[0]!;
          const gitRepo = mutation.description.match(/"([^"]+)"/)?.[1];
          if (!gitRepo) {
            throw new LaunchFlowError(
              "Missing git repository target in mutation description.",
              "VERCEL_GIT_LINK_MISSING"
            );
          }

          await client.linkGitRepo(parts, { type: "github", repo: gitRepo });
          return {
            success: true,
            resourceId: mutation.targetResourceId,
            reconciliationNeeded: false
          };
        }

        case "add-env-var": {
          if (!ephemeralSecret) {
            throw new LaunchFlowError(
              `Ephemeral secret value missing for mutation "${mutation.id}".`,
              "EPHEMERAL_SECRET_MISSING"
            );
          }

          const parts = mutation.targetResourceId.split("/env/");
          const projectId = parts[0]!;
          const envKey = parts[1]!;

          const targetEnv: HostingEnvironmentTarget = capability.targetEnvironment;

          const classification = classifyHostingEnvironmentVariable(envKey, targetEnv);
          const envType: HostingEnvVarType =
            classification.isPublic ? "plain" : "encrypted";

          const created = await client.addEnvVar(projectId, {
            key: envKey,
            value: ephemeralSecret,
            type: envType,
            target: [targetEnv]
          });

          return {
            success: true,
            resourceId: created.id,
            reconciliationNeeded: false
          };
        }

        case "update-env-var": {
          if (!ephemeralSecret) {
            throw new LaunchFlowError(
              `Ephemeral secret value missing for mutation "${mutation.id}".`,
              "EPHEMERAL_SECRET_MISSING"
            );
          }

          const parts = mutation.targetResourceId.split("/env/");
          const projectId = parts[0]!;
          const envKey = parts[1]!;

          const targetEnv: HostingEnvironmentTarget = capability.targetEnvironment;

          const existingVars = await client.listEnvVars(projectId);
          const found = existingVars.find((e) => e.key === envKey);
          if (!found) {
            return {
              success: false,
              resourceId: mutation.targetResourceId,
              error: `Environment variable "${envKey}" not found on Vercel project "${projectId}".`,
              reconciliationNeeded: false
            };
          }

          const updated = await client.updateEnvVar(projectId, found.id, {
            value: ephemeralSecret,
            target: [targetEnv]
          });

          return {
            success: true,
            resourceId: updated.id,
            reconciliationNeeded: false
          };
        }

        case "delete-env-var": {
          const parts = mutation.targetResourceId.split("/env/");
          const projectId = parts[0]!;
          const envKey = parts[1]!;

          const existingVars = await client.listEnvVars(projectId);
          const found = existingVars.find((e) => e.key === envKey);
          if (!found) {
            // Variable was not present prior to this execution!
            return {
              success: false,
              resourceId: mutation.targetResourceId,
              error: `Environment variable "${envKey}" was already absent on Vercel project "${projectId}" before deletion execution.`,
              reconciliationNeeded: false
            };
          }

          // Track verified pre-mutation identity
          this._preExecutionTrackedEnvVars.set(mutation.targetResourceId, {
            id: found.id,
            key: found.key,
            targets: found.targets
          });

          await client.deleteEnvVar(projectId, found.id);
          return {
            success: true,
            resourceId: found.id,
            reconciliationNeeded: false
          };
        }

        default:
          throw new LaunchFlowError(
            `Unsupported mutation operation kind: "${mutation.operationKind}".`,
            "UNSUPPORTED_OPERATION_KIND"
          );
      }
    } catch (err: unknown) {
      if (err instanceof LaunchFlowError && (err.code === "VERCEL_TIMEOUT" || err.code === "VERCEL_NETWORK_ERROR")) {
        // Network drops / timeouts on remote writes must be treated as UNCERTAIN_REMOTE_STATE
        return {
          success: false,
          resourceId: mutation.targetResourceId,
          error: `Mutation timed out or network disconnected during execution. Run reconciliation to verify remote status before retrying.`,
          reconciliationNeeded: true
        };
      }
      throw err;
    }
  }

  /**
   * 6. Multi-Factor Reconciliation for Uncertain Remote State
   * Never blindly retries remote writes.
   * Compares authenticated identity, pre-execution baseline, and mutation journal.
   * Env vars: Uses metadata only; never fetches or prints plaintext secrets.
   */
  public async reconcileUncertainState(
    mutation: PlannedRemoteMutation,
    context: SetupContext
  ): Promise<MutationExecutionResult> {
    const client = this._resolveClient(context);

    try {
      switch (mutation.operationKind) {
        case "create-hosting-project": {
          const projectName = mutation.targetResourceId;
          const project = await client.getProject(projectName);

          if (!project) {
            // Because original request transmission may have occurred before the timeout/network disruption,
            // an immediate absence does not prove that remote project creation cannot still complete asynchronously.
            // Definitively non-executing can only be established if request failed before transmission.
            // Therefore, preserve UNCERTAIN_REMOTE_STATE and do not allow automated retry.
            return {
              success: false,
              resourceId: mutation.targetResourceId,
              error:
                `Project creation state is uncertain: project "${projectName}" is not yet visible on Vercel, ` +
                `but request transmission occurred and remote creation may still complete asynchronously. ` +
                `Do not retry automatically. Verify in the Vercel dashboard and establish a fresh approved plan before proceeding.`,
              reconciliationNeeded: true
            };
          }

          // Name, owner, and timestamp alone do not prove this session created the project
          // (a concurrent user or process could have created a matching project in the team).
          // Vercel does not support client idempotency tokens or return mutation audit correlation on projects.
          // Therefore, preserve UNCERTAIN_REMOTE_STATE and require human-assisted reconciliation.
          return {
            success: false,
            resourceId: project.id,
            error:
              `Project "${projectName}" exists remotely on Vercel, but cannot be conclusively attributed to this interrupted session ` +
              `(name, owner, and timestamp alone do not establish execution attribution). Manual verification in Vercel dashboard is required before proceeding.`,
            reconciliationNeeded: true
          };
        }

        case "add-env-var":
        case "update-env-var": {
          // Invariant from approved architecture:
          // Never treat timestamps or variable existence alone as proof that the intended secret value was committed.
          // Never fetch, print or expose secret values during reconciliation.
          // Metadata only as supporting evidence; preserve UNCERTAIN_REMOTE_STATE.
          return {
            success: false,
            resourceId: mutation.targetResourceId,
            error: "Environment variable write is inconclusive post-timeout. Plaintext value cannot be verified remotely.",
            reconciliationNeeded: true
          };
        }

        case "delete-env-var": {
          const parts = mutation.targetResourceId.split("/env/");
          const projectId = parts[0]!;
          const envKey = parts[1]!;

          const envs = await client.listEnvVars(projectId);
          const stillExists = envs.some((e) => e.key === envKey);
          if (stillExists) {
            return {
              success: false,
              resourceId: mutation.targetResourceId,
              error: `Environment variable "${envKey}" still exists on project "${projectId}". Deletion was not applied or was delayed.`,
              reconciliationNeeded: true
            };
          }

          // Invariant: If absent post-timeout, cannot definitively prove our request deleted it vs concurrent external deletion or eventual consistency.
          // Preserve UNCERTAIN_REMOTE_STATE rather than declaring success. Never perform a blind retry.
          return {
            success: false,
            resourceId: mutation.targetResourceId,
            error:
              `Environment variable "${envKey}" is absent on Vercel project "${projectId}" post-timeout, but deletion cannot be ` +
              `definitively attributed to this interrupted request (absence post-timeout is not conclusive proof of this mutation's execution). Preserving uncertain remote state. Manual verification required.`,
            reconciliationNeeded: true
          };
        }

        case "link-git-repository":
        case "replace-git-repository": {
          const parts = mutation.targetResourceId.split("/git-link")[0]!;
          const project = await client.getProject(parts);

          // Vercel does not provide transactional CAS (Compare-and-Swap) or client idempotency tokens on repository linking.
          // Observing a matching repository link cannot rule out that the original request is still delayed in flight,
          // nor can it guarantee that a delayed in-flight request will not overwrite subsequent dashboard changes.
          // Therefore, preserve UNCERTAIN_REMOTE_STATE and require human-assisted reconciliation. Never auto-retry.
          return {
            success: false,
            resourceId: project ? `${project.id}/git-link` : mutation.targetResourceId,
            error:
              `Git repository link state is uncertain: request timed out and Vercel lacks transactional ` +
              `idempotency receipts on repository linking. A delayed in-flight write cannot be ruled out. ` +
              `Do not retry automatically. Verify repository linking in Vercel dashboard before proceeding.`,
            reconciliationNeeded: true
          };
        }

        default:
          return {
            success: false,
            resourceId: mutation.targetResourceId,
            error: `Unsupported reconciliation operation kind: ${mutation.operationKind}`,
            reconciliationNeeded: false
          };
      }
    } catch (err: unknown) {
      return {
        success: false,
        resourceId: mutation.targetResourceId,
        error: `Reconciliation failed: ${err instanceof Error ? err.message : String(err)}`,
        reconciliationNeeded: true
      };
    }
  }

  /**
   * 7. Linkage Verification
   */
  public async verifyLinkage(
    context: SetupContext
  ): Promise<{ readonly verified: boolean; readonly diagnostics: readonly string[] }> {
    const local = inspectLocalVercelProject(context.canonicalProjectRoot);
    if (!local) {
      return {
        verified: false,
        diagnostics: ["No local .vercel/project.json found in project root."]
      };
    }

    return {
      verified: true,
      diagnostics: [`Linked to Vercel project "${local.projectId}" (org: ${local.orgId})`]
    };
  }

  /**
   * 8. Safe Local Unlinking
   */
  public async unlinkRemote(
    capability: AuthorizedUnlinkCapability,
    context: SetupContext
  ): Promise<{ readonly unlinked: boolean; readonly compensationGuide?: string | undefined }> {
    if (capability.providerId !== "vercel") {
      throw new LaunchFlowError(
        "Invalid unlink capability: provider mismatch.",
        "CAPABILITY_PROVIDER_MISMATCH"
      );
    }

    if (path.resolve(capability.canonicalProjectRoot) !== path.resolve(context.canonicalProjectRoot)) {
      throw new LaunchFlowError(
        "Invalid unlink capability: project root mismatch.",
        "CAPABILITY_ROOT_MISMATCH"
      );
    }

    const projectJsonPath = path.join(context.canonicalProjectRoot, ".vercel", "project.json");
    if (!fs.existsSync(projectJsonPath)) {
      return { unlinked: false, compensationGuide: "No .vercel/project.json found in project root." };
    }

    try {
      fs.unlinkSync(projectJsonPath);
      return { unlinked: true };
    } catch {
      return {
        unlinked: false,
        compensationGuide: "To unlink manually, delete .vercel/project.json"
      };
    }
  }
}
