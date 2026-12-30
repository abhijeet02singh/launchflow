import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import {
  LaunchFlowError,
  type AuthorizedMutationCapability,
  type AuthorizedUnlinkCapability,
  type HostingEnvironmentTarget,
  type PlannedRemoteMutation,
  type ProjectAnalysis,
  type SanitizedHostingEnvVarMetadata,
  type SetupContext,
  type SetupPlanInput
} from "@launchflow/core";
import { isSetupProviderAdapter } from "@launchflow/setup-engine";
import {
  RailwayGraphQLClient,
  RailwaySetupAdapter,
  inspectLocalRailwayProject,
  isEnvReplacementExplicitlyAuthorized,
  type RailwayCreateProjectInput,
  type RailwayCreateServiceInput,
  type RailwayDeleteVariableInput,
  type RailwayEnvironment,
  type RailwayProject,
  type RailwayProjectWithDetails,
  type RailwayService,
  type RailwaySetupClientInterface,
  type RailwayTeam,
  type RailwayUpdateServiceInstanceInput,
  type RailwayUpsertVariableInput,
  type RailwayUser
} from "../packages/railway-adapter/src/index.js";

class MockRailwayClient implements RailwaySetupClientInterface {
  public token = "railway_mock_token_secret_12345";

  public user: RailwayUser = {
    id: "usr_mock123",
    name: "Railway Engineer",
    email: "eng@example.com"
  };

  public teams: RailwayTeam[] = [];

  public projects: Map<string, RailwayProjectWithDetails> = new Map();
  public variables: Map<string, SanitizedHostingEnvVarMetadata[]> = new Map();
  public secretStore: Map<string, string> = new Map();

  public calls: Array<{ method: string; args: unknown[] }> = [];

  public failOnNextMutation: Error | null = null;
  public failOnNextQuery: Error | null = null;

  public async getMe(): Promise<{ readonly user: RailwayUser; readonly teams: readonly RailwayTeam[] }> {
    this.calls.push({ method: "getMe", args: [] });
    if (this.failOnNextQuery) {
      const err = this.failOnNextQuery;
      this.failOnNextQuery = null;
      throw err;
    }
    return { user: this.user, teams: this.teams };
  }

  public async listProjects(): Promise<readonly RailwayProjectWithDetails[]> {
    this.calls.push({ method: "listProjects", args: [] });
    if (this.failOnNextQuery) {
      const err = this.failOnNextQuery;
      this.failOnNextQuery = null;
      throw err;
    }
    return Array.from(this.projects.values());
  }

  public async getProject(projectId: string): Promise<RailwayProjectWithDetails | null> {
    this.calls.push({ method: "getProject", args: [projectId] });
    if (this.failOnNextQuery) {
      const err = this.failOnNextQuery;
      this.failOnNextQuery = null;
      throw err;
    }
    for (const proj of this.projects.values()) {
      if (proj.id === projectId || proj.name === projectId) {
        return proj;
      }
    }
    return null;
  }

  public async createProject(input: RailwayCreateProjectInput): Promise<RailwayProject> {
    this.calls.push({ method: "createProject", args: [input] });
    if (this.failOnNextMutation) {
      const err = this.failOnNextMutation;
      this.failOnNextMutation = null;
      throw err;
    }
    const id = `prj_${input.name ?? "proj"}_${Date.now()}`;
    const defaultEnv: RailwayEnvironment = { id: `env_production_${id}`, name: "production" };
    const projectWithDetails: RailwayProjectWithDetails = {
      id,
      name: input.name ?? "unnamed-project",
      description: input.description ?? null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      services: [],
      environments: [defaultEnv]
    };
    this.projects.set(id, projectWithDetails);
    return {
      id: projectWithDetails.id,
      name: projectWithDetails.name,
      description: projectWithDetails.description,
      createdAt: projectWithDetails.createdAt,
      updatedAt: projectWithDetails.updatedAt
    };
  }

  public async createService(input: RailwayCreateServiceInput): Promise<RailwayService> {
    this.calls.push({ method: "createService", args: [input] });
    if (this.failOnNextMutation) {
      const err = this.failOnNextMutation;
      this.failOnNextMutation = null;
      throw err;
    }
    const service: RailwayService = {
      id: `svc_${input.name ?? "service"}_${Date.now()}`,
      name: input.name ?? "web",
      icon: null
    };
    const proj = this.projects.get(input.projectId);
    if (proj) {
      this.projects.set(input.projectId, {
        ...proj,
        services: [...proj.services, service]
      });
    }
    return service;
  }

  public async updateServiceInstance(
    serviceId: string,
    environmentId: string,
    input: RailwayUpdateServiceInstanceInput
  ): Promise<boolean> {
    this.calls.push({ method: "updateServiceInstance", args: [serviceId, environmentId, input] });
    if (this.failOnNextMutation) {
      const err = this.failOnNextMutation;
      this.failOnNextMutation = null;
      throw err;
    }
    return true;
  }

  public async listVariables(
    projectId: string,
    environmentId: string,
    serviceId?: string
  ): Promise<readonly SanitizedHostingEnvVarMetadata[]> {
    this.calls.push({ method: "listVariables", args: [projectId, environmentId, serviceId] });
    if (this.failOnNextQuery) {
      const err = this.failOnNextQuery;
      this.failOnNextQuery = null;
      throw err;
    }
    const key = `${projectId}:${environmentId}:${serviceId ?? "shared"}`;
    return this.variables.get(key) ?? [];
  }

  public async upsertVariable(input: RailwayUpsertVariableInput): Promise<boolean> {
    this.calls.push({ method: "upsertVariable", args: [input] });
    if (this.failOnNextMutation) {
      const err = this.failOnNextMutation;
      this.failOnNextMutation = null;
      throw err;
    }
    const key = `${input.projectId}:${input.environmentId}:${input.serviceId ?? "shared"}`;
    const current = this.variables.get(key) ?? [];
    const filtered = current.filter((v) => v.key !== input.name);
    filtered.push({
      key: input.name,
      targets: ["production"],
      type: "encrypted",
      updatedAt: Date.now()
    });
    this.variables.set(key, filtered);
    this.secretStore.set(`${key}:${input.name}`, input.value);
    return true;
  }

  public async deleteVariable(input: RailwayDeleteVariableInput): Promise<boolean> {
    this.calls.push({ method: "deleteVariable", args: [input] });
    if (this.failOnNextMutation) {
      const err = this.failOnNextMutation;
      this.failOnNextMutation = null;
      throw err;
    }
    const key = `${input.projectId}:${input.environmentId}:${input.serviceId ?? "shared"}`;
    const current = this.variables.get(key) ?? [];
    this.variables.set(
      key,
      current.filter((v) => v.key !== input.name)
    );
    this.secretStore.delete(`${key}:${input.name}`);
    return true;
  }
}

function createDummyAnalysis(projectRoot: string): ProjectAnalysis {
  return {
    rootDir: projectRoot,
    projectName: "test-app",
    analyzedAt: new Date().toISOString(),
    category: "fullstack",
    packageManager: {
      name: "pnpm",
      lockfile: "pnpm-lock.yaml",
      isMonorepo: false,
      workspaceGlobs: []
    },
    subprojects: [],
    frameworks: ["express"],
    primaryFramework: "express",
    languages: ["typescript"],
    primaryLanguage: "typescript",
    packageJson: {
      hasPackageJson: true,
      scripts: {
        build: "pnpm build",
        start: "node dist/index.js"
      },
      dependencies: {
        express: "^4.19.0"
      },
      devDependencies: {
        typescript: "^5.4.0"
      }
    },
    envFilesDetected: [],
    git: {
      isGitRepo: true,
      hasCommits: true,
      branch: "main",
      remotes: []
    },
    deployments: {
      hasDocker: false,
      hasVercel: false,
      hasNetlify: false,
      hasRailway: false,
      hasRender: false
    }
  } as unknown as ProjectAnalysis;
}

function createCapability(
  mutation: PlannedRemoteMutation,
  projectRoot: string,
  overrides?: Partial<AuthorizedMutationCapability>
): AuthorizedMutationCapability {
  return {
    mutationId: mutation.id,
    operationKind: mutation.operationKind,
    providerId: "railway",
    targetResourceId: mutation.targetResourceId,
    canonicalProjectRoot: projectRoot,
    targetEnvironment: "production",
    sessionNonce: `nonce_${Date.now()}`,
    ...overrides
  };
}

describe("Milestone 2.4B — Railway Setup Adapter", () => {
  let tmpDir: string;
  let mockClient: MockRailwayClient;
  let adapter: RailwaySetupAdapter;
  let context: SetupContext;
  let analysis: ProjectAnalysis;

  const originalEnv = { ...process.env };

  const getPlanInput = (selectedProviders: Record<string, string> = {}): SetupPlanInput => ({
    canonicalProjectRoot: tmpDir,
    target: "backend-service",
    selectedProviders
  });

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "railway-test-"));
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify(
        {
          name: "test-railway-app",
          scripts: {
            build: "pnpm build",
            start: "node dist/index.js"
          },
          dependencies: {
            express: "^4.19.0"
          }
        },
        null,
        2
      )
    );

    mockClient = new MockRailwayClient();
    adapter = new RailwaySetupAdapter({ client: mockClient });
    analysis = createDummyAnalysis(tmpDir);
    context = {
      canonicalProjectRoot: tmpDir,
      dryRun: false,
      timeoutMs: 5000,
      analysis
    } as unknown as SetupContext;
    process.env["RAILWAY_TOKEN"] = "mock_railway_token_secret_12345";
    delete process.env["RAILWAY_TEAM_ID"];
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  describe("1. Adapter Contract & Universal Provider Interface Compliance", () => {
    it("reports correct provider metadata and capabilities", () => {
      expect(adapter.id).toBe("railway");
      expect(adapter.displayName).toBe("Railway");
      expect(adapter.category).toBe("backend-hosting");
      expect(adapter.capabilities.supportsReadOnlyDiscovery).toBe(true);
      expect(adapter.capabilities.supportsLocalConfigGen).toBe(true);
      expect(adapter.capabilities.supportsLocalLinkageFile).toBe(true);
      expect(adapter.capabilities.supportsRemoteResourceCreation).toBe(true);
      expect(adapter.capabilities.supportsRemoteSecretProvisioning).toBe(true);
      expect(adapter.capabilities.supportsRemoteUnlink).toBe(true);
    });

    it("satisfies the universal SetupProviderAdapter interface contract", () => {
      expect(isSetupProviderAdapter(adapter)).toBe(true);
    });
  });

  describe("2. Authentication, Account & Team Discovery", () => {
    it("fails prerequisite check when RAILWAY_TOKEN is missing", async () => {
      delete process.env["RAILWAY_TOKEN"];
      const ad = new RailwaySetupAdapter();
      const res = await ad.checkPrerequisites(context);
      expect(res.ready).toBe(false);
      expect(res.authenticated).toBe(false);
      expect(res.missingPrerequisites[0]).toContain("RAILWAY_TOKEN");
    });

    it("succeeds and reports account identity for single-account user", async () => {
      const res = await adapter.checkPrerequisites(context);
      expect(res.ready).toBe(true);
      expect(res.authenticated).toBe(true);
      expect(res.accountIdentity).toBe("eng@example.com");
      expect(res.missingPrerequisites).toHaveLength(0);
    });

    it("requires explicit RAILWAY_TEAM_ID when user belongs to multiple teams and none is specified", async () => {
      mockClient.teams = [
        { id: "team_infra", name: "Infrastructure" },
        { id: "team_apps", name: "Applications" }
      ];

      const res = await adapter.checkPrerequisites(context);
      expect(res.ready).toBe(false);
      expect(res.missingPrerequisites.some((m) => m.includes("belongs to multiple teams"))).toBe(true);
      expect(res.missingPrerequisites.some((m) => m.includes("Infrastructure (team_infra)"))).toBe(true);
      expect(res.missingPrerequisites.some((m) => m.includes("Applications (team_apps)"))).toBe(true);
    });

    it("succeeds when user belongs to multiple teams and valid RAILWAY_TEAM_ID is configured", async () => {
      mockClient.teams = [
        { id: "team_infra", name: "Infrastructure" },
        { id: "team_apps", name: "Applications" }
      ];
      process.env["RAILWAY_TEAM_ID"] = "team_infra";

      const res = await adapter.checkPrerequisites(context);
      expect(res.ready).toBe(true);
      expect(res.accountIdentity).toContain("team_infra");
    });

    it("fails when RAILWAY_TEAM_ID does not match any team the user belongs to", async () => {
      mockClient.teams = [
        { id: "team_infra", name: "Infrastructure" }
      ];
      process.env["RAILWAY_TEAM_ID"] = "team_nonexistent";

      const res = await adapter.checkPrerequisites(context);
      expect(res.ready).toBe(false);
      expect(res.missingPrerequisites.some((m) => m.includes("not found"))).toBe(true);
    });
  });

  describe("3. Remote Discovery & Local Linkage Inspection", () => {
    it("discovers existing projects and services remotely", async () => {
      const testProject: RailwayProjectWithDetails = {
        id: "prj_existing_123",
        name: "my-api",
        description: "API server",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        services: [{ id: "svc_web_456", name: "web-server" }],
        environments: [{ id: "env_prod_789", name: "production" }]
      };
      mockClient.projects.set(testProject.id, testProject);

      const discovered = await adapter.listExistingProjects(context);
      expect(discovered).toHaveLength(2);
      expect(discovered[0]).toMatchObject({
        id: "prj_existing_123",
        name: "my-api"
      });
      expect(discovered[1]).toMatchObject({
        id: "service:prj_existing_123/svc_web_456",
        name: "my-api / web-server"
      });
    });

    it("detects local linkage via .railway/config.json", async () => {
      const railwayDir = path.join(tmpDir, ".railway");
      fs.mkdirSync(railwayDir, { recursive: true });
      fs.writeFileSync(
        path.join(railwayDir, "config.json"),
        JSON.stringify(
          {
            schemaVersion: "1.0",
            projectId: "prj_saved_1",
            serviceId: "svc_saved_2",
            environmentId: "env_saved_3",
            linkedAt: 123456789
          },
          null,
          2
        )
      );

      const local = inspectLocalRailwayProject(tmpDir);
      expect(local).not.toBeNull();
      expect(local?.projectId).toBe("prj_saved_1");
      expect(local?.serviceId).toBe("svc_saved_2");
    });
  });

  describe("4. Local File Planning (.railway/config.json)", () => {
    it("plans local .railway/config.json creation with classification local-linkage", async () => {
      const actions = await adapter.planLocalFiles(getPlanInput(), context);
      expect(actions).toHaveLength(1);
      expect(actions[0]!.relativePath).toBe(".railway/config.json");
      expect(actions[0]!.operation).toBe("create");
      expect(actions[0]!.classification).toBe("local-linkage");
      expect(actions[0]!.description).toContain("Create local Railway linkage");
    });

    it("prevents silent overwrite if .railway/config.json exists for a different project without authorization", async () => {
      const railwayDir = path.join(tmpDir, ".railway");
      fs.mkdirSync(railwayDir, { recursive: true });
      fs.writeFileSync(
        path.join(railwayDir, "config.json"),
        JSON.stringify({ schemaVersion: "1.0", projectId: "prj_old", serviceId: "svc_old", environmentId: "env_old" })
      );

      const customInput = getPlanInput({ "railway:project-id": "prj_new" });
      await expect(adapter.planLocalFiles(customInput, context)).rejects.toThrow(LaunchFlowError);
    });

    it("plans modify when .railway/config.json overwrite is explicitly authorized", async () => {
      const railwayDir = path.join(tmpDir, ".railway");
      fs.mkdirSync(railwayDir, { recursive: true });
      fs.writeFileSync(
        path.join(railwayDir, "config.json"),
        JSON.stringify({ schemaVersion: "1.0", projectId: "prj_old", serviceId: "svc_old", environmentId: "env_old" })
      );

      const customInput = getPlanInput({
        "railway:project-id": "prj_new",
        "railway:authorize-relink": "true"
      });

      const actions = await adapter.planLocalFiles(customInput, context);
      expect(actions).toHaveLength(1);
      expect(actions[0]!.operation).toBe("modify");
      expect(actions[0]!.classification).toBe("local-linkage");
    });
  });

  describe("5. Remote Mutation Planning (Project, Service & Backend Config)", () => {
    it("plans create-hosting-project, create-backend-service and update-backend-config for new project", async () => {
      const mutations = await adapter.planRemoteMutations(getPlanInput(), context);
      expect(mutations.length).toBeGreaterThanOrEqual(3);

      const createProj = mutations.find((m) => m.operationKind === "create-hosting-project");
      expect(createProj).toBeDefined();
      expect(createProj?.targetResourceId).toContain("railway:project:");

      const createSvc = mutations.find((m) => m.operationKind === "create-backend-service");
      expect(createSvc).toBeDefined();

      const updateCfg = mutations.find((m) => m.operationKind === "update-backend-config");
      expect(updateCfg).toBeDefined();
      expect(updateCfg?.description).toContain("start=\"pnpm start\"");
      expect(updateCfg?.description).toContain("build=\"pnpm build\"");
    });

    it("plans connect-backend-service when an existing service is specified", async () => {
      const existingProject: RailwayProjectWithDetails = {
        id: "prj_existing",
        name: "my-existing-app",
        services: [{ id: "svc_existing", name: "existing-svc" }],
        environments: [{ id: "env_existing", name: "production" }]
      };
      mockClient.projects.set(existingProject.id, existingProject);

      const customInput = getPlanInput({
        "railway:project-id": "prj_existing",
        "railway:service-id": "svc_existing"
      });

      const mutations = await adapter.planRemoteMutations(customInput, context);
      const connectSvc = mutations.find((m) => m.operationKind === "connect-backend-service");
      expect(connectSvc).toBeDefined();
      expect(connectSvc?.targetResourceId).toBe("railway:service:prj_existing/svc_existing");

      const createProj = mutations.find((m) => m.operationKind === "create-hosting-project");
      expect(createProj).toBeUndefined();
    });
  });

  describe("6. Environment Variable Planning & Quad-Bound Protection", () => {
    it("throws PUBLIC_SECRET_UNCONFIRMED for sensitive variable prefixed with public naming without exact confirmation", async () => {
      const customAnalysis = {
        ...analysis,
        environment: {
          variables: [
            {
              name: "NEXT_PUBLIC_DATABASE_PASSWORD",
              sensitive: true
            }
          ]
        }
      };

      const customContext = {
        ...context,
        analysis: customAnalysis
      } as unknown as SetupContext;

      const planInput = getPlanInput({
        "railway:project-id": "prj_1",
        "railway:service-id": "svc_1"
      });

      await expect(adapter.planRemoteMutations(planInput, customContext)).rejects.toThrow(
        /PUBLIC_SECRET_UNCONFIRMED/
      );
    });

    it("succeeds when public-prefixed sensitive variable is explicitly confirmed in parameters", async () => {
      const customAnalysis = {
        ...analysis,
        environment: {
          variables: [
            {
              name: "NEXT_PUBLIC_DATABASE_PASSWORD",
              sensitive: true
            }
          ]
        }
      };

      const customContext = {
        ...context,
        analysis: customAnalysis
      } as unknown as SetupContext;

      const planInput = getPlanInput({
        "railway:project-id": "prj_1",
        "railway:service-id": "svc_1",
        "allow-public-secret:NEXT_PUBLIC_DATABASE_PASSWORD:production": "true"
      });

      const mutations = await adapter.planRemoteMutations(planInput, customContext);
      const addEnv = mutations.find((m) => m.operationKind === "add-env-var");
      expect(addEnv).toBeDefined();
      expect(addEnv?.targetResourceId).toContain("NEXT_PUBLIC_DATABASE_PASSWORD");
    });

    it("quad-bound isEnvReplacementExplicitlyAuthorized strictly validates project, service, var, and env", () => {
      const config = {
        "allow-env-replacement:prj_1:svc_1:env_prod:API_KEY:production": "true"
      };

      expect(
        isEnvReplacementExplicitlyAuthorized("prj_1", "svc_1", "env_prod", "API_KEY", "production", config)
      ).toBe(true);

      // Mismatched project
      expect(
        isEnvReplacementExplicitlyAuthorized("prj_2", "svc_1", "env_prod", "API_KEY", "production", config)
      ).toBe(false);

      // Mismatched service
      expect(
        isEnvReplacementExplicitlyAuthorized("prj_1", "svc_2", "env_prod", "API_KEY", "production", config)
      ).toBe(false);

      // Mismatched envId
      expect(
        isEnvReplacementExplicitlyAuthorized("prj_1", "svc_1", "env_staging", "API_KEY", "production", config)
      ).toBe(false);

      // Mismatched var
      expect(
        isEnvReplacementExplicitlyAuthorized("prj_1", "svc_1", "env_prod", "OTHER_KEY", "production", config)
      ).toBe(false);

      // Mismatched target
      expect(
        isEnvReplacementExplicitlyAuthorized("prj_1", "svc_1", "env_prod", "API_KEY", "preview", config)
      ).toBe(false);
    });

    it("requires ephemeral secret requirements for sensitive env vars", () => {
      const planInput = getPlanInput({
        "require-secret:STRIPE_SECRET_KEY": "true"
      });

      const secrets = adapter.getSecretRequirements(planInput);
      expect(secrets.length).toBeGreaterThanOrEqual(2); // RAILWAY_TOKEN + STRIPE_SECRET_KEY
      const stripeSecret = secrets.find((s) => s.key === "STRIPE_SECRET_KEY");
      expect(stripeSecret).toBeDefined();
      expect(stripeSecret?.requiredFor).toBe("hosting-env-var");
    });
  });

  describe("7. Capability-Bound Remote Mutation Execution", () => {
    it("rejects execution when capability providerId does not match railway", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "mut_create_proj",
        providerId: "railway",
        operationKind: "create-hosting-project",
        targetResourceId: "railway:project:my-app",
        description: "Create project",
        isDestructive: false
      };

      const cap = createCapability(mutation, tmpDir, { providerId: "vercel" });
      await expect(adapter.executeApprovedMutation(mutation, cap, null, context)).rejects.toThrow(
        /CAPABILITY_PROVIDER_MISMATCH/
      );
    });

    it("rejects execution when capability operationKind does not match mutation", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "mut_create_proj",
        providerId: "railway",
        operationKind: "create-hosting-project",
        targetResourceId: "railway:project:my-app",
        description: "Create project",
        isDestructive: false
      };

      const cap = createCapability(mutation, tmpDir, { operationKind: "delete-env-var" });
      await expect(adapter.executeApprovedMutation(mutation, cap, null, context)).rejects.toThrow(
        /CAPABILITY_OPERATION_MISMATCH/
      );
    });

    it("rejects execution when capability targetResourceId does not match mutation", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "mut_create_proj",
        providerId: "railway",
        operationKind: "create-hosting-project",
        targetResourceId: "railway:project:my-app",
        description: "Create project",
        isDestructive: false
      };

      const cap = createCapability(mutation, tmpDir, { targetResourceId: "railway:project:other-app" });
      await expect(adapter.executeApprovedMutation(mutation, cap, null, context)).rejects.toThrow(
        /CAPABILITY_RESOURCE_MISMATCH/
      );
    });

    it("rejects execution when capability projectRoot does not match context root", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "mut_create_proj",
        providerId: "railway",
        operationKind: "create-hosting-project",
        targetResourceId: "railway:project:my-app",
        description: "Create project",
        isDestructive: false
      };

      const cap = createCapability(mutation, path.join(tmpDir, "other"));
      await expect(adapter.executeApprovedMutation(mutation, cap, null, context)).rejects.toThrow(
        /CAPABILITY_ROOT_MISMATCH/
      );
    });

    it("rejects cross-project capability attempt", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "mut_cfg_alpha",
        providerId: "railway",
        operationKind: "update-backend-config",
        targetResourceId: "railway:config:prj_alpha/env_prod/svc_web",
        description: "Update config",
        isDestructive: false
      };

      const cap = createCapability(mutation, tmpDir, {
        targetResourceId: "railway:config:prj_beta/env_prod/svc_web"
      });
      await expect(adapter.executeApprovedMutation(mutation, cap, null, context)).rejects.toThrow(
        /CAPABILITY_RESOURCE_MISMATCH/
      );
    });

    it("rejects cross-service capability attempt", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "mut_cfg_web",
        providerId: "railway",
        operationKind: "update-backend-config",
        targetResourceId: "railway:config:prj_alpha/env_prod/svc_web",
        description: "Update config",
        isDestructive: false
      };

      const cap = createCapability(mutation, tmpDir, {
        targetResourceId: "railway:config:prj_alpha/env_prod/svc_worker"
      });
      await expect(adapter.executeApprovedMutation(mutation, cap, null, context)).rejects.toThrow(
        /CAPABILITY_RESOURCE_MISMATCH/
      );
    });

    it("rejects cross-environment capability attempt via targetResourceId mismatch", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "mut_cfg_prod",
        providerId: "railway",
        operationKind: "update-backend-config",
        targetResourceId: "railway:config:prj_alpha/env_prod/svc_web",
        description: "Update config",
        isDestructive: false
      };

      const cap = createCapability(mutation, tmpDir, {
        targetResourceId: "railway:config:prj_alpha/env_staging/svc_web"
      });
      await expect(adapter.executeApprovedMutation(mutation, cap, null, context)).rejects.toThrow(
        /CAPABILITY_RESOURCE_MISMATCH/
      );
    });

    it("rejects cross-environment capability attempt: preview capability cannot authorize production mutation", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "mut_add_env_prod",
        providerId: "railway",
        operationKind: "add-env-var",
        targetResourceId: "railway:env:prj_alpha/production/svc_web/API_KEY",
        description: "Add API_KEY to production",
        isDestructive: false
      };

      const cap = createCapability(mutation, tmpDir, {
        targetEnvironment: "preview"
      });
      await expect(
        adapter.executeApprovedMutation(mutation, cap, "dummy_secret", context)
      ).rejects.toThrow(/CAPABILITY_ENVIRONMENT_MISMATCH/);
    });

    it("rejects cross-environment capability attempt: production capability cannot authorize preview mutation", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "mut_add_env_prev",
        providerId: "railway",
        operationKind: "add-env-var",
        targetResourceId: "railway:env:prj_alpha/preview/svc_web/API_KEY",
        description: "Add API_KEY to preview",
        isDestructive: false
      };

      const cap = createCapability(mutation, tmpDir, {
        targetEnvironment: "production"
      });
      await expect(
        adapter.executeApprovedMutation(mutation, cap, "dummy_secret", context)
      ).rejects.toThrow(/CAPABILITY_ENVIRONMENT_MISMATCH/);
    });

    it("executes create-hosting-project with valid capability", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "mut_create_proj",
        providerId: "railway",
        operationKind: "create-hosting-project",
        targetResourceId: "railway:project:my-service",
        description: "Create project",
        isDestructive: false
      };

      const cap = createCapability(mutation, tmpDir);
      const res = await adapter.executeApprovedMutation(mutation, cap, null, context);
      expect(res.success).toBe(true);
      expect(res.reconciliationNeeded).toBe(false);
      expect(res.resourceId).toMatch(/^prj_my-service_/);
    });

    it("executes create-backend-service with valid capability", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "mut_create_svc",
        providerId: "railway",
        operationKind: "create-backend-service",
        targetResourceId: "railway:service:prj_123/web",
        description: "Create service",
        isDestructive: false
      };

      const cap = createCapability(mutation, tmpDir);
      const res = await adapter.executeApprovedMutation(mutation, cap, null, context);
      expect(res.success).toBe(true);
      expect(res.resourceId).toMatch(/^svc_web_/);
    });

    it("executes update-backend-config with valid capability", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "mut_update_cfg",
        providerId: "railway",
        operationKind: "update-backend-config",
        targetResourceId: "railway:config:prj_123/env_prod/svc_456",
        description: "Update backend build & start config",
        isDestructive: false
      };

      const cap = createCapability(mutation, tmpDir);
      const res = await adapter.executeApprovedMutation(mutation, cap, null, context);
      expect(res.success).toBe(true);
      expect(mockClient.calls.some((c) => c.method === "updateServiceInstance")).toBe(true);
    });

    it("executes add-env-var using ephemeral secret without leaking plaintext into logs", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "mut_add_env",
        providerId: "railway",
        operationKind: "add-env-var",
        targetResourceId: "railway:env:prj_123/env_prod/svc_456/DB_PASSWORD",
        description: "Add DB_PASSWORD",
        isDestructive: false
      };

      const cap = createCapability(mutation, tmpDir);
      const res = await adapter.executeApprovedMutation(
        mutation,
        cap,
        "super_secret_db_pass_987",
        context
      );
      expect(res.success).toBe(true);

      // Verify the secret was stored in the client
      const secret = mockClient.secretStore.get("prj_123:env_prod:svc_456:DB_PASSWORD");
      expect(secret).toBe("super_secret_db_pass_987");

      // Verify the result itself does NOT leak the secret
      expect(JSON.stringify(res)).not.toContain("super_secret_db_pass_987");
    });

    it("executes delete-env-var with valid capability", async () => {
      // Pre-populate variable
      mockClient.variables.set("prj_123:env_prod:svc_456", [
        { key: "OLD_KEY", targets: ["production"], type: "plain", updatedAt: 123 }
      ]);

      const mutation: PlannedRemoteMutation = {
        id: "mut_del_env",
        providerId: "railway",
        operationKind: "delete-env-var",
        targetResourceId: "railway:env:prj_123/env_prod/svc_456/OLD_KEY",
        description: "Delete OLD_KEY",
        isDestructive: true
      };

      const cap = createCapability(mutation, tmpDir);
      const res = await adapter.executeApprovedMutation(mutation, cap, null, context);
      expect(res.success).toBe(true);
      expect(mockClient.variables.get("prj_123:env_prod:svc_456")).toHaveLength(0);
    });
  });

  describe("8. Post-Transmission Timeout & Uncertain-State Reconciliation", () => {
    it("preserves UNCERTAIN_REMOTE_STATE (reconciliationNeeded: true) when project creation times out post-transmission", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "mut_create_proj",
        providerId: "railway",
        operationKind: "create-hosting-project",
        targetResourceId: "railway:project:timeout-proj",
        description: "Create project",
        isDestructive: false
      };

      // Simulate network timeout during mutation
      mockClient.failOnNextMutation = new Error("Network timeout after 15000ms");

      const cap = createCapability(mutation, tmpDir);
      const res = await adapter.executeApprovedMutation(mutation, cap, null, context);

      expect(res.success).toBe(false);
      expect(res.reconciliationNeeded).toBe(true);
      expect(res.error).toContain("timed out post-transmission");

      // Reconcile uncertain state
      const recon = await adapter.reconcileUncertainState(mutation, context);
      expect(recon.success).toBe(false);
      expect(recon.reconciliationNeeded).toBe(true);
      expect(recon.error).toContain("Human verification is required");
    });

    it("preserves UNCERTAIN_REMOTE_STATE on update-backend-config post-timeout", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "mut_update_cfg",
        providerId: "railway",
        operationKind: "update-backend-config",
        targetResourceId: "railway:config:prj_123/env_prod/svc_456",
        description: "Update backend build & start config",
        isDestructive: false
      };

      mockClient.failOnNextMutation = new Error("Socket connection timed out");

      const cap = createCapability(mutation, tmpDir);
      const res = await adapter.executeApprovedMutation(mutation, cap, null, context);

      expect(res.success).toBe(false);
      expect(res.reconciliationNeeded).toBe(true);

      const recon = await adapter.reconcileUncertainState(mutation, context);
      expect(recon.success).toBe(false);
      expect(recon.reconciliationNeeded).toBe(true);
      expect(recon.error).toContain("Railway service configuration");
    });

    it("preserves UNCERTAIN_REMOTE_STATE on delete-env-var post-timeout", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "mut_del_env",
        providerId: "railway",
        operationKind: "delete-env-var",
        targetResourceId: "railway:env:prj_123/env_prod/svc_456/KEY",
        description: "Delete KEY",
        isDestructive: true
      };

      mockClient.failOnNextMutation = new Error("AbortError: operation timed out");

      const cap = createCapability(mutation, tmpDir);
      const res = await adapter.executeApprovedMutation(mutation, cap, null, context);

      expect(res.success).toBe(false);
      expect(res.reconciliationNeeded).toBe(true);
      expect(res.error).toContain("timed out post-transmission");
    });

    it("pre-transmission failure (e.g. invalid capability) throws before transmission", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "mut_create_proj",
        providerId: "railway",
        operationKind: "create-hosting-project",
        targetResourceId: "railway:project:proj",
        description: "Create project",
        isDestructive: false
      };

      const invalidCap = createCapability(mutation, tmpDir, { providerId: "render" });
      await expect(adapter.executeApprovedMutation(mutation, invalidCap, null, context)).rejects.toThrow(
        /CAPABILITY_PROVIDER_MISMATCH/
      );
    });
  });

  describe("9. Linkage Verification & Safe Local Unlinking", () => {
    it("verifies linkage against remote project when local config.json exists", async () => {
      const testProject: RailwayProjectWithDetails = {
        id: "prj_linked_1",
        name: "linked-project",
        services: [{ id: "svc_linked_2", name: "web" }],
        environments: [{ id: "env_linked_3", name: "production" }]
      };
      mockClient.projects.set(testProject.id, testProject);

      const railwayDir = path.join(tmpDir, ".railway");
      fs.mkdirSync(railwayDir, { recursive: true });
      fs.writeFileSync(
        path.join(railwayDir, "config.json"),
        JSON.stringify({
          schemaVersion: "1.0",
          projectId: "prj_linked_1",
          serviceId: "svc_linked_2",
          environmentId: "env_linked_3"
        })
      );

      const result = await adapter.verifyLinkage(context);
      expect(result.verified).toBe(true);
      expect(result.diagnostics.some((d) => d.includes("prj_linked_1"))).toBe(true);
    });

    it("reports verified: false when local config.json references a remote project that does not exist", async () => {
      const railwayDir = path.join(tmpDir, ".railway");
      fs.mkdirSync(railwayDir, { recursive: true });
      fs.writeFileSync(
        path.join(railwayDir, "config.json"),
        JSON.stringify({
          schemaVersion: "1.0",
          projectId: "prj_gone",
          serviceId: "svc_gone",
          environmentId: "env_gone"
        })
      );

      const result = await adapter.verifyLinkage(context);
      expect(result.verified).toBe(false);
      expect(result.diagnostics.some((d) => d.includes("not found"))).toBe(true);
    });

    it("safely unlinks local repository by removing .railway/config.json with valid capability", async () => {
      const railwayDir = path.join(tmpDir, ".railway");
      fs.mkdirSync(railwayDir, { recursive: true });
      const configPath = path.join(railwayDir, "config.json");
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          schemaVersion: "1.0",
          projectId: "prj_unlinking",
          serviceId: "svc_unlinking",
          environmentId: "env_unlinking"
        })
      );

      const unlinkCap: AuthorizedUnlinkCapability = {
        providerId: "railway",
        canonicalProjectRoot: tmpDir,
        targetLocalFiles: [configPath],
        sessionNonce: "nonce_unlink_1"
      };

      const res = await adapter.unlinkRemote(unlinkCap, context);
      expect(res.unlinked).toBe(true);
      expect(fs.existsSync(configPath)).toBe(false);
    });

    it("rejects unlinkRemote when capability providerId is mismatched", async () => {
      const unlinkCap: AuthorizedUnlinkCapability = {
        providerId: "render",
        canonicalProjectRoot: tmpDir,
        targetLocalFiles: [],
        sessionNonce: "nonce_unlink_1"
      };

      await expect(adapter.unlinkRemote(unlinkCap, context)).rejects.toThrow(/CAPABILITY_PROVIDER_MISMATCH/);
    });
  });

  describe("10. RailwayGraphQLClient Security, Timeouts & Redaction", () => {
    it("redacts auth token from error messages", async () => {
      const client = new RailwayGraphQLClient({
        token: "sensitive_secret_token_12345",
        baseUrl: "http://127.0.0.1:9999" // Non-existent local port to trigger fast connection refused
      });

      try {
        await client.getMe();
        expect.unreachable("Expected network request to fail");
      } catch (err: unknown) {
        expect(err).toBeInstanceOf(LaunchFlowError);
        const lfe = err as LaunchFlowError;
        expect(lfe.message).not.toContain("sensitive_secret_token_12345");
        expect(JSON.stringify(lfe)).not.toContain("sensitive_secret_token_12345");
      }
    });

    it("never returns raw secret values from listVariables", async () => {
      // Direct client usage with mock
      mockClient.variables.set("prj_test:env_prod:svc_web", [
        { key: "API_SECRET", targets: ["production"], type: "encrypted", updatedAt: 123 }
      ]);
      mockClient.secretStore.set("prj_test:env_prod:svc_web:API_SECRET", "super_secret_value");

      const vars = await mockClient.listVariables("prj_test", "env_prod", "svc_web");
      expect(vars).toHaveLength(1);
      expect(vars[0]?.key).toBe("API_SECRET");
      expect(JSON.stringify(vars)).not.toContain("super_secret_value");
    });
  });
});
