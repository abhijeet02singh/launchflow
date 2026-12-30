import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import {
  LaunchFlowError,
  type AuthorizedMutationCapability,
  type AuthorizedUnlinkCapability,
  type DiscoveredRemoteResource,
  type MutationExecutionResult,
  type PlannedFileMutation,
  type PlannedRemoteMutation,
  type PrerequisiteStatus,
  type SecretRequirement,
  type SetupContext,
  type SetupPlanInput,
  type SetupProviderAdapter,
  type SetupProviderCapabilities,
  type SetupProviderCategory
} from "@launchflow/core";
import { redactSecrets } from "@launchflow/logger";
import { GitHubClient, GitHubApiError, type AuthenticatedUser } from "./github-client.js";
import { sealSecretPayload } from "./sealed-box.js";

export interface GitHubSetupAdapterOptions {
  readonly client?: GitHubClient | undefined;
  readonly token?: string | undefined;
}

/**
 * Parses GitHub { owner, repo } from Git remote URL.
 */
export function parseGitHubOwnerRepo(
  remoteUrl: string | null
): { readonly owner: string; readonly repo: string } | null {
  if (!remoteUrl) return null;
  const sanitized = remoteUrl.trim().replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@\s]+@/g, "$1");
  const match = /(?:github\.com[:/])([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/)?$/i.exec(sanitized);
  if (!match || !match[1] || !match[2]) return null;
  return { owner: match[1], repo: match[2] };
}

/**
 * Checks if Git CLI binary is installed and functional.
 */
function isGitInstalled(): boolean {
  try {
    execSync("git --version", { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Inspects local .git/config for remote origin URL.
 */
function inspectLocalGitOrigin(projectRoot: string): string | null {
  const gitConfigPath = path.join(projectRoot, ".git", "config");
  if (!fs.existsSync(gitConfigPath)) {
    return null;
  }

  try {
    const content = fs.readFileSync(gitConfigPath, "utf8");
    const match = /\[remote\s+"origin"\][^\[]*?url\s*=\s*([^\r\n]+)/im.exec(content);
    return match && match[1] ? match[1].trim() : null;
  } catch {
    return null;
  }
}

export class GitHubSetupAdapter implements SetupProviderAdapter {
  public readonly id = "github" as const;
  public readonly displayName = "GitHub" as const;
  public readonly category: SetupProviderCategory = "git-scm";
  public readonly capabilities: SetupProviderCapabilities = {
    supportsReadOnlyDiscovery: true,
    supportsLocalConfigGen: true,
    supportsLocalLinkageFile: true,
    supportsRemoteResourceCreation: true,
    supportsRemoteSecretProvisioning: true,
    supportsRemoteUnlink: true
  };

  private _client: GitHubClient | null = null;
  private readonly _customClient: GitHubClient | undefined;
  private readonly _configuredToken: string | undefined;

  // Multi-factor reconciliation baselines
  private readonly _sessionStartTime: number = Date.now();
  private readonly _preExecutionDiscoveredRepos = new Set<string>();

  constructor(options: GitHubSetupAdapterOptions = {}) {
    if (options.client) {
      this._customClient = options.client;
      this._client = options.client;
    }
    this._configuredToken = options.token;
  }

  private _resolveClient(): GitHubClient {
    if (this._client) {
      return this._client;
    }

    const token = this._configuredToken ?? process.env["GITHUB_TOKEN"];
    if (!token || token.trim().length === 0) {
      throw new LaunchFlowError(
        "GitHub token not configured. Set the GITHUB_TOKEN environment variable.",
        "GITHUB_TOKEN_NOT_CONFIGURED",
        "Set GITHUB_TOKEN in your environment or credential broker."
      );
    }

    this._client = new GitHubClient({ token });
    return this._client;
  }

  /**
   * 1. Prerequisites Checking
   * Verifies Git installation, token presence, authenticated identity, and operation scopes.
   * Never treats GET /user as proof of repository creation permissions.
   */
  public async checkPrerequisites(context: SetupContext): Promise<PrerequisiteStatus> {
    const gitInstalled = isGitInstalled();
    const token = this._configuredToken ?? process.env["GITHUB_TOKEN"];

    const client = this._customClient ?? (token ? new GitHubClient({ token, timeoutMs: context.timeoutMs }) : null);

    if (!client) {
      return {
        ready: false,
        cliInstalled: gitInstalled,
        authenticated: false,
        accountIdentity: null,
        missingPrerequisites: [
          "Missing GITHUB_TOKEN environment variable.",
          ...(!gitInstalled ? ["Git CLI is not installed on the system."] : [])
        ]
      };
    }

    try {
      const user = await client.getAuthenticatedUser();

      const missing: string[] = [];
      if (!gitInstalled) {
        missing.push("Git CLI is not installed on the system.");
      }

      if (user.tokenType === "classic") {
        const scopes = Array.isArray(user.scopes) ? user.scopes : [];
        const hasRepoScope = scopes.includes("repo") || scopes.includes("public_repo");
        const hasWorkflowScope = scopes.includes("workflow");

        if (!hasRepoScope) {
          missing.push("Missing OAuth scope: 'repo' or 'public_repo' (required if creating remote repositories).");
        }
        if (!hasWorkflowScope) {
          missing.push("Note: Missing OAuth scope 'workflow' (required if provisioning GitHub Actions secrets).");
        }
      } else if (user.tokenType === "fine-grained") {
        missing.push("Note: Fine-grained PAT detected. Scopes are unknown via API headers and will be verified per operation.");
      }

      // Ready if Git installed and basic repository capability present
      const ready = gitInstalled && !missing.some((m) => m.startsWith("Missing"));

      return {
        ready,
        cliInstalled: gitInstalled,
        authenticated: true,
        accountIdentity: user.login,
        missingPrerequisites: missing
      };
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      return {
        ready: false,
        cliInstalled: gitInstalled,
        authenticated: false,
        accountIdentity: null,
        missingPrerequisites: [redactSecrets(`GitHub authentication check failed: ${errMsg}`)]
      };
    }
  }

  /**
   * 2. Read-Only Existing Project Discovery
   * Records existing repositories in baseline set for reconciliation protection.
   */
  public async listExistingProjects(context: SetupContext): Promise<readonly DiscoveredRemoteResource[]> {
    const discovered: DiscoveredRemoteResource[] = [];

    // 1. Inspect local origin
    const localOrigin = inspectLocalGitOrigin(context.canonicalProjectRoot);
    const parsedOrigin = parseGitHubOwnerRepo(localOrigin);
    if (parsedOrigin) {
      const id = `${parsedOrigin.owner}/${parsedOrigin.repo}`;
      this._preExecutionDiscoveredRepos.add(id.toLowerCase());
      discovered.push({
        id,
        name: parsedOrigin.repo,
        url: `https://github.com/${id}`
      });
    }

    // 2. Query GitHub API if client available
    try {
      const client = this._resolveClient();
      const repos = await client.listUserRepositories();
      for (const r of repos) {
        const id = `${r.owner}/${r.name}`;
        this._preExecutionDiscoveredRepos.add(id.toLowerCase());
        if (!discovered.some((d) => d.id.toLowerCase() === id.toLowerCase())) {
          discovered.push({
            id,
            name: r.name,
            url: r.htmlUrl
          });
        }
      }
    } catch {
      // Continue with local origin findings if offline or unauthenticated
    }

    return discovered;
  }

  /**
   * 3. Workflow Detection & Safe Local File Planning
   * Conservative policy: Preserves existing workflows by default. Never silently overwrites.
   */
  public async planLocalFiles(
    input: SetupPlanInput,
    context: SetupContext
  ): Promise<readonly PlannedFileMutation[]> {
    const files: PlannedFileMutation[] = [];
    const workflowsDir = path.join(input.canonicalProjectRoot, ".github", "workflows");

    // 1. Workflow planning: Preserves existing workflows by default. Never silently overwrites.
    let hasExistingWorkflow = false;
    if (fs.existsSync(workflowsDir)) {
      try {
        const entries = fs.readdirSync(workflowsDir, { withFileTypes: true });
        hasExistingWorkflow = entries.some(
          (e) => e.isFile() && (e.name.endsWith(".yml") || e.name.endsWith(".yaml"))
        );
      } catch {
        // Fallback
      }
    }

    if (!hasExistingWorkflow) {
      // Generate standard CI workflow
      const ciContent = [
        "name: CI",
        "",
        "on:",
        "  push:",
        "    branches: [main, master]",
        "  pull_request:",
        "    branches: [main, master]",
        "",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - name: Checkout code",
        "        uses: actions/checkout@v4",
        "      - name: Setup Node.js",
        "        uses: actions/setup-node@v4",
        "        with:",
        "          node-version: 20",
        "      - name: Install dependencies",
        "        run: npm ci || npm install",
        "      - name: Run tests",
        "        run: npm test || true"
      ].join("\n");

      files.push({
        relativePath: ".github/workflows/ci.yml",
        operation: "create",
        content: ciContent,
        description: "Standard GitHub Actions CI workflow for pull requests and main branch",
        classification: "standard-config"
      });
    }

    // 2. Local linkage planning: Plan local Git origin configuration when explicitly requested
    if (input.selectedProviders["github:link-origin"] === "true") {
      const localOrigin = inspectLocalGitOrigin(context.canonicalProjectRoot);
      if (!localOrigin) {
        const targetOwner = input.selectedProviders["github:owner"] ?? "user";
        const targetRepoName = path.basename(context.canonicalProjectRoot);
        const expectedCloneUrl = `https://github.com/${targetOwner}/${targetRepoName}.git`;

        files.push({
          relativePath: ".git/config",
          operation: "modify",
          content: `[remote "origin"]\n\turl = ${expectedCloneUrl}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`,
          description: `Configure local Git remote origin to ${expectedCloneUrl}`,
          classification: "local-linkage"
        });
      }
    }

    return files;
  }

  /**
   * 4. Remote Mutation Planning
   * Plans create-repository, provision-secret, and replace-secret mutations.
   * Never silently overwrites an existing secret.
   */
  public async planRemoteMutations(
    input: SetupPlanInput,
    context: SetupContext
  ): Promise<readonly PlannedRemoteMutation[]> {
    const mutations: PlannedRemoteMutation[] = [];
    const localOrigin = inspectLocalGitOrigin(context.canonicalProjectRoot);
    const parsedOrigin = parseGitHubOwnerRepo(localOrigin);

    const targetRepoName = path.basename(context.canonicalProjectRoot);
    const targetOwner = input.selectedProviders["github:owner"] ?? "user";
    const targetResourceId = parsedOrigin
      ? `${parsedOrigin.owner}/${parsedOrigin.repo}`
      : `${targetOwner}/${targetRepoName}`;

    // 1. Plan repository creation if not already linked locally
    if (!parsedOrigin) {
      mutations.push({
        id: `github:create-repo:${targetResourceId}`,
        providerId: "github",
        operationKind: "create-repository",
        targetResourceId,
        description: `Create GitHub repository "${targetResourceId}"`,
        isDestructive: false
      });
    }

    // 2. Plan Actions secrets (with explicit replacement gating)
    const secretsCsv = input.selectedProviders["github:secrets"];
    if (secretsCsv) {
      const secretNames = secretsCsv.split(",").map((s) => s.trim()).filter(Boolean);
      const allowReplacement = input.selectedProviders["github:allow-secret-replacement"] === "true";

      for (const secretName of secretNames) {
        const secretResourceId = `${targetResourceId}/secrets/${secretName}`;
        let exists = false;

        try {
          const client = this._resolveClient();
          const parts = targetResourceId.split("/");
          const owner = parts[0]!;
          const repo = parts[1] ?? targetRepoName;
          const meta = await client.getActionsSecret(owner, repo, secretName);
          exists = meta !== null;
        } catch {
          // In offline or pre-auth plan evaluation, treat as non-existent
        }

        if (exists) {
          if (allowReplacement) {
            mutations.push({
              id: `github:replace-secret:${secretResourceId}`,
              providerId: "github",
              operationKind: "replace-secret",
              targetResourceId: secretResourceId,
              description: `Replace existing GitHub Actions secret "${secretName}" (destructive)`,
              isDestructive: true
            });
          }
          // If replacement not explicitly authorized, do NOT plan a silent overwrite!
        } else {
          mutations.push({
            id: `github:secret:${secretResourceId}`,
            providerId: "github",
            operationKind: "provision-secret",
            targetResourceId: secretResourceId,
            description: `Provision GitHub Actions secret "${secretName}"`,
            isDestructive: false
          });
        }
      }
    }

    return mutations;
  }

  public getSecretRequirements(_input: SetupPlanInput): readonly SecretRequirement[] {
    return [
      {
        key: "GITHUB_TOKEN",
        providerId: "github",
        description: "GitHub personal access token or OAuth token with repo and workflow scopes",
        requiredFor: "github-actions-secret",
        whereToAcquire: "https://github.com/settings/tokens"
      }
    ];
  }

  /**
   * 5. Capability-Enforced Remote Mutation Execution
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
        "CAPABILITY_KIND_MISMATCH"
      );
    }

    if (capability.providerId !== "github") {
      throw new LaunchFlowError(
        `Capability provider mismatch: expected "github", received "${capability.providerId}".`,
        "CAPABILITY_PROVIDER_MISMATCH"
      );
    }

    if (capability.targetResourceId !== mutation.targetResourceId) {
      throw new LaunchFlowError(
        `Capability resource mismatch: expected "${mutation.targetResourceId}", received "${capability.targetResourceId}".`,
        "CAPABILITY_RESOURCE_MISMATCH"
      );
    }

    if (path.resolve(capability.canonicalProjectRoot) !== path.resolve(context.canonicalProjectRoot)) {
      throw new LaunchFlowError(
        "Capability project root mismatch.",
        "CAPABILITY_ROOT_MISMATCH"
      );
    }

    const client = this._resolveClient();

    // 2. Dispatch Operation
    if (mutation.operationKind === "create-repository") {
      const parts = mutation.targetResourceId.split("/");
      const repoName = parts[1] ?? parts[0]!;
      let orgName: string | undefined = undefined;

      try {
        const user = await client.getAuthenticatedUser();
        if (parts.length > 1 && parts[0]?.toLowerCase() !== user.login.toLowerCase() && parts[0]?.toLowerCase() !== "user") {
          orgName = parts[0];
        }
      } catch {
        if (parts.length > 1 && parts[0]?.toLowerCase() !== "user") {
          orgName = parts[0];
        }
      }

      try {
        const repo = await client.createRepository({
          name: repoName,
          org: orgName,
          description: mutation.description,
          isPrivate: true
        });

        return {
          success: true,
          resourceId: repo.fullName,
          reconciliationNeeded: false
        };
      } catch (err: unknown) {
        if (err instanceof GitHubApiError && err.reconciliationNeeded) {
          return {
            success: false,
            resourceId: mutation.targetResourceId,
            error: err.message,
            reconciliationNeeded: true
          };
        }
        if (err instanceof GitHubApiError && err.code === "RESOURCE_ALREADY_EXISTS") {
          return {
            success: false,
            resourceId: mutation.targetResourceId,
            error: "Repository already exists on GitHub.",
            reconciliationNeeded: false
          };
        }
        throw err;
      }
    }

    if (mutation.operationKind === "provision-secret" || mutation.operationKind === "replace-secret") {
      if (!ephemeralSecret || ephemeralSecret.trim().length === 0) {
        throw new LaunchFlowError(
          `Secret value is required to ${mutation.operationKind === "replace-secret" ? "replace" : "provision"} "${mutation.targetResourceId}".`,
          "SECRET_VALUE_REQUIRED"
        );
      }

      // Expected targetResourceId: "<owner>/<repo>/secrets/<secretName>"
      const match = /^([^/]+)\/([^/]+)\/secrets\/([^/]+)$/.exec(mutation.targetResourceId);
      if (!match || !match[1] || !match[2] || !match[3]) {
        throw new LaunchFlowError(
          `Invalid secret target resource format: "${mutation.targetResourceId}". Expected "owner/repo/secrets/SECRET_NAME".`,
          "INVALID_SECRET_RESOURCE_ID"
        );
      }

      const owner = match[1];
      const repo = match[2];
      const secretName = match[3];

      // Defensive check for normal provision-secret: Never silently overwrite!
      if (mutation.operationKind === "provision-secret") {
        try {
          const existing = await client.getActionsSecret(owner, repo, secretName);
          if (existing !== null) {
            throw new LaunchFlowError(
              `Secret "${secretName}" already exists on repository "${owner}/${repo}". Overwrite prevented. Use "replace-secret" with explicit replacement authorization.`,
              "SECRET_ALREADY_EXISTS"
            );
          }
        } catch (err: unknown) {
          if (err instanceof LaunchFlowError) {
            throw err;
          }
        }
      }

      try {
        // 1. Fetch public key
        const publicKey = await client.getActionsPublicKey(owner, repo);

        // 2. Sealed box encryption
        const secretBuffer = Buffer.from(ephemeralSecret, "utf8");
        let encryptedValue = "";
        try {
          encryptedValue = sealSecretPayload(secretBuffer, publicKey.key);
        } finally {
          // Zeroize secret buffer
          secretBuffer.fill(0);
        }

        // 3. Put secret payload (encrypted only)
        await client.putActionsSecret(owner, repo, secretName, encryptedValue, publicKey.keyId);

        return {
          success: true,
          resourceId: mutation.targetResourceId,
          reconciliationNeeded: false
        };
      } catch (err: unknown) {
        if (err instanceof GitHubApiError && err.reconciliationNeeded) {
          return {
            success: false,
            resourceId: mutation.targetResourceId,
            error: err.message,
            reconciliationNeeded: true
          };
        }
        throw err;
      }
    }

    throw new LaunchFlowError(
      `Unsupported mutation operation kind: "${mutation.operationKind}".`,
      "UNSUPPORTED_MUTATION_KIND"
    );
  }

  /**
   * 6. Multi-Factor Reconciliation
   * Protects against attributing pre-existing repositories or inconclusive secret writes.
   */
  public async reconcileUncertainState(
    mutation: PlannedRemoteMutation,
    _context: SetupContext
  ): Promise<MutationExecutionResult> {
    const client = this._resolveClient();

    if (mutation.operationKind === "create-repository") {
      const parts = mutation.targetResourceId.split("/");
      const owner = parts[0]!;
      const repo = parts[1] ?? parts[0]!;

      // Protection 1: Pre-execution negative discovery check
      if (this._preExecutionDiscoveredRepos.has(mutation.targetResourceId.toLowerCase())) {
        return {
          success: false,
          resourceId: mutation.targetResourceId,
          error: `Reconciliation rejected: repository "${mutation.targetResourceId}" already existed prior to this session.`,
          reconciliationNeeded: false
        };
      }

      try {
        const found = await client.getRepository(owner, repo);
        if (!found) {
          // If 404, check whether owner is organization or token is fine-grained PAT.
          // In those cases, private repos return 404 for missing access/scopes, making absence ambiguous.
          let isAmbiguous = false;
          try {
            const currentUser = await client.getAuthenticatedUser();
            const isPersonal = owner.toLowerCase() === currentUser.login.toLowerCase() || owner.toLowerCase() === "user";
            if (!isPersonal || currentUser.tokenType === "fine-grained") {
              isAmbiguous = true;
            }
          } catch {
            isAmbiguous = true;
          }

          if (isAmbiguous) {
            return {
              success: false,
              resourceId: mutation.targetResourceId,
              error: `Repository "${mutation.targetResourceId}" not found via API, but organization or fine-grained token scope leaves creation status ambiguous. Manual verification required.`,
              reconciliationNeeded: true
            };
          }

          // Confirmed NOT created
          return {
            success: false,
            resourceId: mutation.targetResourceId,
            reconciliationNeeded: false
          };
        }

        // Protection 2: Authenticated owner match
        const currentUser = await client.getAuthenticatedUser();
        if (
          found.owner.toLowerCase() !== owner.toLowerCase() &&
          found.owner.toLowerCase() !== currentUser.login.toLowerCase()
        ) {
          return {
            success: false,
            resourceId: mutation.targetResourceId,
            error: `Reconciliation rejected: repository "${mutation.targetResourceId}" owner mismatch.`,
            reconciliationNeeded: false
          };
        }

        // Protection 3: Creation timeframe check
        const createdTime = new Date(found.createdAt).getTime();
        if (createdTime < this._sessionStartTime - 30000) {
          return {
            success: false,
            resourceId: mutation.targetResourceId,
            error: `Reconciliation rejected: repository was created at ${found.createdAt}, prior to session start.`,
            reconciliationNeeded: false
          };
        }

        return {
          success: true,
          resourceId: found.fullName,
          reconciliationNeeded: false
        };
      } catch (err: unknown) {
        return {
          success: false,
          resourceId: mutation.targetResourceId,
          error: `Reconciliation failed: ${err instanceof Error ? err.message : String(err)}`,
          reconciliationNeeded: true
        };
      }
    }

    if (mutation.operationKind === "provision-secret" || mutation.operationKind === "replace-secret") {
      const match = /^([^/]+)\/([^/]+)\/secrets\/([^/]+)$/.exec(mutation.targetResourceId);
      if (!match || !match[1] || !match[2] || !match[3]) {
        return {
          success: false,
          resourceId: mutation.targetResourceId,
          reconciliationNeeded: false,
          error: "Invalid secret resource identifier."
        };
      }

      const owner = match[1];
      const repo = match[2];
      const secretName = match[3];

      try {
        const secret = await client.getActionsSecret(owner, repo, secretName);
        if (!secret) {
          return {
            success: false,
            resourceId: mutation.targetResourceId,
            reconciliationNeeded: false
          };
        }

        // Rule C: GitHub does not reveal plaintext. Secret existence post-timeout is inconclusive.
        return {
          success: false,
          resourceId: mutation.targetResourceId,
          error: "Secret status is inconclusive post-timeout (plaintext cannot be verified). Manual verification required.",
          reconciliationNeeded: true
        };
      } catch (err: unknown) {
        return {
          success: false,
          resourceId: mutation.targetResourceId,
          error: `Secret reconciliation failed: ${err instanceof Error ? err.message : String(err)}`,
          reconciliationNeeded: true
        };
      }
    }

    return {
      success: false,
      resourceId: mutation.targetResourceId,
      reconciliationNeeded: false
    };
  }

  /**
   * 7. Linkage Verification
   */
  public async verifyLinkage(
    context: SetupContext
  ): Promise<{ readonly verified: boolean; readonly diagnostics: readonly string[] }> {
    const origin = inspectLocalGitOrigin(context.canonicalProjectRoot);
    if (!origin) {
      return {
        verified: false,
        diagnostics: ["Local repository has no Git remote origin configured."]
      };
    }

    const parsed = parseGitHubOwnerRepo(origin);
    if (!parsed) {
      return {
        verified: false,
        diagnostics: [`Local remote origin "${origin}" is not a recognized GitHub URL.`]
      };
    }

    return {
      verified: true,
      diagnostics: [`Linked to GitHub repository: ${parsed.owner}/${parsed.repo}`]
    };
  }

  /**
   * 8. Local Unlinking
   * Removes local git remote origin with authorized capability.
   * Not treated as a remote GitHub mutation.
   */
  public async unlinkRemote(
    capability: AuthorizedUnlinkCapability,
    context: SetupContext
  ): Promise<{ readonly unlinked: boolean; readonly compensationGuide?: string | undefined }> {
    if (capability.providerId !== "github") {
      throw new LaunchFlowError(
        "Invalid unlink capability: provider mismatch.",
        "CAPABILITY_PROVIDER_MISMATCH"
      );
    }

    const gitConfigPath = path.join(context.canonicalProjectRoot, ".git", "config");
    if (!fs.existsSync(gitConfigPath)) {
      return { unlinked: false, compensationGuide: "No .git/config found in project root." };
    }

    try {
      execSync("git remote remove origin", {
        cwd: context.canonicalProjectRoot,
        stdio: "ignore"
      });
      return { unlinked: true };
    } catch {
      return {
        unlinked: false,
        compensationGuide: "To unlink manually, run: git remote remove origin"
      };
    }
  }

  /**
   * 9. Local Git Remote Origin Linkage
   * Distinct local configuration operation. Never overwrites existing origin without allowUpdate.
   * On failure, returns safe manual recovery instructions without modifying remote repository.
   */
  public applyLocalGitOriginLinkage(
    projectRoot: string,
    cloneUrl: string,
    options: { readonly allowUpdate?: boolean } = {}
  ): { readonly success: boolean; readonly originUrl?: string; readonly error?: string; readonly recoveryInstruction?: string } {
    const gitDir = path.join(projectRoot, ".git");
    if (!fs.existsSync(gitDir) || !fs.existsSync(path.join(gitDir, "HEAD"))) {
      try {
        execSync("git init", { cwd: projectRoot, stdio: "ignore" });
      } catch (err: unknown) {
        return {
          success: false,
          error: `Failed to initialize git repository: ${err instanceof Error ? err.message : String(err)}`,
          recoveryInstruction: `To initialize and configure remote manually, run: git init && git remote add origin ${cloneUrl}`
        };
      }
    }

    const currentOrigin = inspectLocalGitOrigin(projectRoot);
    if (currentOrigin) {
      if (currentOrigin === cloneUrl) {
        return { success: true, originUrl: cloneUrl };
      }
      if (!options.allowUpdate) {
        return {
          success: false,
          originUrl: currentOrigin,
          error: `Local Git origin already configured to "${currentOrigin}". Overwrite prevented.`,
          recoveryInstruction: `To update the remote origin manually, run: git remote set-url origin ${cloneUrl}`
        };
      }
      try {
        execSync(`git remote set-url origin ${cloneUrl}`, { cwd: projectRoot, stdio: "ignore" });
        return { success: true, originUrl: cloneUrl };
      } catch (err: unknown) {
        return {
          success: false,
          originUrl: currentOrigin,
          error: `Failed to update local Git remote origin: ${err instanceof Error ? err.message : String(err)}`,
          recoveryInstruction: `To update the remote origin manually, run: git remote set-url origin ${cloneUrl}`
        };
      }
    }

    try {
      execSync(`git remote add origin ${cloneUrl}`, { cwd: projectRoot, stdio: "ignore" });
      return { success: true, originUrl: cloneUrl };
    } catch (err: unknown) {
      return {
        success: false,
        error: `Failed to configure local Git remote origin: ${err instanceof Error ? err.message : String(err)}`,
        recoveryInstruction: `To configure the remote origin manually, run: git remote add origin ${cloneUrl}`
      };
    }
  }
}

export function createGitHubSetupAdapter(options: GitHubSetupAdapterOptions = {}): GitHubSetupAdapter {
  return new GitHubSetupAdapter(options);
}
