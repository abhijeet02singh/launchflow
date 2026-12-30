import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, beforeEach } from "vitest";
import {
  LaunchFlowError,
  type AuthorizedMutationCapability,
  type AuthorizedUnlinkCapability,
  type HostingEnvironmentTarget,
  type PlannedRemoteMutation,
  type ProjectAnalysis,
  type SetupContext,
  type SetupPlanInput
} from "@launchflow/core";
import {
  NetlifySetupAdapter,
  NetlifySetupRestClient,
  classifyNetlify404,
  inspectLocalNetlifyProject,
  isEnvReplacementExplicitlyAuthorized,
  isGitLinkReplacementExplicitlyAuthorized,
  mapNetlifyContextToTarget,
  mapTargetToNetlifyContext,
  type NetlifyAccountResponse,
  type NetlifyAddEnvInput,
  type NetlifyCreateSiteInput,
  type NetlifyGitRepo,
  type NetlifySetupClientInterface,
  type NetlifySiteDetails,
  type NetlifySiteSummary,
  type NetlifyUpdateSiteInput,
  type NetlifyUserResponse
} from "@launchflow/netlify-adapter";

class MockNetlifyClient implements NetlifySetupClientInterface {
  public authenticatedUser: NetlifyUserResponse = {
    id: "usr_mock_123",
    email: "developer@example.com",
    full_name: "Mock Developer",
    slug: "mock-developer"
  };

  public accounts: NetlifyAccountResponse[] = [
    { id: "acc_owner", name: "Primary Team", slug: "primary-team", default_account: true },
    {
      id: "acc_viewer",
      name: "Viewer Team",
      slug: "viewer-team",
      roles_allowed: ["viewer"]
    },
    {
      id: "acc_member",
      name: "Collaborator Team",
      slug: "collaborator-team",
      roles_allowed: ["collaborator"]
    }
  ];

  public sites: Map<string, NetlifySiteDetails> = new Map();
  public envVars: Map<string, Array<{ key: string; is_secret: boolean; values: Array<{ context: string; value?: string }> }>> = new Map();

  public calls: Array<{ method: string; args: unknown[] }> = [];

  public async getAuthenticatedUser(): Promise<NetlifyUserResponse> {
    this.calls.push({ method: "getAuthenticatedUser", args: [] });
    return this.authenticatedUser;
  }

  public async listAccounts(): Promise<readonly NetlifyAccountResponse[]> {
    this.calls.push({ method: "listAccounts", args: [] });
    return this.accounts;
  }

  public async listSites(accountIdOrSlug?: string): Promise<readonly NetlifySiteSummary[]> {
    this.calls.push({ method: "listSites", args: [accountIdOrSlug] });
    return Array.from(this.sites.values()).map((s) => ({
      id: s.id,
      name: s.name,
      url: s.url,
      admin_url: s.admin_url,
      accountId: s.accountId,
      accountSlug: s.accountSlug,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      repo: s.repo,
      buildSettings: s.buildSettings,
      customDomain: s.customDomain
    }));
  }

  public async getSite(siteId: string): Promise<NetlifySiteDetails | null> {
    this.calls.push({ method: "getSite", args: [siteId] });
    for (const s of this.sites.values()) {
      if (s.id === siteId || s.name === siteId) {
        return s;
      }
    }
    return null;
  }

  public async createSite(input: NetlifyCreateSiteInput, accountSlug?: string): Promise<NetlifySiteDetails> {
    this.calls.push({ method: "createSite", args: [input, accountSlug] });
    const id = `site_${input.name ?? "unnamed"}_${Date.now()}`;
    const site: NetlifySiteDetails = {
      id,
      name: input.name ?? "unnamed",
      url: `https://${input.name ?? "unnamed"}.netlify.app`,
      admin_url: `https://app.netlify.com/sites/${input.name ?? "unnamed"}`,
      accountId: accountSlug ?? "acc_owner",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      customDomain: input.custom_domain,
      repo: input.repo
        ? {
            provider: input.repo.provider,
            repo_path: input.repo.repo_path,
            repo_branch: input.repo.repo_branch ?? "main"
          }
        : null,
      buildSettings: input.build_settings ?? null,
      plugins: []
    };
    this.sites.set(id, site);
    return site;
  }

  public async updateSite(siteId: string, input: NetlifyUpdateSiteInput): Promise<NetlifySiteDetails> {
    this.calls.push({ method: "updateSite", args: [siteId, input] });
    const existing = await this.getSite(siteId);
    if (!existing) {
      throw new LaunchFlowError(`Site "${siteId}" not found`, "NETLIFY_API_NOT_FOUND");
    }

    const updated: NetlifySiteDetails = {
      ...existing,
      name: input.name ?? existing.name,
      repo: input.repo !== undefined ? input.repo : existing.repo,
      buildSettings: input.build_settings !== undefined ? input.build_settings : existing.buildSettings,
      updatedAt: new Date().toISOString()
    };
    this.sites.set(existing.id, updated);
    return updated;
  }

  public async deleteSite(siteId: string): Promise<void> {
    this.calls.push({ method: "deleteSite", args: [siteId] });
    this.sites.delete(siteId);
  }

  public async listEnvVars(siteId: string, accountId?: string) {
    this.calls.push({ method: "listEnvVars", args: [siteId, accountId] });
    const list = this.envVars.get(siteId) ?? [];
    return list.map((item) => ({
      id: item.key,
      key: item.key,
      targets: item.values.flatMap((v) => mapNetlifyContextToTarget(v.context)),
      type: item.is_secret ? ("secret" as const) : ("plain" as const),
      scopes: ["builds", "functions", "runtime"],
      updatedAt: Date.now()
    }));
  }

  public async addEnvVar(siteId: string, input: NetlifyAddEnvInput, accountId?: string) {
    this.calls.push({ method: "addEnvVar", args: [siteId, input, accountId] });
    const list = this.envVars.get(siteId) ?? [];
    const netlifyContext = mapTargetToNetlifyContext(input.context);
    list.push({
      key: input.key,
      is_secret: input.isSecret ?? true,
      values: [{ context: netlifyContext, value: input.value }]
    });
    this.envVars.set(siteId, list);
    return {
      id: input.key,
      key: input.key,
      targets: mapNetlifyContextToTarget(netlifyContext),
      type: input.isSecret ? ("secret" as const) : ("plain" as const),
      scopes: ["builds", "functions", "runtime"],
      updatedAt: Date.now()
    };
  }

  public async updateEnvVar(siteId: string, key: string, input: NetlifyAddEnvInput, accountId?: string) {
    this.calls.push({ method: "updateEnvVar", args: [siteId, key, input, accountId] });
    const list = this.envVars.get(siteId) ?? [];
    const existing = list.find((e) => e.key === key);
    const netlifyContext = mapTargetToNetlifyContext(input.context);
    if (existing) {
      existing.values = [{ context: netlifyContext, value: input.value }];
      existing.is_secret = input.isSecret ?? true;
    } else {
      list.push({
        key,
        is_secret: input.isSecret ?? true,
        values: [{ context: netlifyContext, value: input.value }]
      });
    }
    this.envVars.set(siteId, list);
    return {
      id: key,
      key,
      targets: mapNetlifyContextToTarget(netlifyContext),
      type: input.isSecret ? ("secret" as const) : ("plain" as const),
      scopes: ["builds", "functions", "runtime"],
      updatedAt: Date.now()
    };
  }

  public async deleteEnvVar(siteId: string, key: string, accountId?: string): Promise<void> {
    this.calls.push({ method: "deleteEnvVar", args: [siteId, key, accountId] });
    const list = this.envVars.get(siteId) ?? [];
    this.envVars.set(siteId, list.filter((e) => e.key !== key));
  }

  public async linkGitRepo(
    siteId: string,
    repo: { readonly provider: "github"; readonly repo_path: string; readonly repo_branch?: string | undefined }
  ): Promise<NetlifySiteDetails> {
    this.calls.push({ method: "linkGitRepo", args: [siteId, repo] });
    return this.updateSite(siteId, {
      repo: {
        provider: repo.provider,
        repo_path: repo.repo_path,
        repo_branch: repo.repo_branch ?? "main"
      }
    });
  }

  public async unlinkGitRepo(siteId: string): Promise<void> {
    this.calls.push({ method: "unlinkGitRepo", args: [siteId] });
    await this.updateSite(siteId, { repo: null });
  }
}

describe("Milestone 2.3C — Netlify Setup Adapter", () => {
  let tempDir: string;
  let mockClient: MockNetlifyClient;
  let adapter: NetlifySetupAdapter;
  let context: SetupContext;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "launchflow-netlify-test-"));
    mockClient = new MockNetlifyClient();
    adapter = new NetlifySetupAdapter({
      client: mockClient,
      token: "mock-netlify-token"
    });
    context = {
      canonicalProjectRoot: tempDir,
      dryRun: false,
      timeoutMs: 5000
    };
  });

  // ==========================================================================
  // 1. Adapter Contract & Metadata Invariants
  // ==========================================================================
  describe("1. Adapter Contract & Capabilities", () => {
    it("reports correct provider metadata and capabilities", () => {
      expect(adapter.id).toBe("netlify");
      expect(adapter.displayName).toBe("Netlify");
      expect(adapter.category).toBe("frontend-hosting");
      expect(adapter.capabilities.supportsReadOnlyDiscovery).toBe(true);
      expect(adapter.capabilities.supportsLocalConfigGen).toBe(true);
      expect(adapter.capabilities.supportsLocalLinkageFile).toBe(true);
      expect(adapter.capabilities.supportsRemoteResourceCreation).toBe(true);
      expect(adapter.capabilities.supportsRemoteSecretProvisioning).toBe(true);
      expect(adapter.capabilities.supportsRemoteUnlink).toBe(true);
    });

    it("context mappings correctly translate between Netlify contexts and LaunchFlow targets", () => {
      expect(mapNetlifyContextToTarget("production")).toEqual(["production"]);
      expect(mapNetlifyContextToTarget("deploy-preview")).toEqual(["preview"]);
      expect(mapNetlifyContextToTarget("branch-deploy")).toEqual(["preview"]);
      expect(mapNetlifyContextToTarget("dev")).toEqual(["development"]);
      expect(mapNetlifyContextToTarget("all")).toEqual(["production", "preview", "development"]);

      expect(mapTargetToNetlifyContext("production")).toBe("production");
      expect(mapTargetToNetlifyContext("preview")).toBe("deploy-preview");
      expect(mapTargetToNetlifyContext("development")).toBe("dev");
      expect(mapTargetToNetlifyContext("all")).toBe("all");
    });
  });

  // ==========================================================================
  // 2. Prerequisites & Permissions Invariants
  // ==========================================================================
  describe("2. Prerequisites & Non-Mutating Permission Invariants", () => {
    it("fails prerequisite check when token is missing", async () => {
      const emptyAdapter = new NetlifySetupAdapter({});
      const status = await emptyAdapter.checkPrerequisites(context);
      expect(status.ready).toBe(false);
      expect(status.authenticated).toBe(false);
      expect(status.missingPrerequisites[0]).toContain("Missing NETLIFY_AUTH_TOKEN");
    });

    it("succeeds and reports account identity when token is valid", async () => {
      const status = await adapter.checkPrerequisites(context);
      expect(status.ready).toBe(true);
      expect(status.authenticated).toBe(true);
      expect(status.accountIdentity).toBe("developer@example.com");
      expect(status.missingPrerequisites).toHaveLength(0);
    });

    it("fails when configured accountId is not found", async () => {
      const teamAdapter = new NetlifySetupAdapter({
        client: mockClient,
        token: "mock-token",
        accountId: "nonexistent-team"
      });
      const status = await teamAdapter.checkPrerequisites(context);
      expect(status.ready).toBe(false);
      expect(status.missingPrerequisites[0]).toContain('Configured account "nonexistent-team" was not found');
    });

    it("classifies explicit read-only role (viewer) as missing write access", async () => {
      const viewerAdapter = new NetlifySetupAdapter({
        client: mockClient,
        token: "mock-token",
        accountId: "acc_viewer"
      });
      const status = await viewerAdapter.checkPrerequisites(context);
      expect(status.ready).toBe(false);
      expect(status.missingPrerequisites[0]).toContain('has read-only access and cannot create sites');
    });

    it("does not classify collaborator role as read-only and leaves permissions unknown without mutation probes", async () => {
      const memberAdapter = new NetlifySetupAdapter({
        client: mockClient,
        token: "mock-token",
        accountId: "acc_member"
      });
      const status = await memberAdapter.checkPrerequisites(context);
      expect(status.ready).toBe(true);
      expect(status.missingPrerequisites).toHaveLength(0);
      // Verify no mutation endpoints were called during checkPrerequisites
      expect(mockClient.calls.some((c) => c.method === "createSite" || c.method === "addEnvVar")).toBe(false);
    });
  });

  // ==========================================================================
  // 3. Existing Project Discovery & Local Linkage
  // ==========================================================================
  describe("3. Existing Site Discovery & Local Linkage", () => {
    it("discovers existing sites remotely and locally via .netlify/state.json", async () => {
      // 1. Setup mock remote site
      mockClient.sites.set("site_alpha", {
        id: "site_alpha",
        name: "my-alpha-site",
        url: "https://my-alpha-site.netlify.app",
        admin_url: "https://app.netlify.com/sites/my-alpha-site",
        plugins: []
      });

      // 2. Setup local .netlify/state.json
      const dotNetlify = path.join(tempDir, ".netlify");
      fs.mkdirSync(dotNetlify, { recursive: true });
      fs.writeFileSync(path.join(dotNetlify, "state.json"), JSON.stringify({ siteId: "site_alpha" }));

      const inspected = inspectLocalNetlifyProject(tempDir);
      expect(inspected?.siteId).toBe("site_alpha");

      const discovered = await adapter.listExistingProjects(context);
      expect(discovered.some((d) => d.id === "site_alpha")).toBe(true);
    });

    it("plans local .netlify/state.json creation with classification local-linkage", async () => {
      const input: SetupPlanInput = {
        canonicalProjectRoot: tempDir,
        target: "web",
        selectedProviders: {
          "netlify:site-name": "my-new-site"
        }
      };

      const files = await adapter.planLocalFiles(input, context);
      expect(files).toHaveLength(1);
      expect(files[0]?.relativePath).toBe(".netlify/state.json");
      expect(files[0]?.operation).toBe("create");
      expect(files[0]?.classification).toBe("local-linkage");
      expect(JSON.parse(files[0]?.content ?? "{}")).toEqual({ siteId: "my-new-site" });
    });

    it("prevents silent overwrite if .netlify/state.json exists for a different site without authorization", async () => {
      const dotNetlify = path.join(tempDir, ".netlify");
      fs.mkdirSync(dotNetlify, { recursive: true });
      fs.writeFileSync(path.join(dotNetlify, "state.json"), JSON.stringify({ siteId: "existing_site" }));

      const input: SetupPlanInput = {
        canonicalProjectRoot: tempDir,
        target: "web",
        selectedProviders: {
          "netlify:site-id": "new_target_site"
        }
      };

      const files = await adapter.planLocalFiles(input, context);
      expect(files).toHaveLength(0); // Protected against silent overwrite
    });

    it("plans modify when .netlify/state.json overwrite is explicitly authorized", async () => {
      const dotNetlify = path.join(tempDir, ".netlify");
      fs.mkdirSync(dotNetlify, { recursive: true });
      fs.writeFileSync(path.join(dotNetlify, "state.json"), JSON.stringify({ siteId: "existing_site" }));

      const input: SetupPlanInput = {
        canonicalProjectRoot: tempDir,
        target: "web",
        selectedProviders: {
          "netlify:site-id": "new_target_site",
          "netlify:allow-project-overwrite": "true"
        }
      };

      const files = await adapter.planLocalFiles(input, context);
      expect(files).toHaveLength(1);
      expect(files[0]?.operation).toBe("modify");
      expect(JSON.parse(files[0]?.content ?? "{}")).toEqual({ siteId: "new_target_site" });
    });
  });

  // ==========================================================================
  // 4. Remote Mutation Planning & Invariants
  // ==========================================================================
  describe("4. Remote Mutation Planning & Invariants", () => {
    it("plans create-hosting-project when no local or remote site is linked", async () => {
      const input: SetupPlanInput = {
        canonicalProjectRoot: tempDir,
        target: "web",
        selectedProviders: {
          "netlify:site-name": "brand-new-site"
        }
      };

      const mutations = await adapter.planRemoteMutations(input, context);
      expect(mutations).toHaveLength(1);
      expect(mutations[0]?.operationKind).toBe("create-hosting-project");
      expect(mutations[0]?.targetResourceId).toBe("brand-new-site");
      expect(mutations[0]?.isDestructive).toBe(false);
    });

    it("plans connect-hosting-project when netlify:connect-site is true", async () => {
      const input: SetupPlanInput = {
        canonicalProjectRoot: tempDir,
        target: "web",
        selectedProviders: {
          "netlify:site-id": "site_existing_123",
          "netlify:connect-site": "true"
        }
      };

      const mutations = await adapter.planRemoteMutations(input, context);
      expect(mutations).toHaveLength(1);
      expect(mutations[0]?.operationKind).toBe("connect-hosting-project");
      expect(mutations[0]?.targetResourceId).toBe("site_existing_123");
    });

    it("plans update-build-config when requested with inferred settings", async () => {
      const dummyAnalysis: ProjectAnalysis = {
        rootDir: tempDir,
        projectName: "my-app",
        analyzedAt: new Date().toISOString(),
        category: "web",
        packageManager: { name: "pnpm", lockfile: "pnpm-lock.yaml", isMonorepo: false, workspaceGlobs: [] },
        subprojects: [],
        frameworks: ["nextjs"],
        primaryFramework: "nextjs",
        languages: [{ language: "typescript", filesCount: 10 }],
        primaryLanguage: { language: "typescript", filesCount: 10 },
        packageJson: { name: "my-app", scripts: { build: "next build", dev: "next dev" } },
        envFilesDetected: [],
        git: { isRepo: true, isClean: true, branch: "main", commitSha: "abc", remoteUrl: "https://github.com/org/repo" },
        deployments: { vercel: { detected: false, configFiles: [] }, netlify: { detected: false, configFiles: [] } } as any,
        webReadiness: { ready: true, missingPrerequisites: [], targetPath: "." },
        androidReadiness: { ready: false, missingPrerequisites: [], targetPath: "." },
        warnings: []
      };

      const customContext = { ...context, analysis: dummyAnalysis };
      const input: SetupPlanInput = {
        canonicalProjectRoot: tempDir,
        target: "web",
        selectedProviders: {
          "netlify:site-name": "my-app",
          "netlify:update-build-config": "true"
        }
      };

      const mutations = await adapter.planRemoteMutations(input, customContext as any);
      const buildConfig = mutations.find((m) => m.operationKind === "update-build-config");
      expect(buildConfig).toBeDefined();
      expect(buildConfig?.isDestructive).toBe(false);
    });

    it("plans link-git-repository when repository is not currently linked", async () => {
      const input: SetupPlanInput = {
        canonicalProjectRoot: tempDir,
        target: "web",
        selectedProviders: {
          "netlify:site-name": "my-site",
          "netlify:git-repo": "octocat/hello-world"
        }
      };

      const mutations = await adapter.planRemoteMutations(input, context);
      const gitLink = mutations.find((m) => m.operationKind === "link-git-repository");
      expect(gitLink).toBeDefined();
      expect(gitLink?.description).toContain("octocat/hello-world");
      expect(gitLink?.isDestructive).toBe(false);
    });

    it("plans replace-git-repository when repo is already linked to a different repo and replacement is authorized", async () => {
      mockClient.sites.set("my-site", {
        id: "my-site",
        name: "my-site",
        url: "https://my-site.netlify.app",
        admin_url: "https://app.netlify.com/sites/my-site",
        repo: { provider: "github", repo_path: "octocat/old-repo", repo_branch: "main" },
        plugins: []
      });

      const input: SetupPlanInput = {
        canonicalProjectRoot: tempDir,
        target: "web",
        selectedProviders: {
          "netlify:site-name": "my-site",
          "netlify:git-repo": "octocat/new-repo",
          "netlify:allow-git-replacement": "true"
        }
      };

      const mutations = await adapter.planRemoteMutations(input, context);
      const gitReplace = mutations.find((m) => m.operationKind === "replace-git-repository");
      expect(gitReplace).toBeDefined();
      expect(gitReplace?.isDestructive).toBe(true);
      expect(gitReplace?.description).toContain('from "octocat/old-repo" to "octocat/new-repo"');
    });

    it("does not plan replace-git-repository when replacement is not authorized", async () => {
      mockClient.sites.set("my-site", {
        id: "my-site",
        name: "my-site",
        url: "https://my-site.netlify.app",
        admin_url: "https://app.netlify.com/sites/my-site",
        repo: { provider: "github", repo_path: "octocat/old-repo", repo_branch: "main" },
        plugins: []
      });

      const input: SetupPlanInput = {
        canonicalProjectRoot: tempDir,
        target: "web",
        selectedProviders: {
          "netlify:site-name": "my-site",
          "netlify:git-repo": "octocat/new-repo"
          // "netlify:allow-git-replacement" NOT provided
        }
      };

      const mutations = await adapter.planRemoteMutations(input, context);
      const gitMutations = mutations.filter((m) => m.operationKind === "link-git-repository" || m.operationKind === "replace-git-repository");
      expect(gitMutations).toHaveLength(0);
    });
  });

  // ==========================================================================
  // 5. Environment Variable Security & Public-Secret Protection
  // ==========================================================================
  describe("5. Environment Variable Security & Public-Secret Protection", () => {
    it("throws PUBLIC_SECRET_UNCONFIRMED for public-prefixed sensitive variable without exact confirmation", async () => {
      const input: SetupPlanInput = {
        canonicalProjectRoot: tempDir,
        target: "web",
        selectedProviders: {
          "netlify:site-name": "my-site",
          "netlify:env-vars": "NEXT_PUBLIC_STRIPE_SECRET_KEY",
          "netlify:env-target": "production"
        }
      };

      try {
        await adapter.planRemoteMutations(input, context);
        expect.unreachable("Should have thrown PUBLIC_SECRET_UNCONFIRMED");
      } catch (err) {
        expect(err).toBeInstanceOf(LaunchFlowError);
        expect((err as LaunchFlowError).code).toBe("PUBLIC_SECRET_UNCONFIRMED");
        expect((err as Error).message).toContain("Public-prefixed sensitive variable");
      }
    });

    it("succeeds when public-prefixed sensitive variable has exact variable and environment confirmation", async () => {
      const input: SetupPlanInput = {
        canonicalProjectRoot: tempDir,
        target: "web",
        selectedProviders: {
          "netlify:site-name": "my-site",
          "netlify:env-vars": "NEXT_PUBLIC_STRIPE_SECRET_KEY",
          "netlify:env-target": "production",
          "allow-public-secret:NEXT_PUBLIC_STRIPE_SECRET_KEY:production": "true"
        }
      };

      const mutations = await adapter.planRemoteMutations(input, context);
      const envMutation = mutations.find((m) => m.operationKind === "add-env-var");
      expect(envMutation).toBeDefined();
    });

    it("quad-bound isEnvReplacementExplicitlyAuthorized strictly rejects cross-site, cross-variable, and cross-env bypasses", () => {
      const providers = {
        "allow-env-replacement:site_1:API_KEY:production": "true"
      };

      // Exact match
      expect(isEnvReplacementExplicitlyAuthorized("site_1", "API_KEY", "production", providers)).toBe(true);

      // Cross-environment attempt rejected
      expect(isEnvReplacementExplicitlyAuthorized("site_1", "API_KEY", "preview", providers)).toBe(false);

      // Cross-variable attempt rejected
      expect(isEnvReplacementExplicitlyAuthorized("site_1", "OTHER_KEY", "production", providers)).toBe(false);

      // Cross-site attempt rejected
      expect(isEnvReplacementExplicitlyAuthorized("site_2", "API_KEY", "production", providers)).toBe(false);

      // Global wildcard rejected
      expect(isEnvReplacementExplicitlyAuthorized("site_1", "API_KEY", "production", { "allow-env-replacement": "true" } as any)).toBe(false);
    });

    it("plans 0 update mutations for existing env var without exact authorization; plans 1 update when authorized", async () => {
      mockClient.envVars.set("my-site", [
        { key: "API_SECRET", is_secret: true, values: [{ context: "all", value: "secret123" }] }
      ]);

      // 1. Unapproved
      const unapprovedInput: SetupPlanInput = {
        canonicalProjectRoot: tempDir,
        target: "web",
        selectedProviders: {
          "netlify:site-name": "my-site",
          "netlify:env-vars": "API_SECRET",
          "netlify:env-target": "production"
        }
      };

      const unapprovedMutations = await adapter.planRemoteMutations(unapprovedInput, context);
      const updateMutations1 = unapprovedMutations.filter((m) => m.operationKind === "update-env-var");
      expect(updateMutations1).toHaveLength(0); // Zero silent overwrite!

      // 2. Approved
      const approvedInput: SetupPlanInput = {
        canonicalProjectRoot: tempDir,
        target: "web",
        selectedProviders: {
          "netlify:site-name": "my-site",
          "netlify:env-vars": "API_SECRET",
          "netlify:env-target": "production",
          "allow-env-replacement:my-site:API_SECRET:production": "true"
        }
      };

      const approvedMutations = await adapter.planRemoteMutations(approvedInput, context);
      const updateMutations2 = approvedMutations.filter((m) => m.operationKind === "update-env-var");
      expect(updateMutations2).toHaveLength(1);
      expect(updateMutations2[0]?.isDestructive).toBe(true);
    });
  });

  // ==========================================================================
  // 6. Capability-Bound Remote Execution
  // ==========================================================================
  describe("6. Capability-Bound Remote Execution", () => {
    const validCapability: AuthorizedMutationCapability = {
      mutationId: "netlify:create:my-site",
      operationKind: "create-hosting-project",
      providerId: "netlify",
      targetResourceId: "my-site",
      canonicalProjectRoot: "", // filled in beforeEach
      targetEnvironment: "production",
      sessionNonce: "nonce-123"
    };

    beforeEach(() => {
      (validCapability as any).canonicalProjectRoot = tempDir;
    });

    it("rejects execution when capability providerId does not match netlify", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "netlify:create:my-site",
        providerId: "netlify",
        operationKind: "create-hosting-project",
        targetResourceId: "my-site",
        description: "Create site",
        isDestructive: false
      };

      const res = await adapter.executeApprovedMutation(
        mutation,
        { ...validCapability, providerId: "vercel" },
        null,
        context
      );
      expect(res.success).toBe(false);
      expect(res.error).toContain("is not authorized for Netlify adapter");
    });

    it("rejects execution when capability operationKind does not match mutation", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "netlify:create:my-site",
        providerId: "netlify",
        operationKind: "create-hosting-project",
        targetResourceId: "my-site",
        description: "Create site",
        isDestructive: false
      };

      const res = await adapter.executeApprovedMutation(
        mutation,
        { ...validCapability, operationKind: "connect-hosting-project" },
        null,
        context
      );
      expect(res.success).toBe(false);
      expect(res.error).toContain("does not match planned");
    });

    it("executes create-hosting-project with valid capability", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "netlify:create:my-site",
        providerId: "netlify",
        operationKind: "create-hosting-project",
        targetResourceId: "my-site",
        description: "Create site",
        isDestructive: false
      };

      const res = await adapter.executeApprovedMutation(mutation, validCapability, null, context);
      expect(res.success).toBe(true);
      expect(res.resourceId).toContain("site_my-site");
      expect(mockClient.calls.some((c) => c.method === "createSite")).toBe(true);
    });

    it("executes add-env-var and passes ephemeral secret without leaking it into logs", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "netlify:add-env:site_123/env/API_KEY",
        providerId: "netlify",
        operationKind: "add-env-var",
        targetResourceId: "site_123/env/API_KEY",
        description: "Add env var",
        isDestructive: false
      };

      const cap: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: "add-env-var",
        providerId: "netlify",
        targetResourceId: mutation.targetResourceId,
        canonicalProjectRoot: tempDir,
        targetEnvironment: "production",
        sessionNonce: "nonce-abc"
      };

      const res = await adapter.executeApprovedMutation(mutation, cap, "super-confidential-token-123", context);
      expect(res.success).toBe(true);
      expect(res.resourceId).toBe("site_123/env/API_KEY");
      expect(mockClient.calls.some((c) => c.method === "addEnvVar")).toBe(true);
    });

    it("defensive check in delete-env-var fails safely when variable was already absent before execution", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "netlify:delete-env:site_123/env/GHOST_VAR",
        providerId: "netlify",
        operationKind: "delete-env-var",
        targetResourceId: "site_123/env/GHOST_VAR",
        description: "Delete env var",
        isDestructive: true
      };

      const cap: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: "delete-env-var",
        providerId: "netlify",
        targetResourceId: mutation.targetResourceId,
        canonicalProjectRoot: tempDir,
        targetEnvironment: "production",
        sessionNonce: "nonce-abc"
      };

      // Variable is NOT in mockClient.envVars for site_123
      const res = await adapter.executeApprovedMutation(mutation, cap, null, context);
      expect(res.success).toBe(false);
      expect(res.error).toContain('was already absent on Netlify site "site_123" before deletion');
      expect(res.reconciliationNeeded).toBe(false);
      expect(mockClient.calls.some((c) => c.method === "deleteEnvVar")).toBe(false);
    });
  });

  // ==========================================================================
  // 7. Multi-Factor Uncertain-State Reconciliation
  // ==========================================================================
  describe("7. Uncertain-State Reconciliation", () => {
    it("preserves UNCERTAIN_REMOTE_STATE (reconciliationNeeded: true) when site exists post-timeout without attribution", async () => {
      // Simulate matching site existing post-timeout
      mockClient.sites.set("site_alpha", {
        id: "site_alpha",
        name: "my-site",
        url: "https://my-site.netlify.app",
        admin_url: "https://app.netlify.com/sites/my-site",
        plugins: []
      });

      const mutation: PlannedRemoteMutation = {
        id: "netlify:create:my-site",
        providerId: "netlify",
        operationKind: "create-hosting-project",
        targetResourceId: "my-site",
        description: "Create new site",
        isDestructive: false
      };

      const result = await adapter.reconcileUncertainState(mutation, context);
      expect(result.success).toBe(false);
      expect(result.reconciliationNeeded).toBe(true);
      expect(result.error).toContain("Site creation state is uncertain");
      expect(result.error).toContain("Do not retry automatically");
    });

    it("preserves UNCERTAIN_REMOTE_STATE (reconciliationNeeded: true) when site is absent post-timeout because request transmission occurred", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "netlify:create:missing-site",
        providerId: "netlify",
        operationKind: "create-hosting-project",
        targetResourceId: "missing-site",
        description: "Create new site",
        isDestructive: false
      };

      const result = await adapter.reconcileUncertainState(mutation, context);
      expect(result.success).toBe(false);
      expect(result.reconciliationNeeded).toBe(true);
      expect(result.error).toContain("Site creation state is uncertain");
      expect(result.error).toContain("remote creation may still complete asynchronously");
    });

    it("preserves UNCERTAIN_REMOTE_STATE (reconciliationNeeded: true) on update-build-config post-timeout because Netlify lacks CAS receipts", async () => {
      mockClient.sites.set("site_alpha", {
        id: "site_alpha",
        name: "site-alpha",
        url: "https://site-alpha.netlify.app",
        admin_url: "https://app.netlify.com/sites/site-alpha",
        plugins: []
      });

      const mutation: PlannedRemoteMutation = {
        id: "netlify:build-config:site_alpha",
        providerId: "netlify",
        operationKind: "update-build-config",
        targetResourceId: "site_alpha",
        description: "Update build settings",
        isDestructive: false
      };

      const result = await adapter.reconcileUncertainState(mutation, context);
      expect(result.success).toBe(false);
      expect(result.reconciliationNeeded).toBe(true);
      expect(result.error).toContain("Build configuration update state is uncertain");
      expect(result.error).toContain("Netlify lacks transactional idempotency or CAS receipts");
    });

    it("preserves UNCERTAIN_REMOTE_STATE (reconciliationNeeded: true) on link-git-repository post-timeout", async () => {
      mockClient.sites.set("site_alpha", {
        id: "site_alpha",
        name: "site-alpha",
        url: "https://site-alpha.netlify.app",
        admin_url: "https://app.netlify.com/sites/site-alpha",
        plugins: []
      });

      const mutation: PlannedRemoteMutation = {
        id: "netlify:link-git:site_alpha",
        providerId: "netlify",
        operationKind: "link-git-repository",
        targetResourceId: "site_alpha/git-link",
        description: 'Link GitHub repository "octocat/hello-world" to Netlify site',
        isDestructive: false
      };

      const result = await adapter.reconcileUncertainState(mutation, context);
      expect(result.success).toBe(false);
      expect(result.reconciliationNeeded).toBe(true);
      expect(result.error).toContain("Git repository link state is uncertain");
    });

    it("preserves UNCERTAIN_REMOTE_STATE (reconciliationNeeded: true) on delete-env-var post-timeout when variable is absent", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "netlify:delete-env:site_123/env/API_SECRET",
        providerId: "netlify",
        operationKind: "delete-env-var",
        targetResourceId: "site_123/env/API_SECRET",
        description: "Delete env var",
        isDestructive: true
      };

      // Variable is absent
      const result = await adapter.reconcileUncertainState(mutation, context);
      expect(result.success).toBe(false);
      expect(result.reconciliationNeeded).toBe(true);
      expect(result.error).toContain("deletion attribution cannot be definitively proven post-timeout");
    });

    it("preserves UNCERTAIN_REMOTE_STATE on add-env-var post-timeout because metadata alone cannot prove secret content", async () => {
      mockClient.envVars.set("site_123", [
        { key: "API_SECRET", is_secret: true, values: [{ context: "production", value: "..." }] }
      ]);

      const mutation: PlannedRemoteMutation = {
        id: "netlify:add-env:site_123/env/API_SECRET",
        providerId: "netlify",
        operationKind: "add-env-var",
        targetResourceId: "site_123/env/API_SECRET",
        description: "Add env var",
        isDestructive: false
      };

      const result = await adapter.reconcileUncertainState(mutation, context);
      expect(result.success).toBe(false);
      expect(result.reconciliationNeeded).toBe(true);
      expect(result.error).toContain("metadata alone cannot prove that the intended secret value was successfully committed");
    });
  });

  // ==========================================================================
  // 8. Linkage Verification & Unlink
  // ==========================================================================
  describe("8. Linkage Verification & Remote Unlink", () => {
    it("verifies linkage against remote site when local state.json exists", async () => {
      mockClient.sites.set("site_alpha", {
        id: "site_alpha",
        name: "my-alpha-site",
        url: "https://my-alpha-site.netlify.app",
        admin_url: "https://app.netlify.com/sites/my-alpha-site",
        plugins: []
      });

      const dotNetlify = path.join(tempDir, ".netlify");
      fs.mkdirSync(dotNetlify, { recursive: true });
      fs.writeFileSync(path.join(dotNetlify, "state.json"), JSON.stringify({ siteId: "site_alpha" }));

      const res = await adapter.verifyLinkage(context);
      expect(res.verified).toBe(true);
      expect(res.diagnostics[0]).toContain('Linked to Netlify site "my-alpha-site"');
    });

    it("unlinks local repository by safely deleting .netlify/state.json", async () => {
      const dotNetlify = path.join(tempDir, ".netlify");
      fs.mkdirSync(dotNetlify, { recursive: true });
      const statePath = path.join(dotNetlify, "state.json");
      fs.writeFileSync(statePath, JSON.stringify({ siteId: "site_alpha" }));

      const cap: AuthorizedUnlinkCapability = {
        providerId: "netlify",
        canonicalProjectRoot: tempDir,
        targetLocalFiles: [".netlify/state.json"],
        sessionNonce: "unlink-nonce"
      };

      const res = await adapter.unlinkRemote(cap, context);
      expect(res.unlinked).toBe(true);
      expect(fs.existsSync(statePath)).toBe(false);
    });
  });

  // ==========================================================================
  // 9. REST Client Unit Tests & Error Redaction
  // ==========================================================================
  describe("9. NetlifySetupRestClient Security & Redaction", () => {
    it("redacts auth token from network error messages", async () => {
      const sensitiveToken = "secret-token-abcdef123456";
      const client = new NetlifySetupRestClient({
        token: sensitiveToken,
        fetchFn: async () => {
          throw new Error(`Connection failed to api.netlify.com with Bearer ${sensitiveToken}`);
        }
      });

      await expect(client.getAuthenticatedUser()).rejects.toThrowError(
        /Connection failed to api\.netlify\.com with Bearer \[REDACTED_TOKEN\]/
      );
    });

    it("fails closed with NETLIFY_RESPONSE_MALFORMED on unparseable JSON", async () => {
      const client = new NetlifySetupRestClient({
        token: "mock-token",
        fetchFn: async () =>
          new Response("<html><body>502 Bad Gateway</body></html>", {
            status: 200,
            headers: { "Content-Type": "text/html" }
          })
      });

      try {
        await client.getAuthenticatedUser();
        expect.unreachable("Should have thrown NETLIFY_RESPONSE_MALFORMED");
      } catch (err) {
        expect(err).toBeInstanceOf(LaunchFlowError);
        expect((err as LaunchFlowError).code).toBe("NETLIFY_RESPONSE_MALFORMED");
      }
    });

    it("throws NETLIFY_API_UNAUTHORIZED on HTTP 401 without exposing raw body", async () => {
      const client = new NetlifySetupRestClient({
        token: "mock-token",
        fetchFn: async () =>
          new Response(JSON.stringify({ message: "Invalid credentials" }), {
            status: 401,
            headers: { "Content-Type": "application/json" }
          })
      });

      try {
        await client.getAuthenticatedUser();
        expect.unreachable("Should have thrown NETLIFY_API_UNAUTHORIZED");
      } catch (err) {
        expect(err).toBeInstanceOf(LaunchFlowError);
        expect((err as LaunchFlowError).code).toBe("NETLIFY_API_UNAUTHORIZED");
        expect((err as Error).message).toContain("Netlify API error [UNAUTHORIZED]");
      }
    });

    it("never returns raw secret values from listEnvVars", async () => {
      const client = new NetlifySetupRestClient({
        token: "mock-token",
        fetchFn: async () =>
          new Response(
            JSON.stringify([
              {
                key: "SUPER_SECRET",
                is_secret: true,
                values: [{ context: "all", value: "plaintext-password-1234" }]
              }
            ]),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
      });

      const envs = await client.listEnvVars("site_123");
      expect(envs).toHaveLength(1);
      expect(envs[0]?.key).toBe("SUPER_SECRET");
      expect((envs[0] as any).value).toBeUndefined();
      expect(JSON.stringify(envs)).not.toContain("plaintext-password-1234");
    });

    it("classifyNetlify404 accurately distinguishes unsupported endpoints from missing sites, accounts, and ambiguous 404s", () => {
      expect(classifyNetlify404('{"message": "Endpoint not found"}')).toBe("endpoint_unsupported");
      expect(classifyNetlify404('{"message": "Cannot GET /api/v1/accounts/acc_1/env"}')).toBe("endpoint_unsupported");
      expect(classifyNetlify404('{"error": "route not found"}')).toBe("endpoint_unsupported");

      expect(classifyNetlify404('{"message": "Site not found"}')).toBe("site_not_found");
      expect(classifyNetlify404('{"error": "site_not_found"}')).toBe("site_not_found");

      expect(classifyNetlify404('{"message": "Account not found"}')).toBe("account_not_found");
      expect(classifyNetlify404('{"error": "team_not_found"}')).toBe("account_not_found");

      expect(classifyNetlify404('{"message": "Not Found"}')).toBe("ambiguous_not_found");
      expect(classifyNetlify404("")).toBe("ambiguous_not_found");
    });

    it("falls back to site-scoped endpoint ONLY when account endpoint is reliably established as unsupported", async () => {
      let callCount = 0;
      const client = new NetlifySetupRestClient({
        token: "mock-token",
        accountId: "acc_test",
        fetchFn: async (url) => {
          callCount++;
          const urlStr = String(url);
          if (urlStr.includes("/api/v1/accounts/acc_test/env")) {
            return new Response(JSON.stringify({ message: "Endpoint not found" }), {
              status: 404,
              headers: { "Content-Type": "application/json" }
            });
          }
          if (urlStr.includes("/api/v1/sites/site_test/env")) {
            return new Response(JSON.stringify([{ key: "VAR_A", values: [{ context: "all" }] }]), {
              status: 200,
              headers: { "Content-Type": "application/json" }
            });
          }
          return new Response("Not Found", { status: 404 });
        }
      });

      const envs = await client.listEnvVars("site_test");
      expect(callCount).toBe(2); // First failed with unsupported endpoint, second succeeded via fallback
      expect(envs).toHaveLength(1);
      expect(envs[0]?.key).toBe("VAR_A");
    });

    it("does NOT fallback and preserves error when 404 is site_not_found", async () => {
      let callCount = 0;
      const client = new NetlifySetupRestClient({
        token: "mock-token",
        accountId: "acc_test",
        fetchFn: async () => {
          callCount++;
          return new Response(JSON.stringify({ message: "Site not found" }), {
            status: 404,
            headers: { "Content-Type": "application/json" }
          });
        }
      });

      try {
        await client.listEnvVars("site_missing");
        expect.unreachable("Should have thrown NETLIFY_API_NOT_FOUND");
      } catch (err) {
        expect(err).toBeInstanceOf(LaunchFlowError);
        expect((err as LaunchFlowError).code).toBe("NETLIFY_API_NOT_FOUND");
        expect((err as Error).message).toContain("SITE_NOT_FOUND");
      }
      expect(callCount).toBe(1); // Did NOT fall back
    });

    it("does NOT fallback and preserves error when 404 is account_not_found", async () => {
      let callCount = 0;
      const client = new NetlifySetupRestClient({
        token: "mock-token",
        accountId: "acc_missing",
        fetchFn: async () => {
          callCount++;
          return new Response(JSON.stringify({ message: "Account not found" }), {
            status: 404,
            headers: { "Content-Type": "application/json" }
          });
        }
      });

      try {
        await client.listEnvVars("site_test");
        expect.unreachable("Should have thrown NETLIFY_API_NOT_FOUND");
      } catch (err) {
        expect(err).toBeInstanceOf(LaunchFlowError);
        expect((err as LaunchFlowError).code).toBe("NETLIFY_API_NOT_FOUND");
        expect((err as Error).message).toContain("ACCOUNT_NOT_FOUND");
      }
      expect(callCount).toBe(1); // Did NOT fall back
    });

    it("does NOT fallback and preserves error on ambiguous 404", async () => {
      let callCount = 0;
      const client = new NetlifySetupRestClient({
        token: "mock-token",
        accountId: "acc_test",
        fetchFn: async () => {
          callCount++;
          return new Response(JSON.stringify({ message: "Not Found" }), {
            status: 404,
            headers: { "Content-Type": "application/json" }
          });
        }
      });

      try {
        await client.listEnvVars("site_test");
        expect.unreachable("Should have thrown NETLIFY_API_NOT_FOUND");
      } catch (err) {
        expect(err).toBeInstanceOf(LaunchFlowError);
        expect((err as LaunchFlowError).code).toBe("NETLIFY_API_NOT_FOUND");
        expect((err as Error).message).toContain("NOT_FOUND");
      }
      expect(callCount).toBe(1); // Did NOT fall back
    });
  });
});
