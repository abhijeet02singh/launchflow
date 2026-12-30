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
  RenderRestClient,
  RenderSetupAdapter,
  inspectLocalRenderService,
  isEnvReplacementExplicitlyAuthorized,
  type RenderCreateServiceInput,
  type RenderDeleteEnvVarInput,
  type RenderOwner,
  type RenderService,
  type RenderSetupClientInterface,
  type RenderUpdateServiceInput,
  type RenderUpsertEnvVarInput
} from "../packages/render-adapter/src/index.js";

class MockRenderClient implements RenderSetupClientInterface {
  public apiKey = "rnd_mock_api_key_secret_98765";

  public owners: RenderOwner[] = [
    {
      id: "tea-mock-team-1",
      name: "LaunchFlow Team",
      email: "team@launchflow.dev",
      type: "team"
    }
  ];

  public services: Map<string, RenderService> = new Map();
  public envVars: Map<string, SanitizedHostingEnvVarMetadata[]> = new Map();
  public secretStore: Map<string, string> = new Map();

  public calls: Array<{ method: string; args: unknown[] }> = [];

  public failOnNextMutation: Error | null = null;
  public failOnNextQuery: Error | null = null;

  public async getOwners(): Promise<readonly RenderOwner[]> {
    this.calls.push({ method: "getOwners", args: [] });
    if (this.failOnNextQuery) {
      const err = this.failOnNextQuery;
      this.failOnNextQuery = null;
      throw err;
    }
    return this.owners;
  }

  public async listServices(options?: {
    readonly limit?: number | undefined;
    readonly cursor?: string | undefined;
    readonly ownerId?: string | undefined;
  }): Promise<readonly RenderService[]> {
    this.calls.push({ method: "listServices", args: [options] });
    if (this.failOnNextQuery) {
      const err = this.failOnNextQuery;
      this.failOnNextQuery = null;
      throw err;
    }
    const all = Array.from(this.services.values());
    if (options?.ownerId) {
      return all.filter((s) => s.ownerId === options.ownerId);
    }
    return all;
  }

  public async getService(serviceId: string): Promise<RenderService | null> {
    this.calls.push({ method: "getService", args: [serviceId] });
    if (this.failOnNextQuery) {
      const err = this.failOnNextQuery;
      this.failOnNextQuery = null;
      throw err;
    }
    return this.services.get(serviceId) ?? null;
  }

  public async createService(input: RenderCreateServiceInput): Promise<RenderService> {
    this.calls.push({ method: "createService", args: [input] });
    if (this.failOnNextMutation) {
      const err = this.failOnNextMutation;
      this.failOnNextMutation = null;
      throw err;
    }

    const serviceId = `srv-${Math.random().toString(36).substring(2, 10)}`;
    const created: RenderService = {
      id: serviceId,
      name: input.name,
      ownerId: input.ownerId,
      type: input.type || "web_service",
      repo: input.repo,
      branch: input.branch,
      rootDir: input.rootDir,
      autoDeploy: input.autoDeploy,
      serviceDetails: {
        plan: input.serviceDetails?.plan ?? "free",
        env: input.serviceDetails?.env ?? "node",
        buildCommand: input.serviceDetails?.buildCommand,
        startCommand: input.serviceDetails?.startCommand,
        healthCheckPath: input.serviceDetails?.healthCheckPath
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    this.services.set(serviceId, created);
    return created;
  }

  public async updateService(serviceId: string, input: RenderUpdateServiceInput): Promise<RenderService> {
    this.calls.push({ method: "updateService", args: [serviceId, input] });
    if (this.failOnNextMutation) {
      const err = this.failOnNextMutation;
      this.failOnNextMutation = null;
      throw err;
    }

    const existing = this.services.get(serviceId);
    if (!existing) {
      throw new LaunchFlowError(`Service "${serviceId}" not found.`, "RENDER_NOT_FOUND");
    }

    const updated: RenderService = {
      ...existing,
      name: input.name ?? existing.name,
      branch: input.branch ?? existing.branch,
      rootDir: input.rootDir ?? existing.rootDir,
      autoDeploy: input.autoDeploy ?? existing.autoDeploy,
      serviceDetails: {
        ...existing.serviceDetails,
        ...input.serviceDetails
      },
      updatedAt: new Date().toISOString()
    };

    this.services.set(serviceId, updated);
    return updated;
  }

  public async listEnvVars(serviceId: string): Promise<readonly SanitizedHostingEnvVarMetadata[]> {
    this.calls.push({ method: "listEnvVars", args: [serviceId] });
    if (this.failOnNextQuery) {
      const err = this.failOnNextQuery;
      this.failOnNextQuery = null;
      throw err;
    }
    return this.envVars.get(serviceId) ?? [];
  }

  public async upsertEnvVar(input: RenderUpsertEnvVarInput): Promise<boolean> {
    this.calls.push({ method: "upsertEnvVar", args: [input] });
    if (this.failOnNextMutation) {
      const err = this.failOnNextMutation;
      this.failOnNextMutation = null;
      throw err;
    }

    this.secretStore.set(`${input.serviceId}:${input.key}`, input.value);
    const existingList = this.envVars.get(input.serviceId) ?? [];
    const filtered = existingList.filter((v) => v.key !== input.key);
    filtered.push({
      id: `render:${input.serviceId}:${input.key}`,
      key: input.key,
      targets: ["production"],
      type: "secret"
    });
    this.envVars.set(input.serviceId, filtered);
    return true;
  }

  public async deleteEnvVar(input: RenderDeleteEnvVarInput): Promise<boolean> {
    this.calls.push({ method: "deleteEnvVar", args: [input] });
    if (this.failOnNextMutation) {
      const err = this.failOnNextMutation;
      this.failOnNextMutation = null;
      throw err;
    }

    this.secretStore.delete(`${input.serviceId}:${input.key}`);
    const existingList = this.envVars.get(input.serviceId) ?? [];
    this.envVars.set(
      input.serviceId,
      existingList.filter((v) => v.key !== input.key)
    );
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
        build: "tsc",
        start: "node dist/server.js"
      },
      dependencies: {
        express: "^4.19.0"
      },
      devDependencies: {
        typescript: "^5.4.0"
      }
    },
    environment: {
      variables: [
        { name: "DATABASE_URL", sensitive: true },
        { name: "PORT", sensitive: false }
      ]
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

describe("LaunchFlow Milestone 2.4C — Render Backend Hosting Setup Adapter", () => {
  let tmpDir: string;
  let mockClient: MockRenderClient;
  let adapter: RenderSetupAdapter;
  let dummyContext: SetupContext;
  let sampleAnalysis: ProjectAnalysis;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-render-test-"));
    mockClient = new MockRenderClient();
    adapter = new RenderSetupAdapter({ client: mockClient });

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({
        name: "test-app",
        scripts: {
          build: "tsc",
          start: "node dist/server.js"
        },
        dependencies: {
          express: "^4.19.0"
        }
      })
    );

    dummyContext = {
      canonicalProjectRoot: tmpDir,
      dryRun: false,
      timeoutMs: 10000
    };

    sampleAnalysis = createDummyAnalysis(tmpDir);

    delete process.env["RENDER_API_KEY"];
    delete process.env["RENDER_OWNER_ID"];
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  // ==========================================================================
  // Suite 1: Contract & Capabilities
  // ==========================================================================
  describe("Suite 1: Contract & Capabilities", () => {
    it("satisfies the universal SetupProviderAdapter contract", () => {
      expect(isSetupProviderAdapter(adapter)).toBe(true);
      expect(adapter.id).toBe("render");
      expect(adapter.displayName).toBe("Render");
      expect(adapter.category).toBe("backend-hosting");
      expect(adapter.capabilities.supportsReadOnlyDiscovery).toBe(true);
      expect(adapter.capabilities.supportsLocalConfigGen).toBe(true);
      expect(adapter.capabilities.supportsLocalLinkageFile).toBe(true);
      expect(adapter.capabilities.supportsRemoteResourceCreation).toBe(true);
      expect(adapter.capabilities.supportsRemoteSecretProvisioning).toBe(true);
      expect(adapter.capabilities.supportsRemoteUnlink).toBe(true);
    });
  });

  // ==========================================================================
  // Suite 2: Render REST Client (Mocked Fetch)
  // ==========================================================================
  describe("Suite 2: Render REST Client", () => {
    it("sends Authorization Bearer header with RENDER_API_KEY", async () => {
      let capturedHeaders: HeadersInit | undefined;
      const customFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        capturedHeaders = init?.headers;
        return new Response(JSON.stringify([{ owner: { id: "own-123", name: "User", email: "u@test.com", type: "user" } }]), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      };

      const client = new RenderRestClient({
        apiKey: "test-secret-key-123",
        fetchFn: customFetch as typeof fetch
      });

      const owners = await client.getOwners();
      expect(owners.length).toBe(1);
      expect(capturedHeaders).toBeDefined();
      expect((capturedHeaders as Record<string, string>)["Authorization"]).toBe("Bearer test-secret-key-123");
    });

    it("parses owner wrappers from GET /v1/owners", async () => {
      const customFetch = async (): Promise<Response> => {
        return new Response(
          JSON.stringify([
            { owner: { id: "tea-1", name: "Team A", email: "a@team.com", type: "team" } },
            { owner: { id: "own-2", name: "User B", email: "b@user.com", type: "user" } }
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      const client = new RenderRestClient({
        apiKey: "key",
        fetchFn: customFetch as typeof fetch
      });

      const owners = await client.getOwners();
      expect(owners.length).toBe(2);
      expect(owners[0]!.id).toBe("tea-1");
      expect(owners[1]!.type).toBe("user");
    });

    it("fetches services with pagination and ownerId filters", async () => {
      let capturedUrl = "";
      const customFetch = async (input: RequestInfo | URL): Promise<Response> => {
        capturedUrl = String(input);
        return new Response(
          JSON.stringify([
            {
              service: {
                id: "srv-1",
                name: "api-service",
                ownerId: "tea-1",
                type: "web_service"
              }
            }
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      const client = new RenderRestClient({
        apiKey: "key",
        fetchFn: customFetch as typeof fetch
      });

      const services = await client.listServices({ ownerId: "tea-1", limit: 50 });
      expect(services.length).toBe(1);
      expect(capturedUrl).toContain("ownerId=tea-1");
      expect(capturedUrl).toContain("limit=50");
    });

    it("returns null when service is not found (404)", async () => {
      const customFetch = async (): Promise<Response> => {
        return new Response("Not Found", { status: 404 });
      };

      const client = new RenderRestClient({
        apiKey: "key",
        fetchFn: customFetch as typeof fetch
      });

      const service = await client.getService("srv-nonexistent");
      expect(service).toBeNull();
    });

    it("blocks service creation if plan is missing in client input", async () => {
      const client = new RenderRestClient({
        apiKey: "key",
        fetchFn: (async () => new Response("")) as typeof fetch
      });

      await expect(
        client.createService({
          type: "web_service",
          name: "new-service",
          ownerId: "tea-1"
        })
      ).rejects.toThrow(/PLAN_SELECTION_REQUIRED/);
    });

    it("succeeds with explicit plan selection on service creation", async () => {
      let capturedBody: string | undefined;
      const customFetch = async (_url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        capturedBody = String(init?.body);
        return new Response(
          JSON.stringify({
            service: {
              id: "srv-created",
              name: "new-service",
              ownerId: "tea-1",
              type: "web_service"
            }
          }),
          { status: 201, headers: { "Content-Type": "application/json" } }
        );
      };

      const client = new RenderRestClient({
        apiKey: "key",
        fetchFn: customFetch as typeof fetch
      });

      const created = await client.createService({
        type: "web_service",
        name: "new-service",
        ownerId: "tea-1",
        serviceDetails: {
          plan: "free"
        }
      });

      expect(created.id).toBe("srv-created");
      expect(capturedBody).toBeDefined();
      const parsed = JSON.parse(capturedBody!);
      expect(parsed.serviceDetails.plan).toBe("free");
    });

    it("strips plaintext values immediately in listEnvVars", async () => {
      const customFetch = async (): Promise<Response> => {
        return new Response(
          JSON.stringify([
            { envVar: { key: "DATABASE_URL", value: "postgres://secret:password@db.render.com/db" } },
            { envVar: { key: "PORT", value: "3000" } }
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      const client = new RenderRestClient({
        apiKey: "key",
        fetchFn: customFetch as typeof fetch
      });

      const vars = await client.listEnvVars("srv-123");
      expect(vars.length).toBe(2);
      expect(vars.map((v) => v.key)).toEqual(["DATABASE_URL", "PORT"]);
      // Value must not exist on SanitizedHostingEnvVarMetadata
      for (const v of vars) {
        expect((v as unknown as { value?: string }).value).toBeUndefined();
      }
    });

    it("uses per-key PUT for environment variable upsert", async () => {
      let capturedMethod = "";
      let capturedUrl = "";
      let capturedBody = "";

      const customFetch = async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        capturedMethod = init?.method ?? "";
        capturedUrl = String(url);
        capturedBody = String(init?.body);
        return new Response(JSON.stringify({ envVar: { key: "API_KEY", value: "val" } }), { status: 200 });
      };

      const client = new RenderRestClient({
        apiKey: "key",
        fetchFn: customFetch as typeof fetch
      });

      const res = await client.upsertEnvVar({
        serviceId: "srv-123",
        key: "API_KEY",
        value: "super_secret_val"
      });

      expect(res).toBe(true);
      expect(capturedMethod).toBe("PUT");
      expect(capturedUrl).toContain("/v1/services/srv-123/env-vars/API_KEY");
      expect(JSON.parse(capturedBody)).toEqual({ value: "super_secret_val" });
    });

    it("uses per-key DELETE for environment variable deletion", async () => {
      let capturedMethod = "";
      let capturedUrl = "";

      const customFetch = async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        capturedMethod = init?.method ?? "";
        capturedUrl = String(url);
        return new Response(null, { status: 204 });
      };

      const client = new RenderRestClient({
        apiKey: "key",
        fetchFn: customFetch as typeof fetch
      });

      const res = await client.deleteEnvVar({
        serviceId: "srv-123",
        key: "OLD_KEY"
      });

      expect(res).toBe(true);
      expect(capturedMethod).toBe("DELETE");
      expect(capturedUrl).toContain("/v1/services/srv-123/env-vars/OLD_KEY");
    });

    it("executes STRICTLY 0 retries on mutation operations", async () => {
      let callCount = 0;
      const customFetch = async (): Promise<Response> => {
        callCount++;
        return new Response("Internal Server Error", { status: 500 });
      };

      const client = new RenderRestClient({
        apiKey: "key",
        fetchFn: customFetch as typeof fetch
      });

      await expect(
        client.createService({
          type: "web_service",
          name: "fail-svc",
          ownerId: "own-1",
          serviceDetails: {
            plan: "free"
          }
        })
      ).rejects.toThrow();

      // Invariant: Mutations MUST NOT be retried automatically
      expect(callCount).toBe(1);
    });

    it("redacts API key from network errors", async () => {
      const customFetch = async (): Promise<Response> => {
        throw new Error("Failed to connect to api.render.com with key super_secret_render_key_abc");
      };

      const client = new RenderRestClient({
        apiKey: "super_secret_render_key_abc",
        fetchFn: customFetch as typeof fetch
      });

      await expect(client.getOwners()).rejects.toThrowError(/\[REDACTED_RENDER_KEY\]/);
      await expect(client.getOwners()).rejects.not.toThrowError(/super_secret_render_key_abc/);
    });
  });

  // ==========================================================================
  // Suite 3: Prerequisites Verification
  // ==========================================================================
  describe("Suite 3: Prerequisites Verification", () => {
    it("fails when RENDER_API_KEY is not provided", async () => {
      const adapterWithoutKey = new RenderSetupAdapter();
      const status = await adapterWithoutKey.checkPrerequisites(dummyContext);
      expect(status.ready).toBe(false);
      expect(status.missingPrerequisites[0]).toContain("RENDER_API_KEY");
    });

    it("succeeds with account identity when single owner is discovered", async () => {
      const status = await adapter.checkPrerequisites(dummyContext);
      expect(status.ready).toBe(true);
      expect(status.authenticated).toBe(true);
      expect(status.accountIdentity).toContain("LaunchFlow Team");
    });

    it("flags ambiguity when multiple owners exist without explicit RENDER_OWNER_ID", async () => {
      mockClient.owners = [
        { id: "tea-1", name: "Org Alpha", email: "a@org.com", type: "team" },
        { id: "tea-2", name: "Org Beta", email: "b@org.com", type: "team" }
      ];

      const status = await adapter.checkPrerequisites(dummyContext);
      expect(status.ready).toBe(false);
      expect(status.missingPrerequisites[0]).toContain("RENDER_OWNER_ID must be explicitly set");
    });

    it("succeeds when multiple owners exist and RENDER_OWNER_ID is specified", async () => {
      mockClient.owners = [
        { id: "tea-1", name: "Org Alpha", email: "a@org.com", type: "team" },
        { id: "tea-2", name: "Org Beta", email: "b@org.com", type: "team" }
      ];
      process.env["RENDER_OWNER_ID"] = "tea-2";

      const status = await adapter.checkPrerequisites(dummyContext);
      expect(status.ready).toBe(true);
      expect(status.accountIdentity).toContain("Org Beta");
    });
  });

  // ==========================================================================
  // Suite 4: Discovery & Local Linkage
  // ==========================================================================
  describe("Suite 4: Discovery & Local Linkage", () => {
    it("lists discovered remote services with dashboard URLs", async () => {
      mockClient.services.set("srv-api", {
        id: "srv-api",
        name: "backend-api",
        ownerId: "tea-mock-team-1",
        type: "web_service"
      });

      const list = await adapter.listExistingProjects(dummyContext);
      expect(list.length).toBe(1);
      expect(list[0]!.id).toBe("srv-api");
      expect(list[0]!.url).toBe("https://dashboard.render.com/web/srv-api");
    });

    it("inspects existing local Render linkage metadata in .render/service.json", () => {
      const renderDir = path.join(tmpDir, ".render");
      fs.mkdirSync(renderDir, { recursive: true });
      fs.writeFileSync(
        path.join(renderDir, "service.json"),
        JSON.stringify({
          schemaVersion: "1.0",
          serviceId: "srv-existing-123",
          ownerId: "tea-mock-team-1",
          serviceType: "web_service",
          serviceName: "my-web-svc",
          linkedAt: 123456789
        })
      );

      const local = inspectLocalRenderService(tmpDir);
      expect(local).not.toBeNull();
      expect(local!.serviceId).toBe("srv-existing-123");
      expect(local!.serviceName).toBe("my-web-svc");
    });

    it("returns null when .render/service.json is absent or invalid", () => {
      expect(inspectLocalRenderService(tmpDir)).toBeNull();

      const renderDir = path.join(tmpDir, ".render");
      fs.mkdirSync(renderDir, { recursive: true });
      fs.writeFileSync(path.join(renderDir, "service.json"), "invalid json");
      expect(inspectLocalRenderService(tmpDir)).toBeNull();
    });

    it("plans .render/service.json with classification local-linkage", async () => {
      const planInput: SetupPlanInput = {
        selectedProviders: {
          "render:service-name": "order-service",
          "render:owner-id": "tea-mock-team-1"
        }
      };

      const files = await adapter.planLocalFiles(planInput, dummyContext);
      expect(files.length).toBe(1);
      expect(files[0]!.relativePath).toBe(".render/service.json");
      expect(files[0]!.classification).toBe("local-linkage");
      expect(files[0]!.operation).toBe("create");

      const parsed = JSON.parse(files[0]!.content);
      expect(parsed.schemaVersion).toBe("1.0");
      expect(parsed.serviceName).toBe("order-service");
    });

    it("enforces relink protection when existing linkage points to a different service", async () => {
      const renderDir = path.join(tmpDir, ".render");
      fs.mkdirSync(renderDir, { recursive: true });
      fs.writeFileSync(
        path.join(renderDir, "service.json"),
        JSON.stringify({
          schemaVersion: "1.0",
          serviceId: "srv-first",
          ownerId: "tea-mock-team-1",
          serviceType: "web_service",
          linkedAt: 1000
        })
      );

      const unauthorizedInput: SetupPlanInput = {
        selectedProviders: {
          "render:service-id": "srv-different"
        }
      };

      await expect(adapter.planLocalFiles(unauthorizedInput, dummyContext)).rejects.toThrow(
        /render:authorize-relink/
      );

      const authorizedInput: SetupPlanInput = {
        selectedProviders: {
          "render:service-id": "srv-different",
          "render:authorize-relink": "true"
        }
      };

      const files = await adapter.planLocalFiles(authorizedInput, dummyContext);
      expect(files[0]!.operation).toBe("modify");
      const parsed = JSON.parse(files[0]!.content);
      expect(parsed.serviceId).toBe("srv-different");
    });
  });

  // ==========================================================================
  // Suite 5: Mutation Planning & Public-Secret Protection
  // ==========================================================================
  describe("Suite 5: Mutation Planning & Public-Secret Protection", () => {
    it("blocks service creation planning if render:plan is not explicitly selected", async () => {
      const planInput: SetupPlanInput = {
        selectedProviders: {
          "render:service-name": "inventory-api"
        }
      };

      await expect(adapter.planRemoteMutations(planInput, dummyContext)).rejects.toThrow(
        /PLAN_SELECTION_REQUIRED/
      );
    });

    it("plans create-backend-service when plan is explicitly selected", async () => {
      const planInput: SetupPlanInput = {
        selectedProviders: {
          "render:service-name": "inventory-api",
          "render:plan": "free"
        }
      };

      const mutations = await adapter.planRemoteMutations(planInput, dummyContext);
      const createMut = mutations.find((m) => m.operationKind === "create-backend-service");
      expect(createMut).toBeDefined();
      expect(createMut!.targetResourceId).toBe("render:service:inventory-api:free");
    });

    it("plans connect-backend-service when existing serviceId is selected", async () => {
      const planInput: SetupPlanInput = {
        selectedProviders: {
          "render:service-id": "srv-existing-777"
        }
      };

      const mutations = await adapter.planRemoteMutations(planInput, dummyContext);
      const connMut = mutations.find((m) => m.operationKind === "connect-backend-service");
      expect(connMut).toBeDefined();
      expect(connMut!.targetResourceId).toBe("render:service:srv-existing-777");
    });

    it("infers backend build settings and plans update-backend-config", async () => {
      const ctxWithAnalysis: SetupContext = {
        ...dummyContext,
        ...({ analysis: sampleAnalysis } as unknown as object)
      };

      const planInput: SetupPlanInput = {
        selectedProviders: {
          "render:service-id": "srv-test",
          "render:plan": "free"
        }
      };

      const mutations = await adapter.planRemoteMutations(planInput, ctxWithAnalysis);
      const configMut = mutations.find((m) => m.operationKind === "update-backend-config");
      expect(configMut).toBeDefined();
      expect(configMut!.description).toContain('plan="free"');
      expect(configMut!.description).toContain('start="pnpm start"');
      expect(configMut!.description).toContain('build="pnpm build"');
    });

    it("throws PUBLIC_SECRET_UNCONFIRMED when public-prefixed sensitive variable is unconfirmed", async () => {
      const analysisWithPublicSecret: ProjectAnalysis = {
        ...sampleAnalysis,
        environment: {
          variables: [
            { name: "NEXT_PUBLIC_DATABASE_PASSWORD", sensitive: true }
          ]
        }
      };

      const ctxWithAnalysis: SetupContext = {
        ...dummyContext,
        ...({ analysis: analysisWithPublicSecret } as unknown as object)
      };

      const planInput: SetupPlanInput = {
        selectedProviders: {
          "render:service-id": "srv-test",
          "render:plan": "free"
        }
      };

      await expect(adapter.planRemoteMutations(planInput, ctxWithAnalysis)).rejects.toThrowError(
        /PUBLIC_SECRET_UNCONFIRMED/
      );
    });

    it("allows public-prefixed sensitive variable when explicitly confirmed", async () => {
      const analysisWithPublicSecret: ProjectAnalysis = {
        ...sampleAnalysis,
        environment: {
          variables: [
            { name: "NEXT_PUBLIC_DATABASE_PASSWORD", sensitive: true }
          ]
        }
      };

      const ctxWithAnalysis: SetupContext = {
        ...dummyContext,
        ...({ analysis: analysisWithPublicSecret } as unknown as object)
      };

      const planInput: SetupPlanInput = {
        selectedProviders: {
          "render:service-id": "srv-test",
          "allow-public-secret:NEXT_PUBLIC_DATABASE_PASSWORD:production": "true"
        }
      };

      const mutations = await adapter.planRemoteMutations(planInput, ctxWithAnalysis);
      expect(mutations.some((m) => m.id.includes("NEXT_PUBLIC_DATABASE_PASSWORD"))).toBe(true);
    });
  });

  // ==========================================================================
  // Suite 6: Secret Requirements
  // ==========================================================================
  describe("Suite 6: Secret Requirements", () => {
    it("reports RENDER_API_KEY when no client or env token is provided", () => {
      const defaultAdapter = new RenderSetupAdapter();
      const reqs = defaultAdapter.getSecretRequirements({ selectedProviders: {} });
      expect(reqs.some((r) => r.key === "RENDER_API_KEY")).toBe(true);
    });

    it("registers ephemeral secret requirements for planned environment variables", () => {
      const planInput: SetupPlanInput = {
        selectedProviders: {
          "render:env-vars": "STRIPE_SECRET_KEY,JWT_SECRET"
        }
      };

      const reqs = adapter.getSecretRequirements(planInput);
      expect(reqs.some((r) => r.key === "STRIPE_SECRET_KEY")).toBe(true);
      expect(reqs.some((r) => r.key === "JWT_SECRET")).toBe(true);
    });
  });

  // ==========================================================================
  // Suite 7: Capability-Bound Execution
  // ==========================================================================
  describe("Suite 7: Capability-Bound Execution", () => {
    it("rejects capability provider mismatch", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "render:create-service:svc",
        providerId: "render",
        operationKind: "create-backend-service",
        targetResourceId: "render:service:svc",
        description: "Create service",
        isDestructive: false
      };

      const invalidCap: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: mutation.operationKind,
        providerId: "railway" as unknown as "render",
        targetResourceId: mutation.targetResourceId,
        canonicalProjectRoot: dummyContext.canonicalProjectRoot,
        targetEnvironment: "production",
        sessionNonce: "nonce-1"
      };

      await expect(
        adapter.executeApprovedMutation(mutation, invalidCap, null, dummyContext)
      ).rejects.toThrow(/CAPABILITY_PROVIDER_MISMATCH/);
    });

    it("rejects canonical project root mismatch", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "render:create-service:svc",
        providerId: "render",
        operationKind: "create-backend-service",
        targetResourceId: "render:service:svc",
        description: "Create service",
        isDestructive: false
      };

      const invalidCap: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: mutation.operationKind,
        providerId: "render",
        targetResourceId: mutation.targetResourceId,
        canonicalProjectRoot: path.join(tmpDir, "other-root"),
        targetEnvironment: "production",
        sessionNonce: "nonce-1"
      };

      await expect(
        adapter.executeApprovedMutation(mutation, invalidCap, null, dummyContext)
      ).rejects.toThrow(/CAPABILITY_ROOT_MISMATCH/);
    });

    it("rejects mutation ID mismatch", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "render:create-service:svc",
        providerId: "render",
        operationKind: "create-backend-service",
        targetResourceId: "render:service:svc",
        description: "Create service",
        isDestructive: false
      };

      const invalidCap: AuthorizedMutationCapability = {
        mutationId: "render:different-id",
        operationKind: mutation.operationKind,
        providerId: "render",
        targetResourceId: mutation.targetResourceId,
        canonicalProjectRoot: dummyContext.canonicalProjectRoot,
        targetEnvironment: "production",
        sessionNonce: "nonce-1"
      };

      await expect(
        adapter.executeApprovedMutation(mutation, invalidCap, null, dummyContext)
      ).rejects.toThrow(/CAPABILITY_MUTATION_MISMATCH/);
    });

    it("rejects operationKind mismatch", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "render:create-service:svc",
        providerId: "render",
        operationKind: "create-backend-service",
        targetResourceId: "render:service:svc",
        description: "Create service",
        isDestructive: false
      };

      const invalidCap: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: "connect-backend-service",
        providerId: "render",
        targetResourceId: mutation.targetResourceId,
        canonicalProjectRoot: dummyContext.canonicalProjectRoot,
        targetEnvironment: "production",
        sessionNonce: "nonce-1"
      };

      await expect(
        adapter.executeApprovedMutation(mutation, invalidCap, null, dummyContext)
      ).rejects.toThrow(/CAPABILITY_OPERATION_MISMATCH/);
    });

    it("rejects targetResourceId mismatch", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "render:create-service:svc",
        providerId: "render",
        operationKind: "create-backend-service",
        targetResourceId: "render:service:svc",
        description: "Create service",
        isDestructive: false
      };

      const invalidCap: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: mutation.operationKind,
        providerId: "render",
        targetResourceId: "render:service:other-svc",
        canonicalProjectRoot: dummyContext.canonicalProjectRoot,
        targetEnvironment: "production",
        sessionNonce: "nonce-1"
      };

      await expect(
        adapter.executeApprovedMutation(mutation, invalidCap, null, dummyContext)
      ).rejects.toThrow(/CAPABILITY_RESOURCE_MISMATCH/);
    });

    it("blocks create-backend-service when explicit plan is missing", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "render:create-service:analytics-service",
        providerId: "render",
        operationKind: "create-backend-service",
        targetResourceId: "render:service:analytics-service",
        description: "Create service",
        isDestructive: false
      };

      const cap: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: mutation.operationKind,
        providerId: "render",
        targetResourceId: mutation.targetResourceId,
        canonicalProjectRoot: dummyContext.canonicalProjectRoot,
        targetEnvironment: "production",
        sessionNonce: "nonce-1"
      };

      await expect(
        adapter.executeApprovedMutation(mutation, cap, null, dummyContext)
      ).rejects.toThrow(/PLAN_SELECTION_REQUIRED/);
    });

    it("executes create-backend-service successfully with explicit free plan", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "render:create-service:analytics-service:free",
        providerId: "render",
        operationKind: "create-backend-service",
        targetResourceId: "render:service:analytics-service:free",
        description: "Create service",
        isDestructive: false
      };

      const cap: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: mutation.operationKind,
        providerId: "render",
        targetResourceId: mutation.targetResourceId,
        canonicalProjectRoot: dummyContext.canonicalProjectRoot,
        targetEnvironment: "production",
        sessionNonce: "nonce-1"
      };

      const res = await adapter.executeApprovedMutation(mutation, cap, null, dummyContext);
      expect(res.success).toBe(true);
      expect(res.reconciliationNeeded).toBe(false);
      expect(res.resourceId).toMatch(/^srv-/);

      const created = mockClient.services.get(res.resourceId!);
      expect(created).toBeDefined();
      expect(created!.serviceDetails?.plan).toBe("free");
    });

    it("executes create-backend-service successfully with explicit paid plan (starter)", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "render:create-service:payment-service:starter",
        providerId: "render",
        operationKind: "create-backend-service",
        targetResourceId: "render:service:payment-service:starter",
        description: "Create paid service",
        isDestructive: false
      };

      const cap: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: mutation.operationKind,
        providerId: "render",
        targetResourceId: mutation.targetResourceId,
        canonicalProjectRoot: dummyContext.canonicalProjectRoot,
        targetEnvironment: "production",
        sessionNonce: "nonce-1"
      };

      const res = await adapter.executeApprovedMutation(mutation, cap, null, dummyContext);
      expect(res.success).toBe(true);
      expect(res.resourceId).toMatch(/^srv-/);

      const created = mockClient.services.get(res.resourceId!);
      expect(created).toBeDefined();
      expect(created!.serviceDetails?.plan).toBe("starter");
    });

    it("rejects preview capability targeting production mutation with CAPABILITY_ENVIRONMENT_MISMATCH", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "render:config:srv-1:production",
        providerId: "render",
        operationKind: "update-backend-config",
        targetResourceId: "render:config:srv-1:production",
        description: "Update production config",
        isDestructive: false
      };

      const invalidCap: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: mutation.operationKind,
        providerId: "render",
        targetResourceId: mutation.targetResourceId,
        canonicalProjectRoot: dummyContext.canonicalProjectRoot,
        targetEnvironment: "preview",
        sessionNonce: "nonce-1"
      };

      await expect(
        adapter.executeApprovedMutation(mutation, invalidCap, null, dummyContext)
      ).rejects.toThrow(/CAPABILITY_ENVIRONMENT_MISMATCH/);
    });

    it("rejects production capability targeting preview mutation with CAPABILITY_ENVIRONMENT_MISMATCH", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "render:config:srv-1:preview",
        providerId: "render",
        operationKind: "update-backend-config",
        targetResourceId: "render:config:srv-1:preview",
        description: "Update preview config",
        isDestructive: false
      };

      const invalidCap: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: mutation.operationKind,
        providerId: "render",
        targetResourceId: mutation.targetResourceId,
        canonicalProjectRoot: dummyContext.canonicalProjectRoot,
        targetEnvironment: "production",
        sessionNonce: "nonce-1"
      };

      await expect(
        adapter.executeApprovedMutation(mutation, invalidCap, null, dummyContext)
      ).rejects.toThrow(/CAPABILITY_ENVIRONMENT_MISMATCH/);
    });

    it("rejects attempt to apply preview capability to locally linked production service", async () => {
      const renderDir = path.join(dummyContext.canonicalProjectRoot, ".render");
      fs.mkdirSync(renderDir, { recursive: true });
      fs.writeFileSync(
        path.join(renderDir, "service.json"),
        JSON.stringify({
          schemaVersion: "1.0",
          serviceId: "srv-prod-1",
          ownerId: "tea-mock-team-1",
          serviceName: "prod-svc",
          serviceType: "web_service",
          targetEnvironment: "production",
          linkedAt: Date.now()
        })
      );

      const mutation: PlannedRemoteMutation = {
        id: "render:config:srv-prod-1:preview",
        providerId: "render",
        operationKind: "update-backend-config",
        targetResourceId: "render:config:srv-prod-1:preview",
        description: "Update preview config on production service",
        isDestructive: false
      };

      const cap: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: mutation.operationKind,
        providerId: "render",
        targetResourceId: mutation.targetResourceId,
        canonicalProjectRoot: dummyContext.canonicalProjectRoot,
        targetEnvironment: "preview",
        sessionNonce: "nonce-1"
      };

      await expect(
        adapter.executeApprovedMutation(mutation, cap, null, dummyContext)
      ).rejects.toThrow(/Single-service multi-environment conflict/);

      // Clean up the test file
      try {
        fs.unlinkSync(path.join(renderDir, "service.json"));
      } catch {
        // ignore
      }
    });

    it("rejects cross-service capability attempt even when logical environment matches", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "render:config:srv-alpha:production",
        providerId: "render",
        operationKind: "update-backend-config",
        targetResourceId: "render:config:srv-alpha:production",
        description: "Update alpha config",
        isDestructive: false
      };

      const crossServiceCap: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: mutation.operationKind,
        providerId: "render",
        targetResourceId: "render:config:srv-beta:production",
        canonicalProjectRoot: dummyContext.canonicalProjectRoot,
        targetEnvironment: "production",
        sessionNonce: "nonce-1"
      };

      await expect(
        adapter.executeApprovedMutation(mutation, crossServiceCap, null, dummyContext)
      ).rejects.toThrow(/CAPABILITY_RESOURCE_MISMATCH/);
    });

    it("executes create-backend-service successfully with owner-scoped resource ID", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "render:create-service:tea-mock-team-1/billing-service:free",
        providerId: "render",
        operationKind: "create-backend-service",
        targetResourceId: "render:service:tea-mock-team-1/billing-service:free",
        description: "Create billing service with owner scope",
        isDestructive: false
      };

      const cap: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: mutation.operationKind,
        providerId: "render",
        targetResourceId: mutation.targetResourceId,
        canonicalProjectRoot: dummyContext.canonicalProjectRoot,
        targetEnvironment: "production",
        sessionNonce: "nonce-1"
      };

      const res = await adapter.executeApprovedMutation(mutation, cap, null, dummyContext);
      expect(res.success).toBe(true);
      expect(res.resourceId).toMatch(/^srv-/);

      const created = mockClient.services.get(res.resourceId!);
      expect(created).toBeDefined();
      expect(created!.name).toBe("billing-service");
      expect(created!.ownerId).toBe("tea-mock-team-1");
      expect(created!.serviceDetails?.plan).toBe("free");
    });

    it("executes connect-backend-service successfully", async () => {
      mockClient.services.set("srv-known-1", {
        id: "srv-known-1",
        name: "known-service",
        ownerId: "tea-mock-team-1",
        type: "web_service"
      });

      const mutation: PlannedRemoteMutation = {
        id: "render:connect-service:srv-known-1",
        providerId: "render",
        operationKind: "connect-backend-service",
        targetResourceId: "render:service:srv-known-1",
        description: "Connect service",
        isDestructive: false
      };

      const cap: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: mutation.operationKind,
        providerId: "render",
        targetResourceId: mutation.targetResourceId,
        canonicalProjectRoot: dummyContext.canonicalProjectRoot,
        targetEnvironment: "production",
        sessionNonce: "nonce-1"
      };

      const res = await adapter.executeApprovedMutation(mutation, cap, null, dummyContext);
      expect(res.success).toBe(true);
      expect(res.resourceId).toBe("srv-known-1");
    });

    it("executes update-backend-config successfully", async () => {
      mockClient.services.set("srv-cfg-1", {
        id: "srv-cfg-1",
        name: "configured-svc",
        ownerId: "tea-mock-team-1",
        type: "web_service"
      });

      const ctxWithAnalysis: SetupContext = {
        ...dummyContext,
        ...({ analysis: sampleAnalysis } as unknown as object)
      };

      const mutation: PlannedRemoteMutation = {
        id: "render:config:srv-cfg-1",
        providerId: "render",
        operationKind: "update-backend-config",
        targetResourceId: "render:config:srv-cfg-1",
        description: "Update config",
        isDestructive: false
      };

      const cap: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: mutation.operationKind,
        providerId: "render",
        targetResourceId: mutation.targetResourceId,
        canonicalProjectRoot: dummyContext.canonicalProjectRoot,
        targetEnvironment: "production",
        sessionNonce: "nonce-1"
      };

      const res = await adapter.executeApprovedMutation(mutation, cap, null, ctxWithAnalysis);
      expect(res.success).toBe(true);

      const updated = mockClient.services.get("srv-cfg-1");
      expect(updated?.serviceDetails?.buildCommand).toBe("pnpm build");
      expect(updated?.serviceDetails?.startCommand).toBe("pnpm start");
    });

    it("enforces explicit authorization when replacing an existing environment variable", async () => {
      mockClient.envVars.set("srv-123", [
        {
          id: "render:srv-123:DATABASE_URL",
          key: "DATABASE_URL",
          targets: ["production"],
          type: "secret"
        }
      ]);

      const mutation: PlannedRemoteMutation = {
        id: "render:set-env:srv-123/DATABASE_URL",
        providerId: "render",
        operationKind: "add-env-var",
        targetResourceId: "render:env:srv-123/DATABASE_URL",
        description: "Set DATABASE_URL",
        isDestructive: false
      };

      const cap: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: mutation.operationKind,
        providerId: "render",
        targetResourceId: mutation.targetResourceId,
        canonicalProjectRoot: dummyContext.canonicalProjectRoot,
        targetEnvironment: "production",
        sessionNonce: "nonce-1"
      };

      // Unconfirmed replacement must be blocked
      await expect(
        adapter.executeApprovedMutation(mutation, cap, "postgres://new@host/db", dummyContext)
      ).rejects.toThrow(/ENV_REPLACEMENT_UNAUTHORIZED/);

      // Explicitly confirmed replacement succeeds
      const authorizedContext: SetupContext = {
        ...dummyContext,
        ...({
          selectedProviders: {
            "allow-env-replacement:srv-123:DATABASE_URL:production": "true"
          }
        } as unknown as object)
      };

      const res = await adapter.executeApprovedMutation(
        mutation,
        cap,
        "postgres://new@host/db",
        authorizedContext
      );
      expect(res.success).toBe(true);
      expect(mockClient.secretStore.get("srv-123:DATABASE_URL")).toBe("postgres://new@host/db");
    });

    it("executes delete-env-var successfully", async () => {
      mockClient.envVars.set("srv-123", [
        {
          id: "render:srv-123:OLD_KEY",
          key: "OLD_KEY",
          targets: ["production"],
          type: "secret"
        }
      ]);

      const mutation: PlannedRemoteMutation = {
        id: "render:delete-env:srv-123/OLD_KEY",
        providerId: "render",
        operationKind: "delete-env-var",
        targetResourceId: "render:env:srv-123/OLD_KEY",
        description: "Delete OLD_KEY",
        isDestructive: true
      };

      const cap: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: mutation.operationKind,
        providerId: "render",
        targetResourceId: mutation.targetResourceId,
        canonicalProjectRoot: dummyContext.canonicalProjectRoot,
        targetEnvironment: "production",
        sessionNonce: "nonce-1"
      };

      const res = await adapter.executeApprovedMutation(mutation, cap, null, dummyContext);
      expect(res.success).toBe(true);
      const remaining = mockClient.envVars.get("srv-123");
      expect(remaining?.find((v) => v.key === "OLD_KEY")).toBeUndefined();
    });

    it("marks state as uncertain on post-transmission timeout", async () => {
      mockClient.failOnNextMutation = new LaunchFlowError(
        "Render request timed out.",
        "RENDER_TIMEOUT"
      );

      const mutation: PlannedRemoteMutation = {
        id: "render:create-service:timeout-svc:free",
        providerId: "render",
        operationKind: "create-backend-service",
        targetResourceId: "render:service:timeout-svc:free",
        description: "Create service",
        isDestructive: false
      };

      const cap: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: mutation.operationKind,
        providerId: "render",
        targetResourceId: mutation.targetResourceId,
        canonicalProjectRoot: dummyContext.canonicalProjectRoot,
        targetEnvironment: "production",
        sessionNonce: "nonce-1"
      };

      const res = await adapter.executeApprovedMutation(mutation, cap, null, dummyContext);
      expect(res.success).toBe(false);
      expect(res.reconciliationNeeded).toBe(true);
      expect(res.error).toContain("timed out post-transmission");
    });
  });

  // ==========================================================================
  // Suite 8: Linkage Verification
  // ==========================================================================
  describe("Suite 8: Linkage Verification", () => {
    it("reports unverified when .render/service.json is missing", async () => {
      const res = await adapter.verifyLinkage(dummyContext);
      expect(res.verified).toBe(false);
      expect(res.diagnostics[0]).toContain("No local Render linkage metadata");
    });

    it("reports unverified when remote service no longer exists", async () => {
      const renderDir = path.join(tmpDir, ".render");
      fs.mkdirSync(renderDir, { recursive: true });
      fs.writeFileSync(
        path.join(renderDir, "service.json"),
        JSON.stringify({
          schemaVersion: "1.0",
          serviceId: "srv-deleted",
          ownerId: "tea-1"
        })
      );

      const res = await adapter.verifyLinkage(dummyContext);
      expect(res.verified).toBe(false);
      expect(res.diagnostics[0]).toContain("not found remotely");
    });

    it("reports verified when remote service matches", async () => {
      mockClient.services.set("srv-active", {
        id: "srv-active",
        name: "active-service",
        ownerId: "tea-1",
        type: "web_service"
      });

      const renderDir = path.join(tmpDir, ".render");
      fs.mkdirSync(renderDir, { recursive: true });
      fs.writeFileSync(
        path.join(renderDir, "service.json"),
        JSON.stringify({
          schemaVersion: "1.0",
          serviceId: "srv-active",
          ownerId: "tea-1"
        })
      );

      const res = await adapter.verifyLinkage(dummyContext);
      expect(res.verified).toBe(true);
      expect(res.diagnostics[0]).toContain("Linked to Render service");
    });
  });

  // ==========================================================================
  // Suite 9: Uncertain-State Reconciliation
  // ==========================================================================
  describe("Suite 9: Uncertain-State Reconciliation", () => {
    it("preserves uncertain state when service matching name exists remotely (lack of idempotency receipts)", async () => {
      mockClient.services.set("srv-found", {
        id: "srv-found",
        name: "worker-svc",
        ownerId: "tea-mock-team-1",
        type: "web_service"
      });

      const mutation: PlannedRemoteMutation = {
        id: "render:create-service:worker-svc",
        providerId: "render",
        operationKind: "create-backend-service",
        targetResourceId: "render:service:worker-svc",
        description: "Create service",
        isDestructive: false
      };

      const res = await adapter.reconcileUncertainState(mutation, dummyContext);
      expect(res.success).toBe(false);
      expect(res.reconciliationNeeded).toBe(true);
      expect(res.error).toContain("cannot conclusively prove attribution");
    });

    it("preserves uncertain state when service is absent after timeout (delayed background provisioning)", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "render:create-service:absent-svc",
        providerId: "render",
        operationKind: "create-backend-service",
        targetResourceId: "render:service:absent-svc",
        description: "Create service",
        isDestructive: false
      };

      const res = await adapter.reconcileUncertainState(mutation, dummyContext);
      expect(res.success).toBe(false);
      expect(res.reconciliationNeeded).toBe(true);
      expect(res.error).toContain("delayed background provisioning cannot be ruled out");
    });

    it("preserves uncertain state for timed-out environment variable writes", async () => {
      const mutation: PlannedRemoteMutation = {
        id: "render:set-env:srv-1/SECRET",
        providerId: "render",
        operationKind: "add-env-var",
        targetResourceId: "render:env:srv-1/SECRET",
        description: "Set SECRET",
        isDestructive: false
      };

      const res = await adapter.reconcileUncertainState(mutation, dummyContext);
      expect(res.success).toBe(false);
      expect(res.reconciliationNeeded).toBe(true);
      expect(res.error).toContain("Because secret values cannot be read back in plaintext");
    });
  });

  // ==========================================================================
  // Suite 10: Local Unlinking
  // ==========================================================================
  describe("Suite 10: Local Unlinking", () => {
    it("rejects unlink capability with provider mismatch", async () => {
      const cap: AuthorizedUnlinkCapability = {
        providerId: "railway" as unknown as "render",
        canonicalProjectRoot: dummyContext.canonicalProjectRoot,
        targetLocalFiles: [".render/service.json"]
      };

      await expect(adapter.unlinkRemote(cap, dummyContext)).rejects.toThrow(
        /CAPABILITY_PROVIDER_MISMATCH/
      );
    });

    it("safely unlinks local .render/service.json without touching remote services", async () => {
      mockClient.services.set("srv-active", {
        id: "srv-active",
        name: "active-service",
        ownerId: "tea-1",
        type: "web_service"
      });

      const renderDir = path.join(tmpDir, ".render");
      fs.mkdirSync(renderDir, { recursive: true });
      const configPath = path.join(renderDir, "service.json");
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          schemaVersion: "1.0",
          serviceId: "srv-active",
          ownerId: "tea-1"
        })
      );

      const cap: AuthorizedUnlinkCapability = {
        providerId: "render",
        canonicalProjectRoot: dummyContext.canonicalProjectRoot,
        targetLocalFiles: [".render/service.json"]
      };

      const res = await adapter.unlinkRemote(cap, dummyContext);
      expect(res.unlinked).toBe(true);
      expect(fs.existsSync(configPath)).toBe(false);

      // Invariant: Remote service must remain intact
      expect(mockClient.services.has("srv-active")).toBe(true);
    });
  });
});
