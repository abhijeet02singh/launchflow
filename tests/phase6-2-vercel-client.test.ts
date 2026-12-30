import { describe, expect, it, beforeEach } from "vitest";
import { ProviderError } from "@launchflow/core";
import {
  MockHttpTransport,
  VercelRestClient,
  type CreateDeploymentInput,
  type HttpResponse
} from "@launchflow/providers";
import { createLogger } from "@launchflow/logger";

describe("Phase 6.2 - Vercel REST Client", () => {
  let mockTransport: MockHttpTransport;
  const mockToken = "vcp_secret_token_1234567890abcdef";
  const mockProjectId = "prj_mock_project_123";
  const mockTeamId = "team_mock_123";

  beforeEach(() => {
    mockTransport = new MockHttpTransport();
  });

  function createClient(overrides: Partial<ConstructorParameters<typeof VercelRestClient>[0]> = {}): VercelRestClient {
    return new VercelRestClient({
      token: mockToken,
      projectId: mockProjectId,
      teamId: mockTeamId,
      transport: mockTransport,
      initialRetryDelayMs: 10,
      maxRetryDelayMs: 50,
      maxRetries: 2,
      timeoutMs: 500,
      logger: createLogger({ silent: true }),
      ...overrides
    });
  }

  describe("Authentication & Header Redaction", () => {
    it("fails construction when VERCEL_TOKEN is missing or empty", () => {
      expect(() => new VercelRestClient({ token: "" })).toThrow(ProviderError);
      expect(() => new VercelRestClient({ token: "   " })).toThrow(ProviderError);
    });

    it("attaches Authorization Bearer header without leaking the token in logs or error messages", async () => {
      mockTransport.onGet("/v13/deployments/dpl_123", (req) => {
        expect(req.headers["Authorization"]).toBe(`Bearer ${mockToken}`);
        return {
          statusCode: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "dpl_123",
            name: "web-app",
            url: "web-app.vercel.app",
            readyState: "READY"
          })
        };
      });

      const client = createClient();
      const res = await client.getDeployment("dpl_123");
      expect(res.id).toBe("dpl_123");
      expect(res.readyState).toBe("READY");

      // Verify redact method scrubs secret token
      const rawText = `Error calling https://api.vercel.com/v13/deployments with token ${mockToken}`;
      const redacted = client.redact(rawText);
      expect(redacted).not.toContain(mockToken);
      expect(redacted).toContain("[REDACTED_VERCEL_TOKEN]");
    });
  });

  describe("Successful REST Operations", () => {
    it("creates a deployment with injected launchflow intent metadata", async () => {
      mockTransport.onPost("/v13/deployments", (req) => {
        const payload = JSON.parse(req.body || "{}");
        expect(payload.name).toBe("my-app");
        expect(payload.target).toBe("production");
        expect(payload.meta.launchflowIntentId).toBe("intent-uuid-123");
        expect(payload.meta.launchflowRequestFingerprint).toBe("fingerprint-sha256");

        return {
          statusCode: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "dpl_new_456",
            name: "my-app",
            url: "my-app.vercel.app",
            readyState: "INITIALIZING",
            meta: payload.meta
          })
        };
      });

      const client = createClient();
      const input: CreateDeploymentInput = {
        name: "my-app",
        projectId: mockProjectId,
        target: "production",
        meta: {
          launchflowIntentId: "intent-uuid-123",
          launchflowRequestFingerprint: "fingerprint-sha256"
        }
      };

      const result = await client.createDeployment(input);
      expect(result.id).toBe("dpl_new_456");
      expect(result.readyState).toBe("INITIALIZING");
      expect(result.meta?.launchflowIntentId).toBe("intent-uuid-123");
    });

    it("fetches deployment status by ID", async () => {
      mockTransport.onGet("/v13/deployments/dpl_active", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "dpl_active",
          url: "active.vercel.app",
          readyState: "BUILDING"
        })
      }));

      const client = createClient();
      const result = await client.getDeployment("dpl_active");
      expect(result.id).toBe("dpl_active");
      expect(result.readyState).toBe("BUILDING");
    });

    it("lists deployments with intentId metadata query filter", async () => {
      mockTransport.onGet("/v6/deployments", (req) => {
        expect(req.url).toContain("meta-launchflowIntentId=intent-uuid-123");
        expect(req.url).toContain(`projectId=${mockProjectId}`);

        return {
          statusCode: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            deployments: [
              {
                id: "dpl_found_789",
                url: "reconciled.vercel.app",
                readyState: "READY",
                meta: {
                  launchflowIntentId: "intent-uuid-123"
                }
              }
            ]
          })
        };
      });

      const client = createClient();
      const result = await client.listDeployments({
        meta: { launchflowIntentId: "intent-uuid-123" }
      });

      expect(result.deployments).toHaveLength(1);
      expect(result.deployments[0].id).toBe("dpl_found_789");
    });

    it("cancels an in-flight deployment", async () => {
      mockTransport.onPatch("/v12/deployments/dpl_to_cancel/cancel", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "dpl_to_cancel",
          url: "cancelled.vercel.app",
          readyState: "CANCELED"
        })
      }));

      const client = createClient();
      const result = await client.cancelDeployment("dpl_to_cancel");
      expect(result.id).toBe("dpl_to_cancel");
      expect(result.readyState).toBe("CANCELED");
    });

    it("assigns an alias to an existing deployment for rollback", async () => {
      mockTransport.onPost("/v2/deployments/dpl_target/aliases", (req) => {
        const parsed = JSON.parse(req.body || "{}");
        expect(parsed.alias).toBe("prod.myapp.com");

        return {
          statusCode: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            uid: "al_restore_999",
            alias: "prod.myapp.com",
            deploymentId: "dpl_target"
          })
        };
      });

      const client = createClient();
      const result = await client.assignAlias("dpl_target", "prod.myapp.com");
      expect(result.uid).toBe("al_restore_999");
      expect(result.alias).toBe("prod.myapp.com");
    });
  });

  describe("Error Handling & Schema Validation", () => {
    it("handles HTTP 401/403 without retrying and throws PROVIDER_AUTHENTICATION_FAILED", async () => {
      let callCount = 0;
      mockTransport.onGet("/v13/deployments/dpl_secret", () => {
        callCount++;
        return {
          statusCode: 403,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            error: { code: "FORBIDDEN", message: "Invalid team permissions" }
          })
        };
      });

      const client = createClient();
      await expect(client.getDeployment("dpl_secret")).rejects.toThrow(ProviderError);
      expect(callCount).toBe(1); // Never retried

      try {
        await client.getDeployment("dpl_secret");
      } catch (err: unknown) {
        const pErr = err as ProviderError;
        expect(pErr.providerErrorCode).toBe("PROVIDER_AUTHENTICATION_FAILED");
        expect(pErr.message).toContain("403");
        expect(pErr.message).not.toContain(mockToken);
      }
    });

    it("handles HTTP 404 without retrying and throws PROVIDER_CONFIG_INVALID", async () => {
      let callCount = 0;
      mockTransport.onGet("/v13/deployments/dpl_missing", () => {
        callCount++;
        return {
          statusCode: 404,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            error: { code: "NOT_FOUND", message: "Deployment not found" }
          })
        };
      });

      const client = createClient();
      await expect(client.getDeployment("dpl_missing")).rejects.toThrow(ProviderError);
      expect(callCount).toBe(1); // Never retried

      try {
        await client.getDeployment("dpl_missing");
      } catch (err: unknown) {
        const pErr = err as ProviderError;
        expect(pErr.providerErrorCode).toBe("PROVIDER_CONFIG_INVALID");
      }
    });

    it("rejects invalid JSON responses with PROVIDER_TERMINAL_ERROR", async () => {
      mockTransport.onGet("/v13/deployments/dpl_corrupted", () => ({
        statusCode: 200,
        headers: { "content-type": "text/html" },
        body: "<html><head><title>502 Bad Gateway</title></head><body>Bad Gateway</body></html>"
      }));

      const client = createClient();
      await expect(client.getDeployment("dpl_corrupted")).rejects.toThrow(ProviderError);

      try {
        await client.getDeployment("dpl_corrupted");
      } catch (err: unknown) {
        const pErr = err as ProviderError;
        expect(pErr.providerErrorCode).toBe("PROVIDER_TERMINAL_ERROR");
        expect(pErr.message).toContain("invalid JSON");
      }
    });

    it("rejects schema mismatches with PROVIDER_CONFIG_INVALID", async () => {
      mockTransport.onGet("/v13/deployments/dpl_bad_schema", () => ({
        statusCode: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          // missing 'id' and 'url'
          status: "ok"
        })
      }));

      const client = createClient();
      await expect(client.getDeployment("dpl_bad_schema")).rejects.toThrow(ProviderError);

      try {
        await client.getDeployment("dpl_bad_schema");
      } catch (err: unknown) {
        const pErr = err as ProviderError;
        expect(pErr.providerErrorCode).toBe("PROVIDER_CONFIG_INVALID");
        expect(pErr.message).toContain("did not match expected schema");
      }
    });
  });

  describe("Retries, Backoff & Rate Limiting", () => {
    it("retries on HTTP 429 using Retry-After header and succeeds", async () => {
      let callCount = 0;
      mockTransport.onGet("/v13/deployments/dpl_rate_limited", () => {
        callCount++;
        if (callCount === 1) {
          return {
            statusCode: 429,
            headers: {
              "content-type": "application/json",
              "retry-after": "0" // 0 seconds
            },
            body: JSON.stringify({ error: { code: "RATE_LIMITED", message: "Too many requests" } })
          };
        }
        return {
          statusCode: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "dpl_rate_limited",
            url: "ok.vercel.app",
            readyState: "READY"
          })
        };
      });

      const client = createClient();
      const res = await client.getDeployment("dpl_rate_limited");
      expect(res.id).toBe("dpl_rate_limited");
      expect(callCount).toBe(2);
    });

    it("retries on transient HTTP 502/503/504 errors on idempotent operations", async () => {
      let callCount = 0;
      mockTransport.onGet("/v13/deployments/dpl_server_err", () => {
        callCount++;
        if (callCount < 3) {
          return {
            statusCode: 503,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ error: { code: "SERVICE_UNAVAILABLE", message: "Backing down" } })
          };
        }
        return {
          statusCode: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "dpl_server_err",
            url: "healed.vercel.app",
            readyState: "READY"
          })
        };
      });

      const client = createClient();
      const res = await client.getDeployment("dpl_server_err");
      expect(res.id).toBe("dpl_server_err");
      expect(callCount).toBe(3);
    });

    it("retries on transient network errors on idempotent operations", async () => {
      let callCount = 0;
      mockTransport.onGet("/v13/deployments/dpl_net_err", () => {
        callCount++;
        if (callCount === 1) {
          throw new Error("ECONNRESET: socket hang up");
        }
        return {
          statusCode: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "dpl_net_err",
            url: "recovered.vercel.app",
            readyState: "READY"
          })
        };
      });

      const client = createClient();
      const res = await client.getDeployment("dpl_net_err");
      expect(res.id).toBe("dpl_net_err");
      expect(callCount).toBe(2);
    });

    it("fails with PROVIDER_TRANSIENT_ERROR when max retries are exhausted", async () => {
      let callCount = 0;
      mockTransport.onGet("/v13/deployments/dpl_persistent_err", () => {
        callCount++;
        return {
          statusCode: 504,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ error: { code: "GATEWAY_TIMEOUT", message: "Gateway timed out" } })
        };
      });

      const client = createClient({ maxRetries: 2 });
      await expect(client.getDeployment("dpl_persistent_err")).rejects.toThrow(ProviderError);
      expect(callCount).toBe(3); // 1 initial + 2 retries
    });
  });

  describe("AbortSignal & Timeout Behavior", () => {
    it("aborts execution immediately when AbortSignal is triggered", async () => {
      const controller = new AbortController();
      controller.abort();

      const client = createClient();
      await expect(
        client.getDeployment("dpl_aborted", { signal: controller.signal })
      ).rejects.toThrow("AbortSignal");
    });
  });

  describe("Project Metadata & Git Link Operations", () => {
    it("fetches and parses project metadata including connected Git link and repoId", async () => {
      mockTransport.onGet(`/v9/projects/${mockProjectId}`, (req) => {
        expect(req.headers["Authorization"]).toBe(`Bearer ${mockToken}`);
        expect(req.url).toContain(`teamId=${mockTeamId}`);
        return {
          statusCode: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: mockProjectId,
            name: "launchflow-vercel-sandbox",
            accountId: mockTeamId,
            framework: "vite",
            link: {
              type: "github",
              repo: "launchflow-vercel-sandbox",
              repoId: 1448691567,
              org: "abhijeet02singh",
              productionBranch: "main"
            }
          })
        };
      });

      const client = createClient();
      const project = await client.getProject();
      expect(project.id).toBe(mockProjectId);
      expect(project.name).toBe("launchflow-vercel-sandbox");
      expect(project.link).toBeDefined();
      expect(project.link?.type).toBe("github");
      expect(project.link?.repoId).toBe(1448691567);
      expect(project.link?.org).toBe("abhijeet02singh");
      expect(project.link?.repo).toBe("launchflow-vercel-sandbox");
    });

    it("throws PROVIDER_CONFIG_INVALID when fetching project metadata with no projectId configured", async () => {
      const client = createClient({ projectId: undefined });
      await expect(client.getProject("")).rejects.toThrow("projectId is not configured");
    });

    it("retries getProject on transient 503 error and recovers", async () => {
      let attempts = 0;
      mockTransport.onGet(`/v9/projects/${mockProjectId}`, () => {
        attempts++;
        if (attempts === 1) {
          return {
            statusCode: 503,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ error: { code: "SERVICE_UNAVAILABLE", message: "Service unavailable" } })
          };
        }
        return {
          statusCode: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: mockProjectId,
            name: "launchflow-vercel-sandbox",
            link: {
              type: "github",
              repo: "launchflow-vercel-sandbox",
              repoId: "1448691567",
              org: "abhijeet02singh"
            }
          })
        };
      });

      const client = createClient();
      const project = await client.getProject();
      expect(attempts).toBe(2);
      expect(project.id).toBe(mockProjectId);
      expect(project.link?.repoId).toBe("1448691567");
    });

    it("serializes gitSource with repoId when creating a deployment", async () => {
      let capturedPayload: any;
      mockTransport.onPost("/v13/deployments", (req) => {
        capturedPayload = JSON.parse(req.body || "{}");
        return {
          statusCode: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "dpl_with_repoid",
            url: "my-app.vercel.app",
            readyState: "INITIALIZING"
          })
        };
      });

      const client = createClient();
      await client.createDeployment({
        name: "launchflow-vercel-sandbox",
        projectId: mockProjectId,
        target: "preview",
        gitSource: {
          type: "github",
          ref: "test/vercel-validation",
          sha: "35bcc38d225b52fe07e93af634006a8944e15753",
          repoId: 1448691567
        },
        meta: {
          launchflowIntentId: "intent-123",
          githubRepoId: "1448691567"
        }
      });

      expect(capturedPayload.gitSource).toBeDefined();
      expect(capturedPayload.gitSource.type).toBe("github");
      expect(capturedPayload.gitSource.ref).toBe("test/vercel-validation");
      expect(capturedPayload.gitSource.sha).toBe("35bcc38d225b52fe07e93af634006a8944e15753");
      expect(capturedPayload.gitSource.repoId).toBe(1448691567);
      expect(capturedPayload.meta.githubRepoId).toBe("1448691567");
    });
  });

  describe("CRITICAL: Deployment POST Duplicate Prevention Invariant", () => {
    it("never automatically retries a deployment POST request on network error and fails closed with REMOTE_DEPLOYMENT_RECONCILIATION_REQUIRED", async () => {
      let postCallCount = 0;
      mockTransport.onPost("/v13/deployments", () => {
        postCallCount++;
        throw new Error("ECONNRESET: connection reset by peer during POST");
      });

      const client = createClient({ maxRetries: 3 });
      const input: CreateDeploymentInput = {
        name: "test-app",
        projectId: mockProjectId,
        target: "production",
        meta: { launchflowIntentId: "intent-crucial-999" }
      };

      await expect(client.createDeployment(input)).rejects.toThrow(ProviderError);

      // Must be called EXACTLY ONCE: never auto-retried!
      expect(postCallCount).toBe(1);

      try {
        await client.createDeployment(input);
      } catch (err: unknown) {
        const pErr = err as ProviderError;
        expect(pErr.providerErrorCode).toBe("REMOTE_DEPLOYMENT_RECONCILIATION_REQUIRED");
        expect(pErr.message).toContain("Reconciliation is required");
      }
    });

    it("never automatically retries a deployment POST request on HTTP 500/502/503/504", async () => {
      let postCallCount = 0;
      mockTransport.onPost("/v13/deployments", () => {
        postCallCount++;
        return {
          statusCode: 502,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ error: { code: "BAD_GATEWAY", message: "Bad Gateway" } })
        };
      });

      const client = createClient({ maxRetries: 3 });
      const input: CreateDeploymentInput = {
        name: "test-app",
        projectId: mockProjectId,
        target: "production"
      };

      await expect(client.createDeployment(input)).rejects.toThrow(ProviderError);
      // Strictly single-attempt
      expect(postCallCount).toBe(1);
    });
  });
});
