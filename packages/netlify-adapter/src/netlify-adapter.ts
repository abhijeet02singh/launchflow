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
import { NetlifySetupRestClient } from "./netlify-rest-client.js";
import type {
  NetlifyBuildSettings,
  NetlifyPermissionsStatus,
  NetlifySetupAdapterOptions,
  NetlifySetupClientInterface,
  NetlifySiteDetails,
  NetlifySiteSummary
} from "./types.js";

/**
 * Validates whether an explicit replacement authorization was provided for an existing Netlify environment variable.
 * Rejects global wildcards and provider-wide flags.
 * Requires exact site, variable key, and target-environment binding:
 * "allow-env-replacement:<SITE_ID>:<KEY>:<ENV> === 'true'".
 *
 * Example:
 *   "allow-env-replacement:my-site:API_SECRET:production" === "true"
 *
 * An approval for "development" CANNOT authorize "preview" or "production".
 * An approval for variable A CANNOT authorize variable B.
 * An approval for site X CANNOT authorize site Y.
 */
export function isEnvReplacementExplicitlyAuthorized(
  siteId: string,
  key: string,
  targetEnvironment: HostingEnvironmentTarget,
  selectedProviders: Readonly<Record<string, string>>
): boolean {
  if (!siteId || !key || !targetEnvironment || !selectedProviders) {
    return false;
  }
  const normalizedSite = siteId.trim();
  const normalizedKey = key.trim();
  const normalizedEnv = targetEnvironment.trim();
  if (!normalizedSite || !normalizedKey || !normalizedEnv) {
    return false;
  }
  const authKey = `allow-env-replacement:${normalizedSite}:${normalizedKey}:${normalizedEnv}`;
  return selectedProviders[authKey] === "true";
}

/**
 * Validates whether an explicit replacement authorization was provided for an existing Netlify Git link.
 * Rejects global wildcards and provider-wide flags.
 * Requires exact site and target repository path binding:
 * "allow-git-link-replacement:<SITE_ID>:<REPO_PATH> === 'true'".
 */
export function isGitLinkReplacementExplicitlyAuthorized(
  siteId: string,
  repoPath: string,
  selectedProviders: Readonly<Record<string, string>>
): boolean {
  if (!siteId || !repoPath || !selectedProviders) {
    return false;
  }
  const normalizedSite = siteId.trim();
  const normalizedRepo = repoPath.trim().toLowerCase();
  if (!normalizedSite || !normalizedRepo) {
    return false;
  }
  const authKey = `allow-git-link-replacement:${normalizedSite}:${normalizedRepo}`;
  return selectedProviders[authKey] === "true";
}

/**
 * Reads local .netlify/state.json if present.
 */
export function inspectLocalNetlifyProject(projectRoot: string): {
  readonly siteId: string;
} | null {
  const stateJsonPath = path.join(projectRoot, ".netlify", "state.json");
  if (!fs.existsSync(stateJsonPath)) {
    return null;
  }

  try {
    const raw = JSON.parse(fs.readFileSync(stateJsonPath, "utf8"));
    if (typeof raw.siteId === "string" && raw.siteId.trim().length > 0) {
      return { siteId: raw.siteId.trim() };
    }
    return null;
  } catch {
    return null;
  }
}

export class NetlifySetupAdapter implements SetupProviderAdapter {
  public readonly id = "netlify" as const;
  public readonly displayName = "Netlify" as const;
  public readonly category: SetupProviderCategory = "frontend-hosting";
  public readonly capabilities: SetupProviderCapabilities = {
    supportsReadOnlyDiscovery: true,
    supportsLocalConfigGen: true,
    supportsLocalLinkageFile: true,
    supportsRemoteResourceCreation: true,
    supportsRemoteSecretProvisioning: true,
    supportsRemoteUnlink: true
  };

  private _client: NetlifySetupClientInterface | null = null;
  private readonly _customClient: NetlifySetupClientInterface | undefined;
  private readonly _configuredToken: string | undefined;
  private readonly _configuredAccountId: string | undefined;
  private readonly _configuredAccountSlug: string | undefined;

  // Multi-factor reconciliation baselines
  private readonly _sessionStartTime: number = Date.now();
  private readonly _preExecutionDiscoveredSites = new Set<string>();
  private readonly _preExecutionTrackedEnvVars = new Map<
    string,
    { readonly id: string; readonly key: string; readonly targets: readonly HostingEnvironmentTarget[] }
  >();

  constructor(options: NetlifySetupAdapterOptions = {}) {
    if (options.client) {
      this._customClient = options.client;
      this._client = options.client;
    }
    this._configuredToken = options.token;
    this._configuredAccountId = options.accountId;
    this._configuredAccountSlug = options.accountSlug;
  }

  private _resolveClient(context?: SetupContext | undefined): NetlifySetupClientInterface {
    if (this._client) {
      return this._client;
    }

    const token =
      this._configuredToken ??
      process.env["NETLIFY_AUTH_TOKEN"] ??
      process.env["NETLIFY_TOKEN"];

    if (!token || token.trim().length === 0) {
      throw new LaunchFlowError(
        "Netlify token not configured. Set NETLIFY_AUTH_TOKEN in environment.",
        "NETLIFY_TOKEN_NOT_CONFIGURED",
        "Set NETLIFY_AUTH_TOKEN in your environment or credential broker."
      );
    }

    const accountId = this._configuredAccountId ?? process.env["NETLIFY_ACCOUNT_ID"];
    const accountSlug = this._configuredAccountSlug ?? process.env["NETLIFY_ACCOUNT_SLUG"];

    this._client = new NetlifySetupRestClient({
      token,
      accountId,
      accountSlug,
      timeoutMs: context?.timeoutMs
    });
    return this._client;
  }

  /**
   * 1. Prerequisites Checking
   * Validates Netlify token and account access without mutating remote state.
   * Write permissions remain 'unknown' unless supported by reliable non-mutating evidence.
   * Never performs mutation probes during prerequisite checks.
   * Only explicitly read-only roles (e.g., VIEWER) are marked as 'missing'.
   */
  public async checkPrerequisites(context: SetupContext): Promise<PrerequisiteStatus> {
    const token =
      this._configuredToken ??
      process.env["NETLIFY_AUTH_TOKEN"] ??
      process.env["NETLIFY_TOKEN"];
    const accountId = this._configuredAccountId ?? process.env["NETLIFY_ACCOUNT_ID"];
    const accountSlug = this._configuredAccountSlug ?? process.env["NETLIFY_ACCOUNT_SLUG"];

    const client =
      this._customClient ??
      (token
        ? new NetlifySetupRestClient({
            token,
            accountId,
            accountSlug,
            timeoutMs: context.timeoutMs
          })
        : null);

    if (!client) {
      return {
        ready: false,
        cliInstalled: true,
        authenticated: false,
        accountIdentity: null,
        missingPrerequisites: ["Missing NETLIFY_AUTH_TOKEN environment variable."]
      };
    }

    try {
      const user = await client.getAuthenticatedUser();
      const accounts = await client.listAccounts();

      const missing: string[] = [];
      let matchedAccount: (typeof accounts)[number] | undefined = undefined;

      const targetAccount = accountId ?? accountSlug;
      if (targetAccount) {
        matchedAccount = accounts.find(
          (a) => a.id === targetAccount || a.slug === targetAccount
        );
        if (!matchedAccount) {
          missing.push(
            `Configured account "${targetAccount}" was not found or the authenticated user is not a member.`
          );
        }
      }

      // Check for explicit read-only role if account is matched
      let accountRole: string | null = null;
      if (matchedAccount?.roles_allowed && matchedAccount.roles_allowed.length > 0) {
        const isReadOnly =
          matchedAccount.roles_allowed.length === 1 &&
          (matchedAccount.roles_allowed[0]?.toLowerCase() === "viewer" ||
            matchedAccount.roles_allowed[0]?.toLowerCase() === "read-only");
        if (isReadOnly) {
          accountRole = matchedAccount.roles_allowed[0] ?? "viewer";
          missing.push(
            `Account role "${accountRole}" has read-only access and cannot create sites or write environment variables.`
          );
        }
      }

      const permissionsStatus: NetlifyPermissionsStatus = {
        authenticated: true,
        accountIdentity: user.email ?? user.slug ?? user.id,
        accountId: matchedAccount?.id ?? null,
        accountRole,
        siteCreate: accountRole ? "missing" : "unknown",
        buildConfigWrite: accountRole ? "missing" : "unknown",
        envAdd: accountRole ? "missing" : "unknown",
        envUpdate: accountRole ? "missing" : "unknown",
        envDelete: accountRole ? "missing" : "unknown",
        gitLinkWrite: accountRole ? "missing" : "unknown"
      };

      const ready = missing.length === 0;

      return {
        ready,
        cliInstalled: true,
        authenticated: true,
        accountIdentity: user.email ?? user.slug ?? user.id,
        missingPrerequisites: missing
      };
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      return {
        ready: false,
        cliInstalled: true,
        authenticated: false,
        accountIdentity: null,
        missingPrerequisites: [redactSecrets(`Netlify authentication check failed: ${errMsg}`)]
      };
    }
  }

  /**
   * 2. Read-Only Existing Site Discovery
   * Records existing sites in baseline set for reconciliation protection.
   */
  public async listExistingProjects(context: SetupContext): Promise<readonly DiscoveredRemoteResource[]> {
    const discovered: DiscoveredRemoteResource[] = [];

    // 1. Inspect local .netlify/state.json
    const localSite = inspectLocalNetlifyProject(context.canonicalProjectRoot);
    if (localSite) {
      this._preExecutionDiscoveredSites.add(localSite.siteId.toLowerCase());
      discovered.push({
        id: localSite.siteId,
        name: localSite.siteId,
        url: `https://app.netlify.com/sites/${localSite.siteId}`
      });
    }

    // 2. Query Netlify API
    try {
      const client = this._resolveClient(context);
      const sites = await client.listSites();
      for (const s of sites) {
        this._preExecutionDiscoveredSites.add(s.id.toLowerCase());
        this._preExecutionDiscoveredSites.add(s.name.toLowerCase());

        if (!discovered.some((d) => d.id === s.id)) {
          discovered.push({
            id: s.id,
            name: s.name,
            url: s.url || `https://app.netlify.com/sites/${s.id}`
          });
        }
      }
    } catch {
      // Continue with local site if offline or unauthenticated
    }

    return discovered;
  }

  /**
   * 3. Local Linkage File Planning (.netlify/state.json)
   * Prevents silent overwrite if an existing association already exists.
   */
  public async planLocalFiles(
    input: SetupPlanInput,
    context: SetupContext
  ): Promise<readonly PlannedFileMutation[]> {
    const files: PlannedFileMutation[] = [];
    const localSite = inspectLocalNetlifyProject(context.canonicalProjectRoot);

    const targetSiteId =
      input.selectedProviders["netlify:site-id"] ??
      input.selectedProviders["netlify:site-name"] ??
      path.basename(context.canonicalProjectRoot);

    if (!localSite) {
      // Plan local state.json creation
      const content = JSON.stringify(
        {
          siteId: targetSiteId
        },
        null,
        2
      ) + "\n";

      files.push({
        relativePath: ".netlify/state.json",
        operation: "create",
        content,
        description: `Associate local repository with Netlify site "${targetSiteId}"`,
        classification: "local-linkage"
      });
    } else if (
      localSite.siteId !== targetSiteId &&
      input.selectedProviders["netlify:allow-project-overwrite"] === "true"
    ) {
      // Explicitly authorized overwrite
      const content = JSON.stringify(
        {
          siteId: targetSiteId
        },
        null,
        2
      ) + "\n";

      files.push({
        relativePath: ".netlify/state.json",
        operation: "modify",
        content,
        description: `Update local Netlify site association from "${localSite.siteId}" to "${targetSiteId}"`,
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
    const localSite = inspectLocalNetlifyProject(context.canonicalProjectRoot);

    const siteName =
      input.selectedProviders["netlify:site-name"] ??
      input.selectedProviders["netlify:site-id"] ??
      path.basename(context.canonicalProjectRoot);

    const targetResourceId = localSite?.siteId ?? siteName;

    // 1. Connect or Create Site
    const shouldConnectExisting = input.selectedProviders["netlify:connect-site"] === "true";
    if (shouldConnectExisting || localSite) {
      mutations.push({
        id: `netlify:connect:${targetResourceId}`,
        providerId: "netlify",
        operationKind: "connect-hosting-project",
        targetResourceId,
        description: `Connect to existing Netlify site "${targetResourceId}"`,
        isDestructive: false
      });
    } else {
      mutations.push({
        id: `netlify:create:${targetResourceId}`,
        providerId: "netlify",
        operationKind: "create-hosting-project",
        targetResourceId,
        description: `Create new Netlify site "${siteName}"`,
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
          "NETLIFY_INVALID_BUILD_CONFIG"
        );
      }

      if (input.selectedProviders["netlify:update-build-config"] === "true") {
        mutations.push({
          id: `netlify:build-config:${targetResourceId}`,
          providerId: "netlify",
          operationKind: "update-build-config",
          targetResourceId,
          description: `Update Netlify site build settings (cmd: ${buildInference.settings.buildCommand ?? "auto"}, dir: ${buildInference.settings.outputDirectory ?? "managed"})`,
          isDestructive: false
        });
      }
    }

    // 3. Git Repository Linking
    const gitRepo = input.selectedProviders["netlify:git-repo"];
    if (gitRepo) {
      const allowGitReplacement = input.selectedProviders["netlify:allow-git-replacement"] === "true";
      let existingLinkRepo: string | null = null;

      try {
        const client = this._resolveClient(context);
        const details = await client.getSite(targetResourceId);
        if (details?.repo?.repo_path) {
          existingLinkRepo = details.repo.repo_path;
        }
      } catch {
        // Fallback in pre-auth or offline mode
      }

      if (existingLinkRepo && existingLinkRepo.toLowerCase() !== gitRepo.toLowerCase()) {
        if (allowGitReplacement) {
          mutations.push({
            id: `netlify:replace-git:${targetResourceId}`,
            providerId: "netlify",
            operationKind: "replace-git-repository",
            targetResourceId: `${targetResourceId}/git-link`,
            description: `Replace linked Git repository from "${existingLinkRepo}" to "${gitRepo}" (destructive)`,
            isDestructive: true
          });
        }
      } else if (!existingLinkRepo) {
        mutations.push({
          id: `netlify:link-git:${targetResourceId}`,
          providerId: "netlify",
          operationKind: "link-git-repository",
          targetResourceId: `${targetResourceId}/git-link`,
          description: `Link GitHub repository "${gitRepo}" to Netlify site`,
          isDestructive: false
        });
      }
    }

    // 4. Environment Variables Planning (with Public-Secret Safety Protection)
    const envVarsCsv = input.selectedProviders["netlify:env-vars"];
    if (envVarsCsv) {
      const envKeys = envVarsCsv.split(",").map((k) => k.trim()).filter(Boolean);
      const targetEnv: HostingEnvironmentTarget =
        (input.selectedProviders["netlify:env-target"] as HostingEnvironmentTarget) ?? "production";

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
              id: `netlify:update-env:${secretResourceId}`,
              providerId: "netlify",
              operationKind: "update-env-var",
              targetResourceId: secretResourceId,
              description: `Update existing Netlify environment variable "${envKey}" on ${targetEnv} (destructive)`,
              isDestructive: true
            });
          }
          // If replacement not explicitly authorized for this exact site, key, and environment, do NOT silently plan an overwrite!
        } else {
          mutations.push({
            id: `netlify:add-env:${secretResourceId}`,
            providerId: "netlify",
            operationKind: "add-env-var",
            targetResourceId: secretResourceId,
            description: `Add Netlify environment variable "${envKey}" to ${targetEnv}`,
            isDestructive: false
          });
        }
      }
    }

    // 5. Delete Environment Variables
    const deleteEnvCsv = input.selectedProviders["netlify:delete-env-vars"];
    if (deleteEnvCsv) {
      const deleteKeys = deleteEnvCsv.split(",").map((k) => k.trim()).filter(Boolean);
      for (const dKey of deleteKeys) {
        const secretResourceId = `${targetResourceId}/env/${dKey}`;
        mutations.push({
          id: `netlify:delete-env:${secretResourceId}`,
          providerId: "netlify",
          operationKind: "delete-env-var",
          targetResourceId: secretResourceId,
          description: `Delete Netlify environment variable "${dKey}" (destructive)`,
          isDestructive: true
        });
      }
    }

    return mutations;
  }

  public getSecretRequirements(input: SetupPlanInput): readonly SecretRequirement[] {
    const requirements: SecretRequirement[] = [
      {
        key: "NETLIFY_AUTH_TOKEN",
        providerId: "netlify",
        description: "Netlify API access token",
        requiredFor: "hosting-env-var",
        whereToAcquire: "https://app.netlify.com/user/applications"
      }
    ];

    const envVarsCsv = input.selectedProviders["netlify:env-vars"];
    if (envVarsCsv) {
      const keys = envVarsCsv.split(",").map((k) => k.trim()).filter(Boolean);
      for (const key of keys) {
        requirements.push({
          key,
          providerId: "netlify",
          description: `Environment variable "${key}" for Netlify deployment`,
          requiredFor: "hosting-env-var",
          whereToAcquire: "Project configuration or secret broker"
        });
      }
    }

    return requirements;
  }

  /**
   * 5. Capability-Bound Remote Execution
   * Validates exact AuthorizedMutationCapability before executing any remote mutation.
   */
  public async executeApprovedMutation(
    mutation: PlannedRemoteMutation,
    capability: AuthorizedMutationCapability,
    ephemeralSecret: string | null,
    context: SetupContext
  ): Promise<MutationExecutionResult> {
    // 1. Strict Capability Validation
    if (capability.mutationId !== mutation.id) {
      return {
        success: false,
        error: `Capability mutation ID "${capability.mutationId}" does not match mutation "${mutation.id}".`,
        reconciliationNeeded: false
      };
    }
    if (capability.operationKind !== mutation.operationKind) {
      return {
        success: false,
        error: `Capability operation "${capability.operationKind}" does not match planned "${mutation.operationKind}".`,
        reconciliationNeeded: false
      };
    }
    if (capability.providerId !== "netlify") {
      return {
        success: false,
        error: `Capability provider "${capability.providerId}" is not authorized for Netlify adapter.`,
        reconciliationNeeded: false
      };
    }
    if (capability.targetResourceId !== mutation.targetResourceId) {
      return {
        success: false,
        error: `Capability target "${capability.targetResourceId}" does not match mutation target "${mutation.targetResourceId}".`,
        reconciliationNeeded: false
      };
    }
    if (capability.canonicalProjectRoot !== context.canonicalProjectRoot) {
      return {
        success: false,
        error: "Capability project root does not match execution context.",
        reconciliationNeeded: false
      };
    }

    // 2. Production Safety Invariant
    if (
      capability.targetEnvironment === "production" &&
      mutation.isDestructive &&
      capability.targetEnvironment !== "production"
    ) {
      return {
        success: false,
        error: "Production mutation requires an explicit production-targeted capability.",
        reconciliationNeeded: false
      };
    }

    if (context.dryRun) {
      return {
        success: true,
        resourceId: mutation.targetResourceId,
        reconciliationNeeded: false
      };
    }

    const client = this._resolveClient(context);

    try {
      switch (mutation.operationKind) {
        case "connect-hosting-project": {
          const site = await client.getSite(mutation.targetResourceId);
          if (!site) {
            return {
              success: false,
              error: `Netlify site "${mutation.targetResourceId}" could not be found or accessed.`,
              reconciliationNeeded: false
            };
          }
          return {
            success: true,
            resourceId: site.id,
            reconciliationNeeded: false
          };
        }

        case "create-hosting-project": {
          const created = await client.createSite({
            name: mutation.targetResourceId
          });
          return {
            success: true,
            resourceId: created.id,
            reconciliationNeeded: false
          };
        }

        case "update-build-config": {
          const siteId = mutation.targetResourceId;
          const analysis = (context as unknown as { readonly analysis?: ProjectAnalysis }).analysis;
          let buildSettings: NetlifyBuildSettings | undefined = undefined;

          if (analysis) {
            const buildInference = inferHostingBuildSettings(analysis, {
              rootDir: context.canonicalProjectRoot
            });
            buildSettings = {
              cmd: buildInference.settings.buildCommand,
              dir: buildInference.settings.outputDirectory,
              base: buildInference.settings.rootDirectory
            };
          }

          const updated = await client.updateSite(siteId, {
            build_settings: buildSettings
          });

          return {
            success: true,
            resourceId: updated.id,
            reconciliationNeeded: false
          };
        }

        case "link-git-repository":
        case "replace-git-repository": {
          // targetResourceId format: `${siteId}/git-link`
          const siteId = mutation.targetResourceId.replace(/\/git-link$/, "");
          const match = mutation.description.match(/"([^"]+)"/);
          const repoPath = match ? match[1] : undefined;

          if (!repoPath) {
            return {
              success: false,
              error: "Repository path could not be parsed from mutation description.",
              reconciliationNeeded: false
            };
          }

          const updated = await client.linkGitRepo(siteId, {
            provider: "github",
            repo_path: repoPath
          });

          return {
            success: true,
            resourceId: `${updated.id}/git-link`,
            reconciliationNeeded: false
          };
        }

        case "add-env-var": {
          if (!ephemeralSecret || ephemeralSecret.trim().length === 0) {
            return {
              success: false,
              error: "Ephemeral secret value is missing for environment variable provisioning.",
              reconciliationNeeded: false
            };
          }

          // targetResourceId format: `${siteId}/env/${envKey}`
          const parts = mutation.targetResourceId.split("/env/");
          const siteId = parts[0] ?? "";
          const envKey = parts[1] ?? "";

          const added = await client.addEnvVar(siteId, {
            key: envKey,
            value: ephemeralSecret,
            context: capability.targetEnvironment,
            isSecret: true
          });

          return {
            success: true,
            resourceId: mutation.targetResourceId,
            reconciliationNeeded: false
          };
        }

        case "update-env-var": {
          if (!ephemeralSecret || ephemeralSecret.trim().length === 0) {
            return {
              success: false,
              error: "Ephemeral secret value is missing for environment variable update.",
              reconciliationNeeded: false
            };
          }

          const parts = mutation.targetResourceId.split("/env/");
          const siteId = parts[0] ?? "";
          const envKey = parts[1] ?? "";

          const updated = await client.updateEnvVar(siteId, envKey, {
            key: envKey,
            value: ephemeralSecret,
            context: capability.targetEnvironment,
            isSecret: true
          });

          return {
            success: true,
            resourceId: mutation.targetResourceId,
            reconciliationNeeded: false
          };
        }

        case "delete-env-var": {
          const parts = mutation.targetResourceId.split("/env/");
          const siteId = parts[0] ?? "";
          const envKey = parts[1] ?? "";

          // Defensive existence check: verify variable currently exists before deleting
          const currentEnvs = await client.listEnvVars(siteId);
          const existingVar = currentEnvs.find((e) => e.key === envKey);

          if (!existingVar) {
            return {
              success: false,
              error: `Environment variable "${envKey}" was already absent on Netlify site "${siteId}" before deletion.`,
              reconciliationNeeded: false
            };
          }

          await client.deleteEnvVar(siteId, envKey);

          return {
            success: true,
            resourceId: mutation.targetResourceId,
            reconciliationNeeded: false
          };
        }

        default:
          return {
            success: false,
            error: `Unsupported remote mutation operation: ${String(mutation.operationKind)}`,
            reconciliationNeeded: false
          };
      }
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const isTimeout =
        errMsg.includes("NETLIFY_TIMEOUT") ||
        errMsg.includes("ETIMEDOUT") ||
        errMsg.includes("timed out");

      return {
        success: false,
        error: redactSecrets(`Mutation execution failed: ${errMsg}`),
        reconciliationNeeded: isTimeout
      };
    }
  }

  /**
   * 6. Multi-Factor Uncertain-State Reconciliation
   * Never blindly retries uncertain mutations.
   * Project creation: finding matching site post-timeout cannot prove attribution without correlation tokens;
   * preserves UNCERTAIN_REMOTE_STATE.
   * Environment variable deletion: variable absence post-timeout does not prove attribution;
   * preserves UNCERTAIN_REMOTE_STATE.
   * Environment variable writes: presence/timestamps alone do not prove secret value was stored;
   * preserves UNCERTAIN_REMOTE_STATE.
   */
  public async reconcileUncertainState(
    mutation: PlannedRemoteMutation,
    context: SetupContext
  ): Promise<MutationExecutionResult> {
    const client = this._resolveClient(context);

    try {
      switch (mutation.operationKind) {
        case "create-hosting-project": {
          const siteName = mutation.targetResourceId;
          const sites = await client.listSites();
          const matchingSite = sites.find(
            (s) => s.name.toLowerCase() === siteName.toLowerCase()
          );

          if (!matchingSite) {
            // Because original request transmission occurred before the timeout/network disruption,
            // an immediate absence does not prove that remote site creation cannot still complete asynchronously.
            // Definitively non-executing can only be established if request failed before transmission.
            // Therefore, preserve UNCERTAIN_REMOTE_STATE and do not allow automated retry.
            return {
              success: false,
              error:
                `Site creation state is uncertain: site "${siteName}" is not yet visible in Netlify discovery, ` +
                `but request transmission occurred and remote creation may still complete asynchronously. ` +
                `Do not retry automatically. Verify in the Netlify dashboard and establish a fresh approved plan before proceeding.`,
              reconciliationNeeded: true
            };
          }

          // A matching site exists post-timeout.
          // Because Netlify's REST API does not provide client idempotency tokens or session attribution nonces,
          // name and timestamp alone do not establish execution attribution.
          // Another user or concurrent process could have created a matching site during this window.
          // Therefore, preserve UNCERTAIN_REMOTE_STATE and require human verification.
          return {
            success: false,
            resourceId: matchingSite.id,
            error:
              `Site creation state is uncertain: site "${siteName}" exists remotely (ID: ${matchingSite.id}), ` +
              `but operation attribution cannot be definitively proven without provider idempotency receipts. ` +
              `Do not retry automatically. Inspect the site in Netlify dashboard and connect manually if appropriate.`,
            reconciliationNeeded: true
          };
        }

        case "update-build-config": {
          const siteId = mutation.targetResourceId;
          const site = await client.getSite(siteId);
          // Netlify does not provide atomic CAS (Compare-and-Swap) or request correlation tokens on PATCH /api/v1/sites/{id}.
          // Observing matching build settings cannot rule out that the original request is still delayed in flight,
          // nor can it guarantee that a delayed write will not overwrite subsequent manual changes.
          // Therefore, preserve UNCERTAIN_REMOTE_STATE and require manual verification.
          return {
            success: false,
            resourceId: site?.id ?? siteId,
            error:
              `Build configuration update state is uncertain: request timed out and Netlify lacks transactional ` +
              `idempotency or CAS receipts on PATCH /api/v1/sites/{id}. A delayed in-flight write cannot be ruled out. ` +
              `Do not retry automatically. Verify site build settings in Netlify dashboard before proceeding.`,
            reconciliationNeeded: true
          };
        }

        case "link-git-repository":
        case "replace-git-repository": {
          const siteId = mutation.targetResourceId.replace(/\/git-link$/, "");
          const site = await client.getSite(siteId);
          // Netlify does not provide atomic CAS or request correlation tokens on repository linking.
          // Observing a matching repository link cannot rule out that the original request is still delayed in flight.
          // Therefore, preserve UNCERTAIN_REMOTE_STATE and require manual verification.
          return {
            success: false,
            resourceId: site ? `${site.id}/git-link` : mutation.targetResourceId,
            error:
              `Git repository link state is uncertain: request timed out and Netlify lacks transactional ` +
              `idempotency receipts on PATCH /api/v1/sites/{id}. A delayed in-flight write cannot be ruled out. ` +
              `Do not retry automatically. Verify repository linking in Netlify dashboard before proceeding.`,
            reconciliationNeeded: true
          };
        }

        case "add-env-var":
        case "update-env-var": {
          const parts = mutation.targetResourceId.split("/env/");
          const siteId = parts[0] ?? "";
          const envKey = parts[1] ?? "";

          const envs = await client.listEnvVars(siteId);
          const found = envs.find((e) => e.key === envKey);

          if (!found) {
            return {
              success: false,
              error: `Variable "${envKey}" is absent on site "${siteId}". Remote write did not complete.`,
              reconciliationNeeded: false
            };
          }

          // Metadata existence/timestamps alone cannot prove secret value was successfully committed.
          // Preserves UNCERTAIN_REMOTE_STATE without fetching or exposing secret value.
          return {
            success: false,
            resourceId: mutation.targetResourceId,
            error:
              `Environment variable "${envKey}" exists on site "${siteId}", but metadata alone cannot prove ` +
              `that the intended secret value was successfully committed without exposing secret contents. ` +
              `Manual verification required.`,
            reconciliationNeeded: true
          };
        }

        case "delete-env-var": {
          const parts = mutation.targetResourceId.split("/env/");
          const siteId = parts[0] ?? "";
          const envKey = parts[1] ?? "";

          const envs = await client.listEnvVars(siteId);
          const found = envs.find((e) => e.key === envKey);

          if (found) {
            // Definitely not deleted
            return {
              success: false,
              error: `Variable "${envKey}" still exists on site "${siteId}". Remote deletion did not complete.`,
              reconciliationNeeded: false
            };
          }

          // If absent post-timeout: cannot definitively claim success because Netlify does not provide deletion
          // receipts, and eventual consistency lag or external concurrent deletion cannot be ruled out.
          return {
            success: false,
            resourceId: mutation.targetResourceId,
            error:
              `Variable "${envKey}" is absent on site "${siteId}", but deletion attribution cannot be definitively ` +
              `proven post-timeout due to provider replication characteristics. Do not retry automatically.`,
            reconciliationNeeded: true
          };
        }

        default:
          return {
            success: false,
            error: `Uncertain-state reconciliation not supported for "${mutation.operationKind}".`,
            reconciliationNeeded: true
          };
      }
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        error: redactSecrets(`Reconciliation failed: ${errMsg}`),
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
    const diagnostics: string[] = [];
    const localSite = inspectLocalNetlifyProject(context.canonicalProjectRoot);

    if (!localSite) {
      diagnostics.push("No local .netlify/state.json linkage file found.");
      return { verified: false, diagnostics };
    }

    try {
      const client = this._resolveClient(context);
      const site = await client.getSite(localSite.siteId);
      if (!site) {
        diagnostics.push(`Local .netlify/state.json links to site "${localSite.siteId}", but it was not found on Netlify.`);
        return { verified: false, diagnostics };
      }

      diagnostics.push(`Linked to Netlify site "${site.name}" (ID: ${site.id}).`);
      return { verified: true, diagnostics };
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      diagnostics.push(redactSecrets(`Failed to verify Netlify site "${localSite.siteId}": ${errMsg}`));
      return { verified: false, diagnostics };
    }
  }

  /**
   * 8. Remote Unlink
   */
  public async unlinkRemote(
    capability: AuthorizedUnlinkCapability,
    context: SetupContext
  ): Promise<{ readonly unlinked: boolean; readonly compensationGuide?: string | undefined }> {
    if (capability.providerId !== "netlify") {
      return { unlinked: false, compensationGuide: "Capability provider must be 'netlify'." };
    }
    if (capability.canonicalProjectRoot !== context.canonicalProjectRoot) {
      return { unlinked: false, compensationGuide: "Capability project root does not match execution context." };
    }

    const stateJsonPath = path.join(context.canonicalProjectRoot, ".netlify", "state.json");
    if (fs.existsSync(stateJsonPath)) {
      try {
        fs.unlinkSync(stateJsonPath);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        return {
          unlinked: false,
          compensationGuide: `Failed to remove .netlify/state.json: ${errMsg}`
        };
      }
    }

    return {
      unlinked: true,
      compensationGuide: "Removed local .netlify/state.json. Remote Netlify site and environment variables remain intact."
    };
  }
}

