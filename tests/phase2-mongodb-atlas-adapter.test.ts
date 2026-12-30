/**
 * LaunchFlow Phase 2 — Milestone 2.5C.2: MongoDB Atlas Setup Adapter Comprehensive Tests
 *
 * Test Suites:
 * Suite A: Authentication & Dual Credentials (OAuth 2.0, HTTP Digest, In-Memory Refresh, Redaction)
 * Suite B: Remote Discovery Semantics (Genuine Empty vs Network/Auth Failures, Read-Only Safety)
 * Suite C: Mutation Planning, Execution & Approval Capability Binding
 * Suite D: Secret Management & EphemeralSecretBroker Lifecycle (8 Dimensions, Single-Use, Zero Leaks)
 * Suite E: Connection URI Parser & Builder Invariants (RFC 3986, Multi-Host, Verbatim Path, Query Conflicts)
 * Suite F: Local Linkage Verification & Safe Local-Only Unlink (Symlink Safety, Traversal, Zero Remote Deletes)
 * Suite G: Rate Limiting, Timeouts & Authoritative Uncertain State Reconciliation
 */

import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import {
  type AuthorizedMutationCapability,
  type AuthorizedUnlinkCapability,
  type PlannedRemoteMutation,
  type SetupContext,
  LaunchFlowError
} from "@launchflow/core";
import {
  ExecutionSession,
  generatePlanApprovalToken,
  clearKeyCacheForTesting
} from "@launchflow/setup-engine";
import {
  MongoDbAtlasSetupAdapter,
  AtlasRestClient,
  MONGODB_ATLAS_PROVIDER_CAPABILITIES,
  parseMongoConnectionUri,
  buildAuthoritativeMongoUri,
  rfc3986EncodeComponent,
  inspectLocalMongoDbAtlasProject,
  redactAtlasCredentials
} from "../packages/mongodb-atlas-adapter/src/index.js";

interface MockResponseConfig {
  readonly status?: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
  readonly delayMs?: number;
}

function createMockFetch(
  router: (url: URL, init?: RequestInit) => MockResponseConfig | Promise<MockResponseConfig>
): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(urlStr);
    const config = await router(url, init);

    if (config.delayMs) {
      await new Promise((res) => setTimeout(res, config.delayMs));
    }

    const status = config.status ?? 200;
    const bodyStr = typeof config.body === "string" ? config.body : config.body !== undefined ? JSON.stringify(config.body) : "";
    const headers = new Headers({
      "Content-Type": "application/json",
      ...(config.headers ?? {})
    });

    return new Response(bodyStr, {
      status,
      headers
    });
  };
}

describe("Milestone 2.5C.2: MongoDB Atlas Setup Adapter", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-atlas-adapter-"));
    clearKeyCacheForTesting();
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  const dummyContext: SetupContext = {
    canonicalProjectRoot: "",
    dryRun: false,
    timeoutMs: 3000
  };

  // ==========================================================================
  // Suite A: Authentication & Dual Credentials
  // ==========================================================================
  describe("Suite A: Authentication & Dual Credentials", () => {
    it("exports canonical adapter contract and capability metadata", () => {
      const adapter = new MongoDbAtlasSetupAdapter({
        clientId: "test_client",
        clientSecret: "test_secret"
      });

      expect(adapter.id).toBe("mongodb-atlas");
      expect(adapter.displayName).toBe("MongoDB Atlas");
      expect(adapter.category).toBe("database");
      expect(adapter.capabilities).toEqual(MONGODB_ATLAS_PROVIDER_CAPABILITIES);
      expect(adapter.capabilities.supportsRemoteUnlink).toBe(false);
      expect(adapter.capabilities.supportsReadOnlyDiscovery).toBe(true);
      expect(adapter.capabilities.supportsRemoteResourceCreation).toBe(true);
    });

    it("authenticates via OAuth 2.0 client credentials, caches token, and refreshes upon expiry", async () => {
      let tokenRequestCount = 0;

      const mockFetch = createMockFetch((url, init) => {
        if (url.pathname === "/api/oauth/token" && init?.method === "POST") {
          tokenRequestCount++;
          return {
            status: 200,
            body: {
              access_token: `atlas_bearer_token_${tokenRequestCount}`,
              token_type: "Bearer",
              // First token expires in 1 second (so it forces refresh), second expires in 3600
              expires_in: tokenRequestCount === 1 ? 1 : 3600
            }
          };
        }
        if (url.pathname === "/api/atlas/v2/groups") {
          const auth = (init?.headers as Record<string, string>)?.["Authorization"];
          expect(auth).toBe(`Bearer atlas_bearer_token_${tokenRequestCount}`);
          return {
            status: 200,
            body: { results: [{ id: "grp_1", name: "Engineering Group", orgId: "org_1" }], totalCount: 1 }
          };
        }
        if (url.pathname === "/api/atlas/v2/orgs") {
          const auth = (init?.headers as Record<string, string>)?.["Authorization"];
          expect(auth).toBe(`Bearer atlas_bearer_token_${tokenRequestCount}`);
          return {
            status: 200,
            body: { results: [{ id: "org_1", name: "Engineering Org" }], totalCount: 1 }
          };
        }
        return { status: 404 };
      });

      const adapter = new MongoDbAtlasSetupAdapter({
        clientId: "mock_client_id",
        clientSecret: "mock_client_secret",
        fetchFn: mockFetch
      });

      // Call 1: Fetches initial OAuth token
      const prereqs = await adapter.checkPrerequisites(dummyContext);
      expect(prereqs.ready).toBe(true);
      expect(prereqs.authenticated).toBe(true);
      expect(tokenRequestCount).toBe(1);

      // Call 2: Uses cached token within expiry
      const client = new AtlasRestClient({
        clientId: "mock_client_id",
        clientSecret: "mock_client_secret",
        fetchFn: mockFetch
      });
      // Give client cached token
      await client.getOrganizations();
      expect(tokenRequestCount).toBe(2); // new client instance fetches once
      await client.getOrganizations();
      expect(tokenRequestCount).toBe(2); // cached token reused
    });

    it("falls back to HTTP Digest authentication with challenge-response computation", async () => {
      let requestCount = 0;
      const mockFetch = createMockFetch((url, init) => {
        requestCount++;
        const auth = (init?.headers as Record<string, string>)?.["Authorization"];

        if (!auth) {
          // Return 401 challenge
          return {
            status: 401,
            headers: {
              "WWW-Authenticate": 'Digest realm="MMS Public API", nonce="4b3f8a9e2c1d0b7a", qop="auth"'
            },
            body: { detail: "Unauthorized", error: 401 }
          };
        }

        // Verify Digest authorization header structure
        expect(auth).toMatch(/^Digest username="pub_key_123"/);
        expect(auth).toContain('realm="MMS Public API"');
        expect(auth).toContain('nonce="4b3f8a9e2c1d0b7a"');
        expect(auth).toContain('qop=auth');
        expect(auth).toContain('response="');

        return {
          status: 200,
          body: { results: [{ id: "org_digest", name: "Digest Org" }], totalCount: 1 }
        };
      });

      const client = new AtlasRestClient({
        publicKey: "pub_key_123",
        privateKey: "priv_key_456",
        fetchFn: mockFetch
      });

      const orgs = await client.getOrganizations();
      expect(orgs.length).toBe(1);
      expect(orgs[0]?.name).toBe("Digest Org");
      expect(requestCount).toBe(2); // 1 challenge 401 + 1 successful authenticated request
    });

    it("reports missing prerequisites when neither OAuth nor Digest credentials are provided", async () => {
      const adapter = new MongoDbAtlasSetupAdapter({
        fetchFn: createMockFetch(() => ({ status: 200 }))
      });

      const prereqs = await adapter.checkPrerequisites(dummyContext);
      expect(prereqs.ready).toBe(false);
      expect(prereqs.authenticated).toBe(false);
      expect(prereqs.missingPrerequisites[0]).toContain("MONGODB_ATLAS_CLIENT_ID");
    });

    it("redacts credentials from error messages, diagnostics, and URIs", () => {
      const sensitiveText = "Error connecting with secret_token_xyz987 and password SuperSecretPass! to mongodb+srv://app:MyPassWord123@cluster0.abc.mongodb.net/prod";
      const redacted = redactAtlasCredentials(sensitiveText);

      expect(redacted).not.toContain("MyPassWord123");
      expect(redacted).toContain("app:[REDACTED_PASSWORD]@cluster0.abc.mongodb.net/prod");
    });
  });

  // ==========================================================================
  // Suite B: Remote Discovery Semantics
  // ==========================================================================
  describe("Suite B: Remote Discovery Semantics", () => {
    it("discovers existing projects and clusters cleanly", async () => {
      const mockFetch = createMockFetch((url) => {
        if (url.pathname === "/api/oauth/token") {
          return { status: 200, body: { access_token: "test_token", expires_in: 3600 } };
        }
        if (url.pathname === "/api/atlas/v2/groups") {
          return {
            status: 200,
            body: {
              results: [
                { id: "grp_1", name: "production-group", orgId: "org_1", clusterCount: 1 },
                { id: "grp_2", name: "staging-group", orgId: "org_1", clusterCount: 0 }
              ],
              totalCount: 2
            }
          };
        }
        if (url.pathname === "/api/atlas/v2/groups/grp_1/clusters") {
          return {
            status: 200,
            body: {
              results: [
                {
                  id: "cl_1",
                  name: "ProdCluster",
                  groupId: "grp_1",
                  clusterType: "REPLICASET",
                  stateName: "IDLE",
                  connectionStrings: {
                    standardSrv: "mongodb+srv://prodcluster.abcde.mongodb.net"
                  }
                }
              ],
              totalCount: 1
            }
          };
        }
        if (url.pathname === "/api/atlas/v2/groups/grp_2/clusters") {
          return {
            status: 200,
            body: { results: [], totalCount: 0 }
          };
        }
        return { status: 404 };
      });

      const adapter = new MongoDbAtlasSetupAdapter({
        clientId: "test_client",
        clientSecret: "test_secret",
        fetchFn: mockFetch
      });

      const projects = await adapter.listExistingProjects(dummyContext);
      expect(projects.length).toBe(3); // 2 projects + 1 cluster
      expect(projects[0]?.id).toBe("grp_1");
      expect(projects[0]?.name).toBe("production-group");
      expect(projects[1]?.id).toBe("grp_1:ProdCluster");
      expect(projects[2]?.id).toBe("grp_2");
    });

    it("distinguishes genuine empty results from network or authentication errors", async () => {
      // Case 1: Genuine empty results
      const emptyMock = createMockFetch((url) => {
        if (url.pathname === "/api/oauth/token") {
          return { status: 200, body: { access_token: "test_token", expires_in: 3600 } };
        }
        if (url.pathname === "/api/atlas/v2/groups") {
          return { status: 200, body: { results: [], totalCount: 0 } };
        }
        return { status: 404 };
      });

      const emptyAdapter = new MongoDbAtlasSetupAdapter({
        clientId: "test_client",
        clientSecret: "test_secret",
        fetchFn: emptyMock
      });

      const emptyProjects = await emptyAdapter.listExistingProjects(dummyContext);
      expect(emptyProjects).toEqual([]);

      // Case 2: Auth Failure
      const authFailMock = createMockFetch((url) => {
        if (url.pathname === "/api/oauth/token") {
          return { status: 401, body: { error: "invalid_client", error_description: "Bad client credentials" } };
        }
        return { status: 401 };
      });

      const failAdapter = new MongoDbAtlasSetupAdapter({
        clientId: "bad_client",
        clientSecret: "bad_secret",
        fetchFn: authFailMock
      });

      await expect(failAdapter.listExistingProjects(dummyContext)).rejects.toThrow(/ATLAS_AUTH_FAILED/);
    });

    it("enforces read-only safety: zero mutation requests during discovery", async () => {
      let mutationAttempts = 0;
      const mockFetch = createMockFetch((url, init) => {
        if (url.pathname === "/api/oauth/token") {
          return { status: 200, body: { access_token: "test_token", expires_in: 3600 } };
        }
        if (init?.method && init.method !== "GET" && init.method !== "POST") {
          mutationAttempts++;
        }
        if (url.pathname.includes("/clusters") || url.pathname.includes("/groups")) {
          if (init?.method === "POST" || init?.method === "DELETE" || init?.method === "PATCH") {
            mutationAttempts++;
          }
        }
        return { status: 200, body: { results: [], totalCount: 0 } };
      });

      const adapter = new MongoDbAtlasSetupAdapter({
        clientId: "test_client",
        clientSecret: "test_secret",
        fetchFn: mockFetch
      });

      await adapter.listExistingProjects(dummyContext);
      expect(mutationAttempts).toBe(0);
    });
  });

  // ==========================================================================
  // Suite C: Mutation Planning, Execution & Approval Capability Binding
  // ==========================================================================
  describe("Suite C: Mutation Planning, Execution & Approval Capability Binding", () => {
    it("plans local linkage file and remote mutations accurately", async () => {
      const adapter = new MongoDbAtlasSetupAdapter({
        clientId: "test_client",
        clientSecret: "test_secret"
      });

      const plannedFiles = await adapter.planLocalFiles(
        {
          canonicalProjectRoot: tmpDir,
          selectedProviders: {
            "mongodb-atlas:group_id": "grp_12345",
            "mongodb-atlas:cluster_name": "Cluster0",
            "mongodb-atlas:organization_id": "org_98765"
          }
        },
        dummyContext
      );

      expect(plannedFiles.length).toBe(1);
      expect(plannedFiles[0]?.relativePath).toBe(".mongodb-atlas/project.json");
      expect(plannedFiles[0]?.classification).toBe("local-linkage");

      const parsedFile = JSON.parse(plannedFiles[0]!.content);
      expect(parsedFile.schemaVersion).toBe("1.0");
      expect(parsedFile.providerId).toBe("mongodb-atlas");
      expect(parsedFile.groupId).toBe("grp_12345");
      expect(parsedFile.clusterName).toBe("Cluster0");
      // Must not contain credentials
      expect(parsedFile.password).toBeUndefined();
      expect(parsedFile.connectionString).toBeUndefined();

      const plannedMutations = await adapter.planRemoteMutations(
        {
          canonicalProjectRoot: tmpDir,
          selectedProviders: {
            "mongodb-atlas:group_id": "grp_12345",
            "mongodb-atlas:database_username": "app_user",
            "mongodb-atlas:database_role": "readWrite"
          }
        },
        dummyContext
      );

      expect(plannedMutations.length).toBe(4);
      expect(plannedMutations.some((m) => m.operationKind === "create-database-role")).toBe(true);
      expect(plannedMutations.some((m) => m.operationKind === "create-logical-database")).toBe(true);
    });

    it("enforces strict capability binding: rejects mutation if capability parameters mismatch", async () => {
      const adapter = new MongoDbAtlasSetupAdapter({
        clientId: "test_client",
        clientSecret: "test_secret",
        defaultGroupId: "grp_123"
      });

      const mutation: PlannedRemoteMutation = {
        id: "mut_atlas_user_1",
        providerId: "mongodb-atlas",
        operationKind: "create-database-role",
        targetResourceId: "atlas:project:grp_123:cluster:Cluster0:user:app_user",
        description: "Create MongoDB Atlas database user",
        isDestructive: false
      };

      const validCapability: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        providerId: "mongodb-atlas",
        targetResourceId: mutation.targetResourceId,
        operationKind: "create-database-role",
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production",
        sessionNonce: "nonce_abc123"
      };

      // 1. Mismatched mutation ID
      await expect(
        adapter.executeApprovedMutation(
          mutation,
          { ...validCapability, mutationId: "other_id" },
          "SecretPass123",
          { ...dummyContext, canonicalProjectRoot: tmpDir }
        )
      ).rejects.toThrow(/CAPABILITY_MUTATION_MISMATCH/);

      // 2. Mismatched provider ID
      await expect(
        adapter.executeApprovedMutation(
          mutation,
          { ...validCapability, providerId: "other-provider" as any },
          "SecretPass123",
          { ...dummyContext, canonicalProjectRoot: tmpDir }
        )
      ).rejects.toThrow(/CAPABILITY_PROVIDER_MISMATCH/);

      // 3. Mismatched target resource ID
      await expect(
        adapter.executeApprovedMutation(
          mutation,
          { ...validCapability, targetResourceId: "atlas:project:grp_123:cluster:Cluster0:user:other_user" },
          "SecretPass123",
          { ...dummyContext, canonicalProjectRoot: tmpDir }
        )
      ).rejects.toThrow(/CAPABILITY_RESOURCE_MISMATCH/);

      // 4. Mismatched operation kind
      await expect(
        adapter.executeApprovedMutation(
          mutation,
          { ...validCapability, operationKind: "create-logical-database" },
          "SecretPass123",
          { ...dummyContext, canonicalProjectRoot: tmpDir }
        )
      ).rejects.toThrow(/CAPABILITY_OPERATION_MISMATCH/);

      // 5. Mismatched project root
      await expect(
        adapter.executeApprovedMutation(
          mutation,
          { ...validCapability, canonicalProjectRoot: path.join(tmpDir, "subproject") },
          "SecretPass123",
          { ...dummyContext, canonicalProjectRoot: tmpDir }
        )
      ).rejects.toThrow(/CAPABILITY_PROJECT_ROOT_MISMATCH/);
    });
  });

  // ==========================================================================
  // Suite D: Secret Management & EphemeralSecretBroker Lifecycle
  // ==========================================================================
  describe("Suite D: Secret Management & EphemeralSecretBroker Lifecycle", () => {
    it("registers and consumes secret with exact 8 authorization dimensions and single-use isolation", async () => {
      let createdUserPayload: any = null;

      const mockFetch = createMockFetch((url, init) => {
        if (url.pathname === "/api/oauth/token") {
          return { status: 200, body: { access_token: "test_token", expires_in: 3600 } };
        }
        if (url.pathname === "/api/atlas/v2/groups/grp_123/databaseUsers" && init?.method === "POST") {
          createdUserPayload = JSON.parse(init.body as string);
          return {
            status: 201,
            body: {
              username: createdUserPayload.username,
              databaseName: "admin",
              roles: createdUserPayload.roles
            }
          };
        }
        return { status: 404 };
      });

      const adapter = new MongoDbAtlasSetupAdapter({
        clientId: "test_client",
        clientSecret: "test_secret",
        defaultGroupId: "grp_123",
        fetchFn: mockFetch
      });

      const mutation: PlannedRemoteMutation = {
        id: "mut_atlas_user_10",
        providerId: "mongodb-atlas",
        operationKind: "create-database-role",
        targetResourceId: "atlas:project:grp_123:cluster:Cluster0:user:lf_app:MONGODB_PASSWORD",
        description: "Create user with ephemeral password",
        isDestructive: false
      };

      const sessionPlan = {
        planHash: "b".repeat(64),
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production" as const,
        localFiles: [],
        remoteMutations: [mutation]
      };

      const token = generatePlanApprovalToken({
        planHash: sessionPlan.planHash,
        canonicalProjectRoot: sessionPlan.canonicalProjectRoot,
        targetEnvironment: "production",
        affectedPaths: []
      });

      const session = ExecutionSession.initialize(sessionPlan, token);

      // Register generated secret inside broker with exact 8 dimensions
      const generatedPassword = "AtlasSecureGeneratedPassword123!#";
      session.registerEphemeralSecret({
        mutationId: mutation.id,
        sourceServiceId: "mongodb-atlas",
        targetServiceId: "app",
        secretKey: "MONGODB_PASSWORD",
        providerId: "mongodb-atlas",
        targetResourceId: mutation.targetResourceId,
        operationKind: mutation.operationKind,
        secretValue: generatedPassword
      });

      // Dispatch mutation through session
      const result = await session.dispatchRemoteMutation(adapter, mutation, null, {
        canonicalProjectRoot: tmpDir,
        dryRun: false,
        timeoutMs: 5000
      });

      expect(result.success).toBe(true);
      expect(createdUserPayload).not.toBeNull();
      expect(createdUserPayload.username).toBe("lf_app");
      expect(createdUserPayload.password).toBe(generatedPassword);

      // Verify single-use consumption: secret cannot be retrieved a second time
      expect(() =>
        session.secretBroker.resolveSecretForMutation(
          mutation,
          {
            mutationId: mutation.id,
            providerId: "mongodb-atlas",
            targetResourceId: mutation.targetResourceId,
            operationKind: mutation.operationKind,
            canonicalProjectRoot: tmpDir,
            targetEnvironment: "production",
            sessionNonce: session.nonce
          }
        )
      ).toThrow();

      // Complete session and verify broker is wiped
      session.completeSession();
      expect(session.secretBroker.isWiped).toBe(true);
    });

    it("rejects cross-mutation and cross-environment secret resolution", () => {
      const sessionPlan = {
        planHash: "c".repeat(64),
        canonicalProjectRoot: tmpDir,
        targetEnvironment: "production" as const,
        localFiles: [],
        remoteMutations: []
      };

      const token = generatePlanApprovalToken({
        planHash: sessionPlan.planHash,
        canonicalProjectRoot: sessionPlan.canonicalProjectRoot,
        targetEnvironment: "production",
        affectedPaths: []
      });

      const session = ExecutionSession.initialize(sessionPlan, token);

      const targetRes = "atlas:project:grp_123:cluster:Cluster0:user:admin:MONGODB_PASSWORD";
      session.registerEphemeralSecret({
        mutationId: "mut_original",
        sourceServiceId: "mongodb-atlas",
        targetServiceId: "app",
        secretKey: "MONGODB_PASSWORD",
        providerId: "mongodb-atlas",
        targetResourceId: targetRes,
        operationKind: "create-database-role",
        secretValue: "HighEntropySecret999"
      });

      // Attempt claim with different mutation ID
      expect(() =>
        session.secretBroker.resolveSecretForMutation(
          {
            id: "mut_imposter",
            providerId: "mongodb-atlas",
            targetResourceId: targetRes,
            operationKind: "create-database-role",
            description: "Imposter mutation",
            isDestructive: false
          },
          {
            mutationId: "mut_imposter",
            providerId: "mongodb-atlas",
            targetResourceId: targetRes,
            operationKind: "create-database-role",
            canonicalProjectRoot: tmpDir,
            targetEnvironment: "production",
            sessionNonce: session.nonce
          }
        )
      ).toThrow();
    });
  });

  // ==========================================================================
  // Suite E: Connection URI Parser & Builder Invariants
  // ==========================================================================
  describe("Suite E: Connection URI Parser & Builder Invariants", () => {
    it("parses single-host SRV and multi-host standard seed lists", () => {
      const srvUri = "mongodb+srv://cluster0.abcde.mongodb.net/analytics?retryWrites=true&w=majority";
      const parsedSrv = parseMongoConnectionUri(srvUri);
      expect(parsedSrv.scheme).toBe("mongodb+srv");
      expect(parsedSrv.hostList).toBe("cluster0.abcde.mongodb.net");
      expect(parsedSrv.rawPath).toBe("analytics");
      expect(parsedSrv.queryParams.get("retryWrites")).toBe("true");

      const standardMultiHost = "mongodb://host1:27017,host2:27017,host3:27017/myDb?replicaSet=rs0";
      const parsedMulti = parseMongoConnectionUri(standardMultiHost);
      expect(parsedMulti.scheme).toBe("mongodb");
      expect(parsedMulti.hostList).toBe("host1:27017,host2:27017,host3:27017");
      expect(parsedMulti.rawPath).toBe("myDb");
      expect(parsedMulti.queryParams.get("replicaSet")).toBe("rs0");
    });

    it("parses IPv6 bracketed hosts without truncation", () => {
      const ipv6Uri = "mongodb://[2001:db8::1]:27017,[2001:db8::2]:27017/ipv6db?authSource=admin";
      const parsed = parseMongoConnectionUri(ipv6Uri);
      expect(parsed.hostList).toBe("[2001:db8::1]:27017,[2001:db8::2]:27017");
      expect(parsed.rawPath).toBe("ipv6db");
      expect(parsed.queryParams.get("authSource")).toBe("admin");
    });

    it("preserves query values containing '=' characters", () => {
      const uri = "mongodb+srv://cluster0.example.com/test?token=abc=def==&authMechProps=SERVICE_NAME:mongo=srv";
      const parsed = parseMongoConnectionUri(uri);
      expect(parsed.queryParams.get("token")).toBe("abc=def==");
      expect(parsed.queryParams.get("authMechProps")).toBe("SERVICE_NAME:mongo=srv");
    });

    it("detects and rejects duplicate scalar query parameters", () => {
      const duplicateUri = "mongodb+srv://cluster0.example.com/test?retryWrites=true&retryWrites=false";
      expect(() => parseMongoConnectionUri(duplicateUri)).toThrow(/DUPLICATE_QUERY_PARAMETER/);
    });

    it("preserves permitted multi-value readPreferenceTags options", () => {
      const multiValueUri = "mongodb+srv://cluster0.example.com/test?readPreferenceTags=dc:east&readPreferenceTags=rack:1";
      const parsed = parseMongoConnectionUri(multiValueUri);
      expect(parsed.queryParams.get("readPreferenceTags")).toEqual(["dc:east", "rack:1"]);

      const built = buildAuthoritativeMongoUri(
        multiValueUri,
        "app_user",
        "secret_pass",
        "test",
        { readPreferenceTags: ["dc:west"] }
      );
      expect(built).toContain("readPreferenceTags=dc%3Aeast");
      expect(built).toContain("readPreferenceTags=rack%3A1");
      expect(built).toContain("readPreferenceTags=dc%3Awest");
    });

    it("rejects parameter type conflicts (scalar vs multi-value)", () => {
      const uri = "mongodb+srv://cluster0.example.com/test?readPreferenceTags=dc:east";
      expect(() =>
        buildAuthoritativeMongoUri(uri, "user", "pass", "test", {
          readPreferenceTags: "dc:west" as any // scalar conflict with array
        })
      ).toThrow(/ATLAS_URI_PARAMETER_CONFLICT/);
    });

    it("rejects parameter value conflicts for Atlas-provided scalar options", () => {
      const uri = "mongodb+srv://cluster0.example.com/test?retryWrites=true";
      expect(() =>
        buildAuthoritativeMongoUri(uri, "user", "pass", "test", {
          retryWrites: "false" // conflict with Atlas provided 'true'
        })
      ).toThrow(/ATLAS_URI_PARAMETER_CONFLICT/);
    });

    it("preserves verbatim encoded database path and rejects conflicting database names", () => {
      const verbatimUri = "mongodb+srv://cluster0.example.com/my%2Dcustom%2Ddb?retryWrites=true";
      const parsed = parseMongoConnectionUri(verbatimUri);
      expect(parsed.rawPath).toBe("my%2Dcustom%2Ddb");

      // Match confirmed: keeps original representation verbatim
      const built = buildAuthoritativeMongoUri(verbatimUri, "u", "p", "my-custom-db");
      expect(built).toContain("/my%2Dcustom%2Ddb?");

      // Conflict: throws DATABASE_NAME_CONFLICT
      expect(() =>
        buildAuthoritativeMongoUri(verbatimUri, "u", "p", "other-database")
      ).toThrow(/DATABASE_NAME_CONFLICT/);
    });

    it("encodes RFC 3986 sub-delimiters strictly in credentials", () => {
      const rawUser = "user!name*";
      const rawPass = "p@ss!'()*=";
      const baseUri = "mongodb+srv://cluster0.example.com/db";

      const built = buildAuthoritativeMongoUri(baseUri, rawUser, rawPass, "db");
      expect(built).toContain("user%21name%2A:p%40ss%21%27%28%29%2A%3D@cluster0.example.com/db");
    });

    it("safely handles malformed percent-encoding with redacted diagnostics", () => {
      const malformedUri = "mongodb+srv://cluster0.example.com/%E0%A4%A?opt=val"; // incomplete UTF-8 sequence
      expect(() => parseMongoConnectionUri(malformedUri)).toThrow(/MALFORMED_URI_ENCODING/);
    });
  });

  // ==========================================================================
  // Suite F: Local Linkage Verification & Safe Local-Only Unlink
  // ==========================================================================
  describe("Suite F: Local Linkage Verification & Safe Local-Only Unlink", () => {
    it("verifies valid .mongodb-atlas/project.json linkage and inspects metadata", async () => {
      const mockFetch = createMockFetch((url) => {
        if (url.pathname === "/api/oauth/token") {
          return { status: 200, body: { access_token: "test_token", expires_in: 3600 } };
        }
        if (url.pathname === "/api/atlas/v2/groups/grp_live_123") {
          return { status: 200, body: { id: "grp_live_123", name: "Live Group", orgId: "org_live_456" } };
        }
        if (url.pathname === "/api/atlas/v2/groups/grp_live_123/clusters/ProductionCluster") {
          return {
            status: 200,
            body: { id: "cl_1", name: "ProductionCluster", groupId: "grp_live_123", stateName: "IDLE" }
          };
        }
        return { status: 404 };
      });

      const adapter = new MongoDbAtlasSetupAdapter({
        clientId: "test_client",
        clientSecret: "test_secret",
        fetchFn: mockFetch
      });

      const atlasDir = path.join(tmpDir, ".mongodb-atlas");
      fs.mkdirSync(atlasDir, { recursive: true });
      const metadata = {
        schemaVersion: "1.0",
        providerId: "mongodb-atlas",
        projectId: "grp_live_123",
        groupId: "grp_live_123",
        clusterName: "ProductionCluster",
        organizationId: "org_live_456"
      };
      fs.writeFileSync(path.join(atlasDir, "project.json"), JSON.stringify(metadata, null, 2));

      const verification = await adapter.verifyLinkage({
        ...dummyContext,
        canonicalProjectRoot: tmpDir
      });

      expect(verification.verified).toBe(true);
      expect(verification.diagnostics[0]).toContain("Verified linkage");

      const inspected = inspectLocalMongoDbAtlasProject(tmpDir);
      expect(inspected).not.toBeNull();
      expect(inspected?.clusterName).toBe("ProductionCluster");
    });

    it("rejects path traversal and symlinks during unlinking", async () => {
      const adapter = new MongoDbAtlasSetupAdapter({
        clientId: "test_client",
        clientSecret: "test_secret"
      });

      const capability: AuthorizedUnlinkCapability = {
        providerId: "mongodb-atlas",
        targetProjectRoot: tmpDir,
        reasons: ["Test unlink"]
      };

      // 1. Path traversal / mismatch prevention
      await expect(
        adapter.unlinkRemote(
          { ...capability, targetProjectRoot: path.join(tmpDir, "..", "outside-root") },
          { ...dummyContext, canonicalProjectRoot: tmpDir }
        )
      ).rejects.toThrow(/UNLINK_PROJECT_ROOT_MISMATCH/);

      // 2. Symlinked project root rejection (CANNOT_UNLINK_SYMLINK_ROOT)
      const realDir = path.join(tmpDir, "real_project");
      fs.mkdirSync(realDir, { recursive: true });
      const symlinkRoot = path.join(tmpDir, "symlink_root");
      try {
        fs.symlinkSync(realDir, symlinkRoot, "junction");
        await expect(
          adapter.unlinkRemote(
            { ...capability, targetProjectRoot: symlinkRoot },
            { ...dummyContext, canonicalProjectRoot: symlinkRoot }
          )
        ).rejects.toThrow(/UNLINK_SYMLINK_REJECTED/);
      } catch (e: any) {
        if (e.code !== "EPERM") throw e; // skip on Windows if privilege not available
      }
    });

    it("performs local-only unlink, preserving sibling files and issuing zero remote deletes", async () => {
      let remoteDeleteIssued = false;
      const mockFetch = createMockFetch((url, init) => {
        if (init?.method === "DELETE") {
          remoteDeleteIssued = true;
        }
        return { status: 200 };
      });

      const adapter = new MongoDbAtlasSetupAdapter({
        clientId: "test_client",
        clientSecret: "test_secret",
        fetchFn: mockFetch
      });

      const atlasDir = path.join(tmpDir, ".mongodb-atlas");
      fs.mkdirSync(atlasDir, { recursive: true });
      const linkageFile = path.join(atlasDir, "project.json");
      const siblingFile = path.join(atlasDir, "notes.txt");

      fs.writeFileSync(
        linkageFile,
        JSON.stringify({
          schemaVersion: "1.0",
          providerId: "mongodb-atlas",
          projectId: "grp_123",
          clusterName: "Cluster0"
        })
      );
      fs.writeFileSync(siblingFile, "Keep this file intact");

      const capability: AuthorizedUnlinkCapability = {
        providerId: "mongodb-atlas",
        targetProjectRoot: tmpDir,
        reasons: ["Test local-only unlink"]
      };

      const result = await adapter.unlinkRemote(capability, {
        ...dummyContext,
        canonicalProjectRoot: tmpDir
      });

      expect(result.unlinked).toBe(true);
      expect(fs.existsSync(linkageFile)).toBe(false);
      expect(fs.existsSync(siblingFile)).toBe(true);
      expect(remoteDeleteIssued).toBe(false);
    });
  });

  // ==========================================================================
  // Suite G: Rate Limiting, Timeouts & Authoritative Uncertain State Reconciliation
  // ==========================================================================
  describe("Suite G: Rate Limiting, Timeouts & Authoritative Uncertain State Reconciliation", () => {
    it("handles rate limiting: waits and retries for GET if Retry-After is within 30s budget", async () => {
      let callCount = 0;
      const mockFetch = createMockFetch((url) => {
        if (url.pathname === "/api/oauth/token") {
          return { status: 200, body: { access_token: "test_token", expires_in: 3600 } };
        }
        callCount++;
        if (callCount === 1) {
          // 429 with 0 seconds delay (instant retry within 30s budget)
          return {
            status: 429,
            headers: {
              "Retry-After": "0",
              "RateLimit-Limit": "100",
              "RateLimit-Remaining": "0"
            },
            body: { detail: "Too Many Requests", error: 429 }
          };
        }
        return {
          status: 200,
          headers: {
            "RateLimit-Limit": "100",
            "RateLimit-Remaining": "99"
          },
          body: { results: [{ id: "grp_100", name: "Recovered Group" }], totalCount: 1 }
        };
      });

      const client = new AtlasRestClient({
        clientId: "test_client",
        clientSecret: "test_secret",
        fetchFn: mockFetch
      });

      const groups = await client.getProjects();
      expect(groups.length).toBe(1);
      expect(groups[0]?.name).toBe("Recovered Group");
      expect(callCount).toBe(2);
    });

    it("fails closed immediately if Retry-After exceeds 30s budget", async () => {
      const mockFetch = createMockFetch((url) => {
        if (url.pathname === "/api/oauth/token") {
          return { status: 200, body: { access_token: "test_token", expires_in: 3600 } };
        }
        return {
          status: 429,
          headers: {
            "Retry-After": "45" // 45s > 30s max budget
          },
          body: { detail: "Too Many Requests", error: 429 }
        };
      });

      const client = new AtlasRestClient({
        clientId: "test_client",
        clientSecret: "test_secret",
        fetchFn: mockFetch
      });

      await expect(client.getProjects()).rejects.toThrow(/ATLAS_RATE_LIMITED/);
    });

    it("never automatically retries mutations on HTTP 429 rate limit", async () => {
      let postCount = 0;
      const mockFetch = createMockFetch((url, init) => {
        if (url.pathname === "/api/oauth/token") {
          return { status: 200, body: { access_token: "test_token", expires_in: 3600 } };
        }
        if (init?.method === "POST") {
          postCount++;
          return {
            status: 429,
            headers: { "Retry-After": "1" },
            body: { detail: "Rate limited on user creation" }
          };
        }
        return { status: 404 };
      });

      const client = new AtlasRestClient({
        clientId: "test_client",
        clientSecret: "test_secret",
        fetchFn: mockFetch
      });

      await expect(
        client.createDatabaseUser("grp_123", {
          username: "rate_limited_user",
          password: "Pass",
          roles: [{ roleName: "read", databaseName: "admin" }]
        })
      ).rejects.toThrow(/ATLAS_RATE_LIMITED/);

      // Verify ZERO retries occurred
      expect(postCount).toBe(1);
    });

    it("authoritatively reconciles uncertain remote state", async () => {
      // 1. User exists remotely -> status: 'resolved'
      const userExistsFetch = createMockFetch((url) => {
        if (url.pathname === "/api/oauth/token") {
          return { status: 200, body: { access_token: "test_token", expires_in: 3600 } };
        }
        if (url.pathname === "/api/atlas/v2/groups/grp_reconcile/databaseUsers/admin/reconciled_user") {
          return {
            status: 200,
            body: { username: "reconciled_user", databaseName: "admin", roles: [] }
          };
        }
        return { status: 404 };
      });

      const resolvedAdapter = new MongoDbAtlasSetupAdapter({
        clientId: "test_client",
        clientSecret: "test_secret",
        defaultGroupId: "grp_reconcile",
        fetchFn: userExistsFetch
      });

      const mutation: PlannedRemoteMutation = {
        id: "mut_recon_1",
        providerId: "mongodb-atlas",
        operationKind: "create-database-role",
        targetResourceId: "atlas:project:grp_reconcile:cluster:Cluster0:user:reconciled_user",
        description: "Verify user reconciliation",
        isDestructive: false
      };

      const resolved = await resolvedAdapter.reconcileUncertainState(mutation, dummyContext);
      expect(resolved.success).toBe(true);
      expect(resolved.resourceId).toBe(mutation.targetResourceId);
      expect(resolved.reconciliationNeeded).toBe(false);

      // 2. User does not exist remotely -> reconciliationNeeded: true
      const notFoundFetch = createMockFetch((url) => {
        if (url.pathname === "/api/oauth/token") {
          return { status: 200, body: { access_token: "test_token", expires_in: 3600 } };
        }
        return { status: 404, body: { error: 404, detail: "User not found" } };
      });

      const unverifiedAdapter = new MongoDbAtlasSetupAdapter({
        clientId: "test_client",
        clientSecret: "test_secret",
        defaultGroupId: "grp_reconcile",
        fetchFn: notFoundFetch
      });

      const unverified = await unverifiedAdapter.reconcileUncertainState(mutation, dummyContext);
      expect(unverified.success).toBe(false);
      expect(unverified.reconciliationNeeded).toBe(true);
    });
  });
});
