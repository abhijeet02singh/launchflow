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
  VercelSetupAdapter,
  VercelSetupRestClient,
  inspectLocalVercelProject,
  isEnvReplacementExplicitlyAuthorized,
  type VercelGitLink,
  type VercelProjectDetails,
  type VercelProjectSummary,
  type VercelSetupClientInterface,
  type VercelTeamResponse,
  type VercelUserResponse
} from "@launchflow/vercel-adapter";

class MockVercelClient implements VercelSetupClientInterface {
  public authenticatedUser: VercelUserResponse = {
    id: "usr_mock123",
    username: "mockuser",
    email: "mock@example.com",
    name: "Mock User"
  };

  public teams: VercelTeamResponse[] = [
    { id: "team_alpha", slug: "team-alpha", name: "Alpha Team", membership: { role: "MEMBER" } },
    { id: "team_viewer", slug: "team-viewer", name: "Viewer Team", membership: { role: "VIEWER" } },
    { id: "team_contributor", slug: "team-contributor", name: "Contributor Team", membership: { role: "CONTRIBUTOR" } }
  ];

  public projects: Map<string, VercelProjectDetails> = new Map();
  public envVars: Map<string, Array<{ id: string; key: string; value: string; type: string; target: string[] }>> = new Map();

  public calls: Array<{ method: string; args: unknown[] }> = [];

  public async getAuthenticatedUser(): Promise<VercelUserResponse> {
    this.calls.push({ method: "getAuthenticatedUser", args: [] });
    return this.authenticatedUser;
  }

  public async listTeams(): Promise<readonly VercelTeamResponse[]> {
    this.calls.push({ method: "listTeams", args: [] });
    return this.teams;
  }

  public async listProjects(): Promise<readonly VercelProjectSummary[]> {
    this.calls.push({ method: "listProjects", args: [] });
    return Array.from(this.projects.values()).map((p) => ({
      id: p.id,
      name: p.name,
      accountId: p.accountId,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      framework: p.framework,
      link: p.link
    }));
  }

  public async getProject(projectIdOrName: string): Promise<VercelProjectDetails | null> {
    this.calls.push({ method: "getProject", args: [projectIdOrName] });
    for (const p of this.projects.values()) {
      if (p.id === projectIdOrName || p.name === projectIdOrName) {
        return p;
      }
    }
    return null;
  }

  public async createProject(input: {
    name: string;
    framework?: string | null;
    buildCommand?: string | null;
    outputDirectory?: string | null;
    rootDirectory?: string | null;
  }): Promise<VercelProjectDetails> {
    this.calls.push({ method: "createProject", args: [input] });
    const id = `prj_${input.name}_${Date.now()}`;
    const project: VercelProjectDetails = {
      id,
      name: input.name,
      accountId: this.authenticatedUser.id,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      framework: input.framework ?? null,
      buildCommand: input.buildCommand ?? null,
      outputDirectory: input.outputDirectory ?? null,
      rootDirectory: input.rootDirectory ?? null,
      installCommand: null,
      link: null
    };
    this.projects.set(id, project);
    return project;
  }

  public async updateProject(
    projectId: string,
    input: {
      framework?: string | null;
      buildCommand?: string | null;
      outputDirectory?: string | null;
      rootDirectory?: string | null;
    }
  ): Promise<VercelProjectDetails> {
    this.calls.push({ method: "updateProject", args: [projectId, input] });
    const existing = await this.getProject(projectId);
    if (!existing) {
      throw new LaunchFlowError(`Project ${projectId} not found`, "VERCEL_NOT_FOUND");
    }
    const updated: VercelProjectDetails = {
      ...existing,
      framework: input.framework !== undefined ? input.framework : existing.framework,
      buildCommand: input.buildCommand !== undefined ? input.buildCommand : existing.buildCommand,
      outputDirectory: input.outputDirectory !== undefined ? input.outputDirectory : existing.outputDirectory,
      rootDirectory: input.rootDirectory !== undefined ? input.rootDirectory : existing.rootDirectory,
      updatedAt: Date.now()
    };
    this.projects.set(existing.id, updated);
    return updated;
  }

  public async listEnvVars(projectId: string) {
    this.calls.push({ method: "listEnvVars", args: [projectId] });
    const list = this.envVars.get(projectId) ?? [];
    return list.map((e) => ({
      id: e.id,
      key: e.key,
      targets: e.target as HostingEnvironmentTarget[],
      type: e.type as any,
      configurationId: null,
      createdAt: Date.now(),
      updatedAt: Date.now()
    }));
  }

  public async addEnvVar(projectId: string, input: { key: string; value: string; type: any; target: any }) {
    this.calls.push({ method: "addEnvVar", args: [projectId, { key: input.key, type: input.type, target: input.target }] });
    const list = this.envVars.get(projectId) ?? [];
    const id = `env_${input.key}_${Date.now()}`;
    list.push({ id, key: input.key, value: input.value, type: input.type, target: input.target });
    this.envVars.set(projectId, list);
    return {
      id,
      key: input.key,
      targets: input.target,
      type: input.type,
      configurationId: null,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
  }

  public async updateEnvVar(projectId: string, envId: string, input: any) {
    this.calls.push({ method: "updateEnvVar", args: [projectId, envId, input] });
    const list = this.envVars.get(projectId) ?? [];
    const found = list.find((e) => e.id === envId);
    if (!found) throw new LaunchFlowError("Env var not found", "VERCEL_NOT_FOUND");
    if (input.value !== undefined) found.value = input.value;
    if (input.target !== undefined) found.target = input.target;
    return {
      id: found.id,
      key: found.key,
      targets: found.target as any,
      type: found.type as any,
      configurationId: null,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
  }

  public async deleteEnvVar(projectId: string, envId: string): Promise<void> {
    this.calls.push({ method: "deleteEnvVar", args: [projectId, envId] });
    const list = this.envVars.get(projectId) ?? [];
    this.envVars.set(projectId, list.filter((e) => e.id !== envId));
  }

  public async linkGitRepo(projectId: string, link: { type: "github"; repo: string }): Promise<VercelGitLink> {
    this.calls.push({ method: "linkGitRepo", args: [projectId, link] });
    const existing = await this.getProject(projectId);
    if (existing) {
      existing.link = { type: "github", repo: link.repo };
    }
    return { type: "github", repo: link.repo };
  }

  public async unlinkGitRepo(projectId: string): Promise<void> {
    this.calls.push({ method: "unlinkGitRepo", args: [projectId] });
    const existing = await this.getProject(projectId);
    if (existing) {
      existing.link = null;
    }
  }
}

describe("LaunchFlow Phase 2 — Milestone 2.3B: Vercel Setup Adapter", () => {
  let tempDir: string;
  let mockClient: MockVercelClient;
  let adapter: VercelSetupAdapter;
  let context: SetupContext;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-vercel-test-"));
    mockClient = new MockVercelClient();
    adapter = new VercelSetupAdapter({
      client: mockClient,
      token: "mock-vercel-token"
    });
    context = {
      canonicalProjectRoot: tempDir,
      dryRun: false,
      timeoutMs: 5000
    };
  });

  // --------------------------------------------------------------------------
  // 1. REST Client & Error Sanitization
  // --------------------------------------------------------------------------
  describe("1. Vercel REST Client & Error Sanitization", () => {
    it("fails cleanly when Vercel token is missing", () => {
      expect(() => new VercelSetupRestClient({ token: "" })).toThrowError(/Vercel token is required/);
      expect(() => new VercelSetupRestClient({ token: "   " })).toThrowError(/Vercel token is required/);
    });

    it("appends teamId query parameter when configured", async () => {
      let requestedUrl = "";
      const fetchFn: typeof fetch = async (input, init) => {
        requestedUrl = String(input);
        return new Response(JSON.stringify({ user: { id: "u1", username: "alice" } }), { status: 200 });
      };

      const client = new VercelSetupRestClient({
        token: "tok_123",
        teamId: "team_custom_123",
        fetchFn
      });

      await client.getAuthenticatedUser();
      expect(requestedUrl).toContain("teamId=team_custom_123");
    });

    it("sanitizes HTTP error responses and drops raw bodies to prevent credential leakage", async () => {
      const sensitiveLeak = "SECRET_PAYLOAD_INTERNAL_12345";
      const fetchFn: typeof fetch = async () => {
        return new Response(JSON.stringify({ error: { message: sensitiveLeak } }), { status: 403 });
      };

      const client = new VercelSetupRestClient({
        token: "tok_123",
        fetchFn
      });

      try {
        await client.getAuthenticatedUser();
        expect.unreachable("Should have thrown error");
      } catch (err: unknown) {
        expect(err).toBeInstanceOf(LaunchFlowError);
        const lfe = err as LaunchFlowError;
        expect(lfe.code).toBe("VERCEL_API_FORBIDDEN");
        expect(lfe.message).not.toContain(sensitiveLeak);
      }
    });

    it("strips secret values when listing environment variables", async () => {
      const fetchFn: typeof fetch = async () => {
        return new Response(
          JSON.stringify({
            envs: [
              {
                id: "env_1",
                key: "DATABASE_URL",
                value: "postgres://user:super_secret_pw@db.host/prod",
                type: "encrypted",
                target: ["production"]
              }
            ]
          }),
          { status: 200 }
        );
      };

      const client = new VercelSetupRestClient({
        token: "tok_123",
        fetchFn
      });

      const envs = await client.listEnvVars("prj_123");
      expect(envs).toHaveLength(1);
      expect(envs[0]?.key).toBe("DATABASE_URL");
      expect((envs[0] as any).value).toBeUndefined();
      expect(JSON.stringify(envs)).not.toContain("super_secret_pw");
    });
  });

  // --------------------------------------------------------------------------
  // 2. Authentication & Prerequisites Checking
  // --------------------------------------------------------------------------
  describe("2. Authentication & Prerequisites", () => {
    it("reports missing token when VERCEL_TOKEN is absent", async () => {
      const emptyAdapter = new VercelSetupAdapter({});
      const status = await emptyAdapter.checkPrerequisites(context);
      expect(status.ready).toBe(false);
      expect(status.authenticated).toBe(false);
      expect(status.missingPrerequisites[0]).toContain("Missing VERCEL_TOKEN");
    });

    it("verifies identity and leaves personal account write permissions as 'unknown' without mutating", async () => {
      const status = await adapter.checkPrerequisites(context);
      expect(status.ready).toBe(true);
      expect(status.authenticated).toBe(true);
      expect(status.accountIdentity).toBe("mockuser");
      expect(status.missingPrerequisites).toHaveLength(0);

      // Verify zero write operations were executed
      expect(mockClient.calls.filter((c) => c.method !== "getAuthenticatedUser" && c.method !== "listTeams")).toHaveLength(0);
    });

    it("detects VIEWER team role and marks write permissions missing", async () => {
      const teamAdapter = new VercelSetupAdapter({
        client: mockClient,
        token: "mock-token",
        teamId: "team_viewer"
      });

      const status = await teamAdapter.checkPrerequisites(context);
      expect(status.ready).toBe(false);
      expect(status.missingPrerequisites.some((m) => m.includes("read-only access"))).toBe(true);
    });

    it("does not classify CONTRIBUTOR role as read-only based on unsupported assumptions", async () => {
      const teamAdapter = new VercelSetupAdapter({
        client: mockClient,
        token: "mock-token",
        teamId: "team_contributor"
      });

      const status = await teamAdapter.checkPrerequisites(context);
      expect(status.ready).toBe(true);
      expect(status.missingPrerequisites).toHaveLength(0);
    });
  });

  // --------------------------------------------------------------------------
  // 3. Project Discovery & Linkage
  // --------------------------------------------------------------------------
  describe("3. Project Discovery & Linkage", () => {
    it("discovers local project from .vercel/project.json and baseline tracking", async () => {
      const vercelDir = path.join(tempDir, ".vercel");
      fs.mkdirSync(vercelDir, { recursive: true });
      fs.writeFileSync(
        path.join(vercelDir, "project.json"),
        JSON.stringify({ projectId: "prj_local_123", orgId: "team_alpha" })
      );

      mockClient.projects.set("prj_remote_999", {
        id: "prj_remote_999",
        name: "remote-app",
        accountId: "mockuser",
        createdAt: Date.now() - 100000,
        updatedAt: Date.now(),
        framework: "nextjs",
        link: null
      });

      const projects = await adapter.listExistingProjects(context);
      expect(projects.some((p) => p.id === "prj_local_123")).toBe(true);
      expect(projects.some((p) => p.id === "prj_remote_999")).toBe(true);

      const inspectResult = inspectLocalVercelProject(tempDir);
      expect(inspectResult?.projectId).toBe("prj_local_123");
      expect(inspectResult?.orgId).toBe("team_alpha");
    });

    it("verifies linkage accurately based on local .vercel/project.json", async () => {
      // 1. Unlinked initially
      const unlinkedResult = await adapter.verifyLinkage(context);
      expect(unlinkedResult.verified).toBe(false);

      // 2. Linked after file created
      const vercelDir = path.join(tempDir, ".vercel");
      fs.mkdirSync(vercelDir, { recursive: true });
      fs.writeFileSync(
        path.join(vercelDir, "project.json"),
        JSON.stringify({ projectId: "prj_app_1", orgId: "team_1" })
      );

      const linkedResult = await adapter.verifyLinkage(context);
      expect(linkedResult.verified).toBe(true);
      expect(linkedResult.diagnostics[0]).toContain("prj_app_1");
    });
  });

  // --------------------------------------------------------------------------
  // 4. Local File Planning & Overwrite Protection
  // --------------------------------------------------------------------------
  describe("4. Local File Planning & Overwrite Protection", () => {
    it("plans .vercel/project.json creation when unlinked", async () => {
      const planInput: SetupPlanInput = {
        canonicalProjectRoot: tempDir,
        target: "web",
        selectedProviders: {
          "vercel:project-name": "my-web-app",
          "vercel:team-id": "team_alpha"
        }
      };

      const files = await adapter.planLocalFiles(planInput, context);
      expect(files).toHaveLength(1);
      expect(files[0]?.relativePath).toBe(".vercel/project.json");
      expect(files[0]?.classification).toBe("local-linkage");
      expect(files[0]?.content).toContain("my-web-app");
      expect(files[0]?.content).toContain("team_alpha");
    });

    it("prevents silent overwrite of existing .vercel/project.json without explicit approval", async () => {
      const vercelDir = path.join(tempDir, ".vercel");
      fs.mkdirSync(vercelDir, { recursive: true });
      fs.writeFileSync(
        path.join(vercelDir, "project.json"),
        JSON.stringify({ projectId: "prj_existing", orgId: "org_old" })
      );

      const planInput: SetupPlanInput = {
        canonicalProjectRoot: tempDir,
        target: "web",
        selectedProviders: {
          "vercel:project-id": "prj_different",
          "vercel:team-id": "org_new"
        }
      };

      // Without allow-project-overwrite, plans 0 file mutations
      const files = await adapter.planLocalFiles(planInput, context);
      expect(files).toHaveLength(0);

      // With allow-project-overwrite, plans modify
      const planInputApproved: SetupPlanInput = {
        ...planInput,
        selectedProviders: {
          ...planInput.selectedProviders,
          "vercel:allow-project-overwrite": "true"
        }
      };

      const filesApproved = await adapter.planLocalFiles(planInputApproved, context);
      expect(filesApproved).toHaveLength(1);
      expect(filesApproved[0]?.operation).toBe("modify");
      expect(filesApproved[0]?.content).toContain("prj_different");
    });
  });

  // --------------------------------------------------------------------------
  // 5. Remote Mutation Planning
  // --------------------------------------------------------------------------
  describe("5. Remote Mutation Planning", () => {
    function makeAnalysis(overrides: Partial<ProjectAnalysis> = {}): ProjectAnalysis {
      return {
        rootDir: tempDir,
        projectName: "web-app",
        analyzedAt: new Date().toISOString(),
        category: "web",
        primaryFramework: "nextjs",
        frameworks: ["nextjs"],
        primaryLanguage: "typescript",
        languages: ["typescript"],
        packageManager: { name: "npm", lockfile: "package-lock.json", isMonorepo: false, workspaceGlobs: [] },
        packageJson: { exists: true, valid: true, scripts: { build: "next build" }, dependencies: ["next"], devDependencies: [] },
        envFilesDetected: [],
        git: { isRepo: false, branch: "main", dirty: false, untrackedFiles: [] },
        subprojects: [],
        ...overrides
      };
    }

    it("plans create-hosting-project and update-build-config with inferred intelligence", async () => {
      const planInput: SetupPlanInput = {
        canonicalProjectRoot: tempDir,
        target: "web",
        selectedProviders: {
          "vercel:project-name": "new-next-app",
          "vercel:update-build-config": "true"
        }
      };

      const analysisContext = {
        ...context,
        analysis: makeAnalysis()
      } as unknown as SetupContext;

      const mutations = await adapter.planRemoteMutations(planInput, analysisContext);
      expect(mutations.some((m) => m.operationKind === "create-hosting-project")).toBe(true);
      expect(mutations.some((m) => m.operationKind === "update-build-config")).toBe(true);
    });

    it("plans connect-hosting-project when connecting to existing project", async () => {
      const planInput: SetupPlanInput = {
        canonicalProjectRoot: tempDir,
        target: "web",
        selectedProviders: {
          "vercel:project-name": "existing-app",
          "vercel:connect-project": "true"
        }
      };

      const mutations = await adapter.planRemoteMutations(planInput, context);
      expect(mutations).toHaveLength(1);
      expect(mutations[0]?.operationKind).toBe("connect-hosting-project");
      expect(mutations[0]?.isDestructive).toBe(false);
    });

    it("plans link-git-repository and requires explicit approval for replacement", async () => {
      mockClient.projects.set("prj_repo_app", {
        id: "prj_repo_app",
        name: "prj_repo_app",
        accountId: "mockuser",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        link: { type: "github", repo: "old-owner/old-repo" }
      });

      const planInputWithoutReplacement: SetupPlanInput = {
        canonicalProjectRoot: tempDir,
        target: "web",
        selectedProviders: {
          "vercel:project-name": "prj_repo_app",
          "vercel:git-repo": "new-owner/new-repo"
        }
      };

      // Without allow-git-replacement, does not plan silent overwrite
      const mutationsNoOverwrite = await adapter.planRemoteMutations(planInputWithoutReplacement, context);
      expect(mutationsNoOverwrite.some((m) => m.operationKind === "replace-git-repository")).toBe(false);

      // With allow-git-replacement, plans distinct replace-git-repository
      const planInputWithReplacement: SetupPlanInput = {
        ...planInputWithoutReplacement,
        selectedProviders: {
          ...planInputWithoutReplacement.selectedProviders,
          "vercel:allow-git-replacement": "true"
        }
      };

      const mutationsWithReplace = await adapter.planRemoteMutations(planInputWithReplacement, context);
      const replaceMutation = mutationsWithReplace.find((m) => m.operationKind === "replace-git-repository");
      expect(replaceMutation).toBeDefined();
      expect(replaceMutation?.isDestructive).toBe(true);
    });
  });

  // --------------------------------------------------------------------------
  // 6. Public Secret Safety & Environment Variable Planning
  // --------------------------------------------------------------------------
  describe("6. Public Secret Safety & Environment Variables", () => {
    it("blocks unconfirmed public-prefixed sensitive variable during planning", async () => {
      const planInput: SetupPlanInput = {
        canonicalProjectRoot: tempDir,
        target: "web",
        selectedProviders: {
          "vercel:project-name": "app",
          "vercel:env-vars": "NEXT_PUBLIC_STRIPE_SECRET_KEY",
          "vercel:env-target": "production"
        }
      };

      try {
        await adapter.planRemoteMutations(planInput, context);
        expect.unreachable("Should have thrown error");
      } catch (err: unknown) {
        expect(err).toBeInstanceOf(LaunchFlowError);
        const lfe = err as LaunchFlowError;
        expect(lfe.code).toBe("PUBLIC_SECRET_UNCONFIRMED");
        expect(lfe.message).toContain("requires explicit confirmation");
      }
    });

    it("allows public-prefixed sensitive variable when exact key and environment are confirmed", async () => {
      const planInput: SetupPlanInput = {
        canonicalProjectRoot: tempDir,
        target: "web",
        selectedProviders: {
          "vercel:project-name": "app",
          "vercel:env-vars": "NEXT_PUBLIC_STRIPE_SECRET_KEY",
          "vercel:env-target": "production",
          "allow-public-secret:NEXT_PUBLIC_STRIPE_SECRET_KEY:production": "true"
        }
      };

      const mutations = await adapter.planRemoteMutations(planInput, context);
      const envMutation = mutations.find((m) => m.operationKind === "add-env-var");
      expect(envMutation).toBeDefined();
    });

    it("rejects cross-environment authorization: development approval cannot satisfy production plan", async () => {
      const planInput: SetupPlanInput = {
        canonicalProjectRoot: tempDir,
        target: "web",
        selectedProviders: {
          "vercel:project-name": "app",
          "vercel:env-vars": "NEXT_PUBLIC_STRIPE_SECRET_KEY",
          "vercel:env-target": "production",
          "allow-public-secret:NEXT_PUBLIC_STRIPE_SECRET_KEY:development": "true"
        }
      };

      try {
        await adapter.planRemoteMutations(planInput, context);
        expect.unreachable("Should have thrown error");
      } catch (err: unknown) {
        expect(err).toBeInstanceOf(LaunchFlowError);
        const lfe = err as LaunchFlowError;
        expect(lfe.code).toBe("PUBLIC_SECRET_UNCONFIRMED");
      }
    });

    it("enforces strict per-variable, per-environment, and per-project replacement authorization", () => {
      const projectId = "my-web-app";
      const key = "DATABASE_PASSWORD";
      const exactConfig = {
        [`allow-env-replacement:${projectId}:${key}:production`]: "true"
      };

      // 1. Exact authorization succeeds
      expect(isEnvReplacementExplicitlyAuthorized(projectId, key, "production", exactConfig)).toBe(true);

      // 2. Cross-environment rejects
      expect(isEnvReplacementExplicitlyAuthorized(projectId, key, "preview", exactConfig)).toBe(false);
      expect(isEnvReplacementExplicitlyAuthorized(projectId, key, "development", exactConfig)).toBe(false);

      // 3. Cross-variable rejects
      expect(isEnvReplacementExplicitlyAuthorized(projectId, "OTHER_KEY", "production", exactConfig)).toBe(false);

      // 4. Cross-project rejects
      expect(isEnvReplacementExplicitlyAuthorized("other-project", key, "production", exactConfig)).toBe(false);

      // 5. Global bypasses rejected
      expect(isEnvReplacementExplicitlyAuthorized(projectId, key, "production", { "vercel:allow-env-replacement": "true" })).toBe(false);
      expect(isEnvReplacementExplicitlyAuthorized(projectId, key, "production", { "allow-env-replacement": "true" })).toBe(false);
    });

    it("plans update-env-var only when exact replacement authorization is provided", async () => {
      mockClient.projects.set("app-with-envs", {
        id: "app-with-envs",
        name: "app-with-envs",
        accountId: "mockuser",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        link: null
      });

      mockClient.envVars.set("app-with-envs", [
        { id: "env_existing", key: "API_TOKEN", value: "old-val", type: "encrypted", target: ["production"] }
      ]);

      const planInputUnapproved: SetupPlanInput = {
        canonicalProjectRoot: tempDir,
        target: "web",
        selectedProviders: {
          "vercel:project-name": "app-with-envs",
          "vercel:env-vars": "API_TOKEN",
          "vercel:env-target": "production"
        }
      };

      // Without exact replacement authorization, plans 0 mutations (never silently overwrites)
      const mutationsUnapproved = await adapter.planRemoteMutations(planInputUnapproved, context);
      expect(mutationsUnapproved.filter((m) => m.operationKind === "update-env-var")).toHaveLength(0);

      // With exact replacement authorization for this variable, project, and environment
      const planInputApproved: SetupPlanInput = {
        ...planInputUnapproved,
        selectedProviders: {
          ...planInputUnapproved.selectedProviders,
          "allow-env-replacement:app-with-envs:API_TOKEN:production": "true"
        }
      };

      const mutationsApproved = await adapter.planRemoteMutations(planInputApproved, context);
      const updateMutation = mutationsApproved.find((m) => m.operationKind === "update-env-var");
      expect(updateMutation).toBeDefined();
      expect(updateMutation?.isDestructive).toBe(true);
    });
  });

  // --------------------------------------------------------------------------
  // 7. Capability-Bound Mutation Execution
  // --------------------------------------------------------------------------
  describe("7. Capability-Bound Mutation Execution", () => {
    it("enforces strict capability checks and rejects mismatches", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "vercel:create:my-app",
        providerId: "vercel",
        operationKind: "create-hosting-project",
        targetResourceId: "my-app",
        description: "Create project my-app",
        isDestructive: false
      };

      const validCapability: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: "create-hosting-project",
        providerId: "vercel",
        targetResourceId: "my-app",
        canonicalProjectRoot: tempDir,
        targetEnvironment: "production",
        sessionNonce: "nonce-123"
      };

      // 1. Mutation ID mismatch
      await expect(
        adapter.executeApprovedMutation(
          mutation,
          { ...validCapability, mutationId: "other-id" },
          null,
          context
        )
      ).rejects.toThrowError(/Capability mutation ID mismatch/);

      // 2. Provider mismatch
      await expect(
        adapter.executeApprovedMutation(
          mutation,
          { ...validCapability, providerId: "netlify" },
          null,
          context
        )
      ).rejects.toThrowError(/Capability provider ID mismatch/);

      // 3. Project root mismatch
      await expect(
        adapter.executeApprovedMutation(
          mutation,
          { ...validCapability, canonicalProjectRoot: path.join(tempDir, "other") },
          null,
          context
        )
      ).rejects.toThrowError(/Capability canonical project root mismatch/);
    });

    it("executes create-hosting-project with authorized capability", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "vercel:create:new-proj",
        providerId: "vercel",
        operationKind: "create-hosting-project",
        targetResourceId: "new-proj",
        description: "Create project",
        isDestructive: false
      };

      const capability: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: "create-hosting-project",
        providerId: "vercel",
        targetResourceId: "new-proj",
        canonicalProjectRoot: tempDir,
        targetEnvironment: "production",
        sessionNonce: "nonce-abc"
      };

      const result = await adapter.executeApprovedMutation(mutation, capability, null, context);
      expect(result.success).toBe(true);
      expect(result.reconciliationNeeded).toBe(false);
      expect(mockClient.projects.size).toBe(1);
    });

    it("executes add-env-var and safely isolates secret values", async () => {
      mockClient.projects.set("my-app", {
        id: "my-app",
        name: "my-app",
        accountId: "mockuser",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        link: null
      });

      const mutation: PlannedRemoteMutation = {
        id: "vercel:add-env:my-app/env/API_SECRET",
        providerId: "vercel",
        operationKind: "add-env-var",
        targetResourceId: "my-app/env/API_SECRET",
        description: "Add API_SECRET",
        isDestructive: false
      };

      const capability: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: "add-env-var",
        providerId: "vercel",
        targetResourceId: "my-app/env/API_SECRET",
        canonicalProjectRoot: tempDir,
        targetEnvironment: "production",
        sessionNonce: "nonce-sec"
      };

      const secretPayload = "super-secret-token-xyz";
      const result = await adapter.executeApprovedMutation(mutation, capability, secretPayload, context);

      expect(result.success).toBe(true);
      expect(JSON.stringify(result)).not.toContain(secretPayload);
    });

    it("executes delete-env-var when variable exists, and rejects when already absent", async () => {
      mockClient.projects.set("app-del", {
        id: "app-del",
        name: "app-del",
        accountId: "mockuser",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        link: null
      });

      mockClient.envVars.set("app-del", [
        { id: "env_del_1", key: "VAR_TO_DELETE", value: "val", type: "plain", target: ["production"] }
      ]);

      const mutation: PlannedRemoteMutation = {
        id: "vercel:delete-env:app-del/env/VAR_TO_DELETE",
        providerId: "vercel",
        operationKind: "delete-env-var",
        targetResourceId: "app-del/env/VAR_TO_DELETE",
        description: "Delete VAR_TO_DELETE",
        isDestructive: true
      };

      const capability: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: "delete-env-var",
        providerId: "vercel",
        targetResourceId: "app-del/env/VAR_TO_DELETE",
        canonicalProjectRoot: tempDir,
        targetEnvironment: "production",
        sessionNonce: "nonce-del"
      };

      // 1. First execution succeeds
      const result1 = await adapter.executeApprovedMutation(mutation, capability, null, context);
      expect(result1.success).toBe(true);
      expect(result1.reconciliationNeeded).toBe(false);

      // 2. Second execution detects that variable was already absent prior to execution
      const result2 = await adapter.executeApprovedMutation(mutation, capability, null, context);
      expect(result2.success).toBe(false);
      expect(result2.reconciliationNeeded).toBe(false);
      expect(result2.error).toContain("was already absent");
    });
  });

  // --------------------------------------------------------------------------
  // 8. Multi-Factor Reconciliation for Uncertain Remote State
  // --------------------------------------------------------------------------
  describe("8. Multi-Factor Reconciliation", () => {
    it("preserves UNCERTAIN_REMOTE_STATE for created project because name and timestamp alone do not establish execution attribution", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "vercel:create:reconcile-proj",
        providerId: "vercel",
        operationKind: "create-hosting-project",
        targetResourceId: "reconcile-proj",
        description: "Create project",
        isDestructive: false
      };

      // Add project created post-session-start
      mockClient.projects.set("reconcile-proj", {
        id: "prj_reconcile_1",
        name: "reconcile-proj",
        accountId: "mockuser",
        createdAt: Date.now() + 100,
        updatedAt: Date.now() + 100,
        link: null
      });

      // Invariant: Never claim definitive success based only on name, owner, and timestamp
      const result = await adapter.reconcileUncertainState(mutation, context);
      expect(result.success).toBe(false);
      expect(result.reconciliationNeeded).toBe(true);
      expect(result.error).toContain("cannot be conclusively attributed to this interrupted session");
    });

    it("preserves UNCERTAIN_REMOTE_STATE when project is absent remotely post-timeout (immediate absence does not prove non-execution)", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "vercel:create:ghost-proj",
        providerId: "vercel",
        operationKind: "create-hosting-project",
        targetResourceId: "ghost-proj",
        description: "Create project",
        isDestructive: false
      };

      const result = await adapter.reconcileUncertainState(mutation, context);
      expect(result.success).toBe(false);
      expect(result.reconciliationNeeded).toBe(true);
      expect(result.error).toContain("Project creation state is uncertain");
      expect(result.error).toContain("is not yet visible on Vercel");
      expect(result.error).toContain("Do not retry automatically");
    });

    it("preserves UNCERTAIN_REMOTE_STATE for link-git-repository post-timeout even when matching repository is observed", async () => {
      mockClient.projects.set("prj_git_1", {
        id: "prj_git_1",
        name: "git-proj-1",
        accountId: "mockuser",
        createdAt: Date.now() - 5000,
        updatedAt: Date.now() - 1000,
        framework: null,
        buildCommand: null,
        outputDirectory: null,
        rootDirectory: null,
        installCommand: null,
        link: { type: "github", repo: "owner/target-repo" }
      });

      const mutation: PlannedRemoteMutation = {
        id: "vercel:git-link:prj_git_1/git-link",
        providerId: "vercel",
        operationKind: "link-git-repository",
        targetResourceId: "prj_git_1/git-link",
        description: 'Link repository "owner/target-repo"',
        isDestructive: false
      };

      const result = await adapter.reconcileUncertainState(mutation, context);
      expect(result.success).toBe(false);
      expect(result.reconciliationNeeded).toBe(true);
      expect(result.error).toContain("Git repository link state is uncertain");
      expect(result.error).toContain("lacks transactional idempotency receipts on repository linking");
      expect(result.error).toContain("Do not retry automatically");
    });

    it("preserves UNCERTAIN_REMOTE_STATE for link-git-repository post-timeout when repository link is different or missing", async () => {
      mockClient.projects.set("prj_git_2", {
        id: "prj_git_2",
        name: "git-proj-2",
        accountId: "mockuser",
        createdAt: Date.now() - 5000,
        updatedAt: Date.now() - 1000,
        framework: null,
        buildCommand: null,
        outputDirectory: null,
        rootDirectory: null,
        installCommand: null,
        link: { type: "github", repo: "different/other-repo" }
      });

      const mutation: PlannedRemoteMutation = {
        id: "vercel:git-link:prj_git_2/git-link",
        providerId: "vercel",
        operationKind: "link-git-repository",
        targetResourceId: "prj_git_2/git-link",
        description: 'Link repository "owner/expected-repo"',
        isDestructive: false
      };

      const result = await adapter.reconcileUncertainState(mutation, context);
      expect(result.success).toBe(false);
      expect(result.reconciliationNeeded).toBe(true);
      expect(result.error).toContain("Git repository link state is uncertain");
    });

    it("preserves UNCERTAIN_REMOTE_STATE for replace-git-repository post-timeout", async () => {
      mockClient.projects.set("prj_git_3", {
        id: "prj_git_3",
        name: "git-proj-3",
        accountId: "mockuser",
        createdAt: Date.now() - 5000,
        updatedAt: Date.now() - 1000,
        framework: null,
        buildCommand: null,
        outputDirectory: null,
        rootDirectory: null,
        installCommand: null,
        link: { type: "github", repo: "owner/replaced-repo" }
      });

      const mutation: PlannedRemoteMutation = {
        id: "vercel:git-link:prj_git_3/git-link",
        providerId: "vercel",
        operationKind: "replace-git-repository",
        targetResourceId: "prj_git_3/git-link",
        description: 'Replace git repository with "owner/replaced-repo"',
        isDestructive: true
      };

      const result = await adapter.reconcileUncertainState(mutation, context);
      expect(result.success).toBe(false);
      expect(result.reconciliationNeeded).toBe(true);
      expect(result.error).toContain("Git repository link state is uncertain");
      expect(result.error).toContain("Do not retry automatically");
    });

    it("identifies definitive pre-transmission failure without entering uncertain reconciliation", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "vercel:create:pre-trans-fail",
        providerId: "vercel",
        operationKind: "create-hosting-project",
        targetResourceId: "pre-trans-fail",
        description: "Create project",
        isDestructive: false
      };

      const mismatchedCapability: AuthorizedMutationCapability = {
        mutationId: "vercel:create:wrong-id",
        providerId: "vercel",
        operationKind: "create-hosting-project",
        targetResourceId: "pre-trans-fail",
        canonicalProjectRoot: tempDir,
        sessionNonce: "nonce-1"
      };

      // Fails before network transmission: no uncertainty, no reconciliationNeeded
      await expect(
        adapter.executeApprovedMutation(mutation, mismatchedCapability, context)
      ).rejects.toThrow("Capability mutation ID mismatch");

      // Verify no mutation was sent to client
      const writeCalls = mockClient.calls.filter((c) => c.method === "createProject");
      expect(writeCalls).toHaveLength(0);
    });

    it("verifies no automatic retry occurs across all timeout reconciliation scenarios", async () => {
      const writeMethods = new Set(["createProject", "updateProject", "addEnvVar", "updateEnvVar", "deleteEnvVar", "linkGitRepo", "unlinkGitRepo"]);
      const callsBefore = mockClient.calls.length;

      // 1. Project creation timeout
      await adapter.reconcileUncertainState({
        id: "vercel:create:retry-test-1",
        providerId: "vercel",
        operationKind: "create-hosting-project",
        targetResourceId: "retry-test-1",
        description: "Create project",
        isDestructive: false
      }, context);

      // 2. Git link timeout
      await adapter.reconcileUncertainState({
        id: "vercel:git-link:prj_git_1/git-link",
        providerId: "vercel",
        operationKind: "link-git-repository",
        targetResourceId: "prj_git_1/git-link",
        description: 'Link repository "owner/repo"',
        isDestructive: false
      }, context);

      // 3. Env add timeout
      await adapter.reconcileUncertainState({
        id: "vercel:add-env:prj_git_1/env/TEST_VAR",
        providerId: "vercel",
        operationKind: "add-env-var",
        targetResourceId: "prj_git_1/env/TEST_VAR",
        description: "Add TEST_VAR",
        isDestructive: false
      }, context);

      // 4. Env delete timeout
      await adapter.reconcileUncertainState({
        id: "vercel:delete-env:prj_git_1/env/TEST_VAR",
        providerId: "vercel",
        operationKind: "delete-env-var",
        targetResourceId: "prj_git_1/env/TEST_VAR",
        description: "Delete TEST_VAR",
        isDestructive: true
      }, context);

      // Verify only read operations were invoked, never write/retry mutations
      const callsAfter = mockClient.calls.slice(callsBefore);
      const mutatedCalls = callsAfter.filter((c) => writeMethods.has(c.method));
      expect(mutatedCalls).toHaveLength(0);
    });

    it("preserves reconciliationNeeded: true for environment variables post-timeout", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "vercel:add-env:app/env/MY_KEY",
        providerId: "vercel",
        operationKind: "add-env-var",
        targetResourceId: "app/env/MY_KEY",
        description: "Add MY_KEY",
        isDestructive: false
      };

      // Invariant: Never assume intended secret was committed based on timestamp alone
      const result = await adapter.reconcileUncertainState(mutation, context);
      expect(result.success).toBe(false);
      expect(result.reconciliationNeeded).toBe(true);
      expect(result.error).toContain("Plaintext value cannot be verified remotely");
    });

    it("preserves UNCERTAIN_REMOTE_STATE for delete-env-var post-timeout and accounts for eventual consistency", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "vercel:delete-env:app-del/env/OLD_KEY",
        providerId: "vercel",
        operationKind: "delete-env-var",
        targetResourceId: "app-del/env/OLD_KEY",
        description: "Delete OLD_KEY",
        isDestructive: true
      };

      // When absent post-timeout: cannot definitively attribute deletion to this interrupted request
      const result = await adapter.reconcileUncertainState(mutation, context);
      expect(result.success).toBe(false);
      expect(result.reconciliationNeeded).toBe(true);
      expect(result.error).toContain("cannot be definitively attributed to this interrupted request");
    });
  });

  // --------------------------------------------------------------------------
  // 9. Safe Local Unlinking
  // --------------------------------------------------------------------------
  describe("9. Safe Local Unlinking", () => {
    it("safely unlinks local .vercel/project.json with authorized capability", async () => {
      const vercelDir = path.join(tempDir, ".vercel");
      fs.mkdirSync(vercelDir, { recursive: true });
      const projectJsonPath = path.join(vercelDir, "project.json");
      fs.writeFileSync(projectJsonPath, JSON.stringify({ projectId: "p1", orgId: "o1" }));

      const capability: AuthorizedUnlinkCapability = {
        providerId: "vercel",
        canonicalProjectRoot: tempDir,
        targetLocalFiles: [".vercel/project.json"],
        sessionNonce: "nonce-unlink"
      };

      const result = await adapter.unlinkRemote(capability, context);
      expect(result.unlinked).toBe(true);
      expect(fs.existsSync(projectJsonPath)).toBe(false);
    });

    it("rejects unlink capability when provider mismatches", async () => {
      const capability: AuthorizedUnlinkCapability = {
        providerId: "netlify",
        canonicalProjectRoot: tempDir,
        targetLocalFiles: [".vercel/project.json"],
        sessionNonce: "nonce-unlink"
      };

      try {
        await adapter.unlinkRemote(capability, context);
        expect.unreachable("Should have thrown");
      } catch (err: unknown) {
        expect(err).toBeInstanceOf(LaunchFlowError);
        expect((err as LaunchFlowError).code).toBe("CAPABILITY_PROVIDER_MISMATCH");
      }
    });
  });
});
