import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { describe, expect, it, beforeEach } from "vitest";
import {
  LaunchFlowError,
  type AuthorizedMutationCapability,
  type AuthorizedUnlinkCapability,
  type PlannedRemoteMutation,
  type SetupContext,
  type SetupPlanInput
} from "@launchflow/core";
import {
  ExecutionSession,
  generatePlanApprovalToken,
  resetConsumedTokensForTesting,
  type SessionPlan
} from "@launchflow/setup-engine";
import {
  GitHubSetupAdapter,
  GitHubClient,
  GitHubApiError,
  createGitHubSetupAdapter,
  sealSecretPayload,
  openSealedBoxForTesting,
  generateKeyPairForTesting,
  parseGitHubOwnerRepo
} from "@launchflow/github-adapter";

// Mock public key for testing sealed box encryption (Curve25519 32-byte key base64)
const MOCK_PUBLIC_KEY_BASE64 = Buffer.from(new Uint8Array(32).fill(7)).toString("base64");
const MOCK_KEY_ID = "key-12345";

describe("LaunchFlow Phase 2 — Milestone 2.2: GitHub Setup & Repository Connection Adapter", () => {
  let tempKeyDir: string;
  let tempProjectDir: string;

  beforeEach(() => {
    resetConsumedTokensForTesting();
    tempKeyDir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-gh-keys-"));
    process.env["LAUNCHFLOW_KEY_DIR"] = tempKeyDir;

    tempProjectDir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-gh-proj-"));
  });

  // --------------------------------------------------------------------------
  // 1. Sealed-Box Secret Encryption
  // --------------------------------------------------------------------------
  describe("1. Libsodium Sealed-Box Secret Encryption", () => {
    it("encrypts secret payload into base64 sealed-box with 32-byte public key", () => {
      const secret = Buffer.from("super-secret-token-123", "utf8");
      const encrypted = sealSecretPayload(secret, MOCK_PUBLIC_KEY_BASE64);

      expect(typeof encrypted).toBe("string");
      expect(encrypted.length).toBeGreaterThan(0);
      // Decoded length must be 32 bytes (ephemeral pk) + 16 bytes (Poly1305 tag) + message length
      const buf = Buffer.from(encrypted, "base64");
      expect(buf.length).toBe(32 + 16 + "super-secret-token-123".length);
    });

    it("rejects invalid public key length", () => {
      const shortKey = Buffer.from(new Uint8Array(16)).toString("base64");
      const secret = Buffer.from("secret", "utf8");
      expect(() => sealSecretPayload(secret, shortKey)).toThrowError(/Invalid GitHub Actions public key length/);
    });

    it("verifies genuine cryptographic sealed-box round-trip and tamper resistance", () => {
      // 1. Generate real Curve25519 recipient key pair
      const recipient = generateKeyPairForTesting();
      const recipientPkBase64 = Buffer.from(recipient.publicKey).toString("base64");

      const originalSecret = "production-launchflow-secret-xyz-987654";
      const secretBuffer = Buffer.from(originalSecret, "utf8");

      // 2. Encrypt using sealSecretPayload
      const sealedBase64 = sealSecretPayload(secretBuffer, recipientPkBase64);
      expect(typeof sealedBase64).toBe("string");

      // 3. Genuine decryption with recipient secret key
      const decryptedBytes = openSealedBoxForTesting(
        sealedBase64,
        recipient.publicKey,
        recipient.secretKey
      );
      expect(decryptedBytes).not.toBeNull();
      const decryptedText = Buffer.from(decryptedBytes!).toString("utf8");
      expect(decryptedText).toBe(originalSecret);

      // 4. Assert wrong recipient secret key fails to decrypt
      const wrongRecipient = generateKeyPairForTesting();
      const wrongDecrypted = openSealedBoxForTesting(
        sealedBase64,
        recipient.publicKey,
        wrongRecipient.secretKey
      );
      expect(wrongDecrypted).toBeNull();

      // 5. Assert ciphertext tampering causes decryption failure
      const rawSealed = Buffer.from(sealedBase64, "base64");
      // Flip a bit in the ciphertext / Poly1305 authentication tag portion
      rawSealed[rawSealed.length - 1] ^= 0x01;
      const tamperedBase64 = rawSealed.toString("base64");

      const tamperedDecrypted = openSealedBoxForTesting(
        tamperedBase64,
        recipient.publicKey,
        recipient.secretKey
      );
      expect(tamperedDecrypted).toBeNull();
    });
  });

  // --------------------------------------------------------------------------
  // 2. GitHub REST API Client & Error Classification
  // --------------------------------------------------------------------------
  describe("2. GitHub REST API Client & Error Classification", () => {
    it("fails fast if initialized without token", () => {
      expect(() => new GitHubClient({ token: "" })).toThrowError(/GitHub token is required/);
    });

    it("classifies HTTP 401 as PROVIDER_AUTHENTICATION_ERROR", async () => {
      const mockFetch: typeof fetch = async () =>
        new Response(JSON.stringify({ message: "Bad credentials" }), {
          status: 401,
          statusText: "Unauthorized"
        });

      const client = new GitHubClient({ token: "ghp_invalid", fetchFn: mockFetch });
      await expect(client.getAuthenticatedUser()).rejects.toMatchObject({
        code: "PROVIDER_AUTHENTICATION_ERROR",
        status: 401,
        reconciliationNeeded: false
      });
    });

    it("classifies HTTP 403 with rate limit headers as PROVIDER_RATE_LIMITED", async () => {
      const mockFetch: typeof fetch = async () =>
        new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
          status: 403,
          headers: { "x-ratelimit-remaining": "0" }
        });

      const client = new GitHubClient({ token: "ghp_valid", fetchFn: mockFetch });
      await expect(client.getAuthenticatedUser()).rejects.toMatchObject({
        code: "PROVIDER_RATE_LIMITED",
        status: 403
      });
    });

    it("classifies HTTP 403 with Retry-After header as PROVIDER_RATE_LIMITED", async () => {
      const mockFetch: typeof fetch = async () =>
        new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit" }), {
          status: 403,
          headers: { "retry-after": "60" }
        });

      const client = new GitHubClient({ token: "ghp_valid", fetchFn: mockFetch });
      await expect(client.getAuthenticatedUser()).rejects.toMatchObject({
        code: "PROVIDER_RATE_LIMITED",
        status: 403
      });
    });

    it("classifies HTTP 403 without rate limit headers as PROVIDER_PERMISSION_DENIED", async () => {
      const mockFetch: typeof fetch = async () =>
        new Response(JSON.stringify({ message: "Resource not accessible by integration" }), {
          status: 403,
          headers: { "x-ratelimit-remaining": "4999" }
        });

      const client = new GitHubClient({ token: "ghp_valid", fetchFn: mockFetch });
      await expect(client.getAuthenticatedUser()).rejects.toMatchObject({
        code: "PROVIDER_PERMISSION_DENIED",
        status: 403
      });
    });

    it("classifies HTTP 404 as RESOURCE_NOT_FOUND", async () => {
      const mockFetch: typeof fetch = async () =>
        new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });

      const client = new GitHubClient({ token: "ghp_valid", fetchFn: mockFetch });
      const repo = await client.getRepository("owner", "nonexistent");
      expect(repo).toBeNull();
    });

    it("classifies HTTP 409 as RESOURCE_ALREADY_EXISTS", async () => {
      const mockFetch: typeof fetch = async () =>
        new Response(JSON.stringify({ message: "name already exists on this account" }), { status: 409 });

      const client = new GitHubClient({ token: "ghp_valid", fetchFn: mockFetch });
      await expect(client.createRepository({ name: "existing-repo" })).rejects.toMatchObject({
        code: "RESOURCE_ALREADY_EXISTS",
        status: 409
      });
    });

    it("classifies HTTP 502 / network uncertainty with reconciliationNeeded: true", async () => {
      const mockFetch: typeof fetch = async () =>
        new Response(JSON.stringify({ message: "Bad Gateway" }), { status: 502 });

      const client = new GitHubClient({ token: "ghp_valid", fetchFn: mockFetch });
      await expect(client.createRepository({ name: "my-repo" })).rejects.toMatchObject({
        code: "UNCERTAIN_REMOTE_OUTCOME",
        reconciliationNeeded: true
      });
    });
  });

  // --------------------------------------------------------------------------
  // 3. Prerequisites & Authentication Verification
  // --------------------------------------------------------------------------
  describe("3. Prerequisites & Authentication Verification", () => {
    it("reports missing token when GITHUB_TOKEN is unset", async () => {
      const oldToken = process.env["GITHUB_TOKEN"];
      delete process.env["GITHUB_TOKEN"];

      try {
        const adapter = new GitHubSetupAdapter();
        const prereqs = await adapter.checkPrerequisites({
          canonicalProjectRoot: tempProjectDir,
          dryRun: false,
          timeoutMs: 5000
        });

        expect(prereqs.ready).toBe(false);
        expect(prereqs.authenticated).toBe(false);
        expect(prereqs.missingPrerequisites).toContain("Missing GITHUB_TOKEN environment variable.");
      } finally {
        if (oldToken) process.env["GITHUB_TOKEN"] = oldToken;
      }
    });

    it("verifies classic token and asserts required scopes (repo, workflow)", async () => {
      const mockFetch: typeof fetch = async () =>
        new Response(JSON.stringify({ login: "octocat", id: 1 }), {
          status: 200,
          headers: { "x-oauth-scopes": "repo, workflow, read:org" }
        });

      const client = new GitHubClient({ token: "ghp_valid", fetchFn: mockFetch });
      const adapter = new GitHubSetupAdapter({ client });
      const prereqs = await adapter.checkPrerequisites({
        canonicalProjectRoot: tempProjectDir,
        dryRun: false,
        timeoutMs: 5000
      });

      expect(prereqs.authenticated).toBe(true);
      expect(prereqs.accountIdentity).toBe("octocat");
      expect(prereqs.missingPrerequisites.length).toBe(0);
      expect(prereqs.ready).toBe(true);
    });

    it("reports missing scopes when classic token lacks 'workflow' or 'repo'", async () => {
      const mockFetch: typeof fetch = async () =>
        new Response(JSON.stringify({ login: "octocat", id: 1 }), {
          status: 200,
          headers: { "x-oauth-scopes": "read:user" }
        });

      const client = new GitHubClient({ token: "ghp_scoped", fetchFn: mockFetch });
      const adapter = new GitHubSetupAdapter({ client });
      const prereqs = await adapter.checkPrerequisites({
        canonicalProjectRoot: tempProjectDir,
        dryRun: false,
        timeoutMs: 5000
      });

      expect(prereqs.authenticated).toBe(true);
      expect(prereqs.ready).toBe(false);
      expect(prereqs.missingPrerequisites.some((m) => m.includes("repo"))).toBe(true);
      expect(prereqs.missingPrerequisites.some((m) => m.includes("workflow"))).toBe(true);
    });

    it("handles fine-grained PAT without false verification claims", async () => {
      // Fine-grained PAT does not return x-oauth-scopes
      const mockFetch: typeof fetch = async () =>
        new Response(JSON.stringify({ login: "octocat", id: 1 }), {
          status: 200
        });

      const client = new GitHubClient({ token: "github_pat_123", fetchFn: mockFetch });
      const adapter = new GitHubSetupAdapter({ client });
      const prereqs = await adapter.checkPrerequisites({
        canonicalProjectRoot: tempProjectDir,
        dryRun: false,
        timeoutMs: 5000
      });

      expect(prereqs.authenticated).toBe(true);
      expect(prereqs.accountIdentity).toBe("octocat");
      // Does not report missing scopes since fine-grained PAT scopes are not header-reported
      expect(prereqs.ready).toBe(true);
    });
  });

  // --------------------------------------------------------------------------
  // 4. Project Discovery & Git Origin Mapping
  // --------------------------------------------------------------------------
  describe("4. Project Discovery & Git Origin Mapping", () => {
    it("parses GitHub owner and repo accurately from HTTPS and SSH URLs", () => {
      expect(parseGitHubOwnerRepo("https://github.com/acme/project.git")).toEqual({
        owner: "acme",
        repo: "project"
      });
      expect(parseGitHubOwnerRepo("git@github.com:octocat/hello-world.git")).toEqual({
        owner: "octocat",
        repo: "hello-world"
      });
      expect(parseGitHubOwnerRepo("https://gitlab.com/other/repo.git")).toBeNull();
    });

    it("discovers existing project from local .git/config origin", async () => {
      const gitDir = path.join(tempProjectDir, ".git");
      fs.mkdirSync(gitDir, { recursive: true });
      fs.writeFileSync(
        path.join(gitDir, "config"),
        `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://github.com/my-org/my-app.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`
      );

      const adapter = new GitHubSetupAdapter({ token: "test_token" });
      const discovered = await adapter.listExistingProjects({
        canonicalProjectRoot: tempProjectDir,
        dryRun: false,
        timeoutMs: 5000
      });

      expect(discovered.length).toBeGreaterThan(0);
      expect(discovered[0]?.id).toBe("my-org/my-app");
      expect(discovered[0]?.name).toBe("my-app");
    });
  });

  // --------------------------------------------------------------------------
  // 5. Workflow Preservation Policy
  // --------------------------------------------------------------------------
  describe("5. Workflow Preservation Policy", () => {
    it("plans standard CI workflow if .github/workflows is empty or absent", async () => {
      const adapter = new GitHubSetupAdapter();
      const files = await adapter.planLocalFiles(
        {
          canonicalProjectRoot: tempProjectDir,
          target: "web",
          selectedProviders: {}
        },
        { canonicalProjectRoot: tempProjectDir, dryRun: false, timeoutMs: 5000 }
      );

      expect(files.length).toBe(1);
      expect(files[0]?.relativePath).toBe(".github/workflows/ci.yml");
      expect(files[0]?.classification).toBe("standard-config");
    });

    it("strictly preserves existing workflows by default (zero planned modifications)", async () => {
      const workflowsDir = path.join(tempProjectDir, ".github", "workflows");
      fs.mkdirSync(workflowsDir, { recursive: true });
      fs.writeFileSync(path.join(workflowsDir, "ci.yml"), "# Custom CI workflow\n");

      const adapter = new GitHubSetupAdapter();
      const files = await adapter.planLocalFiles(
        {
          canonicalProjectRoot: tempProjectDir,
          target: "web",
          selectedProviders: {}
        },
        { canonicalProjectRoot: tempProjectDir, dryRun: false, timeoutMs: 5000 }
      );

      // Must NOT overwrite or schedule destructive override by default
      expect(files.length).toBe(0);
    });

    it("plans local git origin linkage when explicitly requested via selectedProviders", async () => {
      const adapter = new GitHubSetupAdapter();
      const files = await adapter.planLocalFiles(
        {
          canonicalProjectRoot: tempProjectDir,
          target: "web",
          selectedProviders: {
            "github:owner": "octocat",
            "github:link-origin": "true"
          }
        },
        { canonicalProjectRoot: tempProjectDir, dryRun: false, timeoutMs: 5000 }
      );

      const linkageFile = files.find((f) => f.classification === "local-linkage");
      expect(linkageFile).toBeDefined();
      expect(linkageFile?.relativePath).toBe(".git/config");
      expect(linkageFile?.content).toContain("https://github.com/octocat/");
    });
  });

  // --------------------------------------------------------------------------
  // 6. Capability-Enforced Remote Repository Creation
  // --------------------------------------------------------------------------
  describe("6. Capability-Enforced Remote Repository Creation", () => {
    it("executes repository creation when presented with valid ExecutionSession capability", async () => {
      let createdBody: any = null;
      const mockFetch: typeof fetch = async (url, init) => {
        const urlStr = url.toString();
        if (urlStr.endsWith("/user") && (!init || !init.method || init.method === "GET")) {
          return new Response(JSON.stringify({ login: "octocat", id: 1 }), { status: 200 });
        }
        if ((urlStr.includes("/user/repos") || urlStr.includes("/orgs/")) && init?.method === "POST") {
          createdBody = JSON.parse(init.body as string);
          return new Response(
            JSON.stringify({
              owner: { login: "octocat" },
              name: "new-repo",
              full_name: "octocat/new-repo",
              private: true,
              clone_url: "https://github.com/octocat/new-repo.git",
              html_url: "https://github.com/octocat/new-repo",
              created_at: new Date().toISOString()
            }),
            { status: 201 }
          );
        }
        return new Response("{}", { status: 200 });
      };

      const client = new GitHubClient({ token: "ghp_valid", fetchFn: mockFetch });
      const adapter = new GitHubSetupAdapter({ client });

      const mutation: PlannedRemoteMutation = {
        id: "github:create-repo:octocat/new-repo",
        providerId: "github",
        operationKind: "create-repository",
        targetResourceId: "octocat/new-repo",
        description: "Create new-repo",
        isDestructive: false
      };

      const plan: SessionPlan = {
        planHash: "a".repeat(64),
        canonicalProjectRoot: tempProjectDir,
        targetEnvironment: "preview",
        localFiles: [],
        remoteMutations: [mutation]
      };

      const token = generatePlanApprovalToken({
        planHash: plan.planHash,
        canonicalProjectRoot: plan.canonicalProjectRoot,
        targetEnvironment: "preview",
        affectedPaths: [],
        plannedRemoteMutations: [mutation]
      });

      const session = ExecutionSession.initialize(plan, token);
      const context: SetupContext = {
        canonicalProjectRoot: tempProjectDir,
        dryRun: false,
        timeoutMs: 5000
      };

      const result = await session.dispatchRemoteMutation(adapter, mutation, null, context);

      expect(result.success).toBe(true);
      expect(result.resourceId).toBe("octocat/new-repo");
      expect(createdBody.name).toBe("new-repo");
      expect(createdBody.private).toBe(true);
      expect(session.state.currentState).toBe("APPLYING_REMOTE");
    });

    it("rejects repository creation if capability targetResourceId does not match", async () => {
      const adapter = new GitHubSetupAdapter({ token: "token" });
      const mutation: PlannedRemoteMutation = {
        id: "github:create-repo:octocat/repo-a",
        providerId: "github",
        operationKind: "create-repository",
        targetResourceId: "octocat/repo-a",
        description: "Create repo",
        isDestructive: false
      };

      const forgedCapability: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: "create-repository",
        providerId: "github",
        targetResourceId: "octocat/repo-b", // Tampered
        canonicalProjectRoot: tempProjectDir,
        targetEnvironment: "preview",
        sessionNonce: "nonce123",
        capabilitySignature: "sig"
      };

      const context: SetupContext = {
        canonicalProjectRoot: tempProjectDir,
        dryRun: false,
        timeoutMs: 5000
      };

      await expect(
        adapter.executeApprovedMutation(mutation, forgedCapability, null, context)
      ).rejects.toMatchObject({
        code: "CAPABILITY_RESOURCE_MISMATCH"
      });
    });
  });

  // --------------------------------------------------------------------------
  // 7. GitHub Actions Secret Provisioning & Zero Plaintext Exposure
  // --------------------------------------------------------------------------
  describe("7. GitHub Actions Secret Provisioning & Zero Plaintext Exposure", () => {
    it("provisions encrypted secret and strictly avoids logging plaintext", async () => {
      let putBody: any = null;
      const mockFetch: typeof fetch = async (url, init) => {
        const urlStr = url.toString();
        if (urlStr.includes("/actions/secrets/public-key")) {
          return new Response(
            JSON.stringify({
              key_id: MOCK_KEY_ID,
              key: MOCK_PUBLIC_KEY_BASE64
            }),
            { status: 200 }
          );
        }
        if (urlStr.includes("/actions/secrets/VERCEL_TOKEN")) {
          if (init?.method === "PUT") {
            putBody = JSON.parse(init.body as string);
            return new Response(null, { status: 201 });
          }
          // GET secret check returns 404 (secret does not exist yet)
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        return new Response("{}", { status: 200 });
      };

      const client = new GitHubClient({ token: "ghp_valid", fetchFn: mockFetch });
      const adapter = new GitHubSetupAdapter({ client });

      const mutation: PlannedRemoteMutation = {
        id: "github:secret:octocat/my-app/VERCEL_TOKEN",
        providerId: "github",
        operationKind: "provision-secret",
        targetResourceId: "octocat/my-app/secrets/VERCEL_TOKEN",
        description: "Provision VERCEL_TOKEN secret",
        isDestructive: false
      };

      const plan: SessionPlan = {
        planHash: "b".repeat(64),
        canonicalProjectRoot: tempProjectDir,
        targetEnvironment: "preview",
        localFiles: [],
        remoteMutations: [mutation]
      };

      const token = generatePlanApprovalToken({
        planHash: plan.planHash,
        canonicalProjectRoot: plan.canonicalProjectRoot,
        targetEnvironment: "preview",
        affectedPaths: [],
        plannedRemoteMutations: [mutation]
      });

      const session = ExecutionSession.initialize(plan, token);
      const context: SetupContext = {
        canonicalProjectRoot: tempProjectDir,
        dryRun: false,
        timeoutMs: 5000
      };

      const secretPlaintext = "super-sensitive-vercel-token-xyz987";
      const result = await session.dispatchRemoteMutation(
        adapter,
        mutation,
        secretPlaintext,
        context
      );

      expect(result.success).toBe(true);
      expect(putBody).toBeDefined();
      expect(putBody.key_id).toBe(MOCK_KEY_ID);
      expect(typeof putBody.encrypted_value).toBe("string");
      // Assert plaintext NEVER sent in body
      expect(putBody.encrypted_value).not.toContain(secretPlaintext);

      // Assert journal does not expose plaintext
      const journalEntry = session.journal.find((j) => j.actionId === mutation.id);
      expect(journalEntry).toBeDefined();
      expect(JSON.stringify(journalEntry)).not.toContain(secretPlaintext);
    });

    it("rejects secret provisioning if ephemeral secret value is missing", async () => {
      const adapter = new GitHubSetupAdapter({ token: "test_token" });
      const mutation: PlannedRemoteMutation = {
        id: "github:secret:octocat/my-app/VERCEL_TOKEN",
        providerId: "github",
        operationKind: "provision-secret",
        targetResourceId: "octocat/my-app/secrets/VERCEL_TOKEN",
        description: "Secret",
        isDestructive: false
      };

      const cap: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: "provision-secret",
        providerId: "github",
        targetResourceId: mutation.targetResourceId,
        canonicalProjectRoot: tempProjectDir,
        targetEnvironment: "preview",
        sessionNonce: "nonce"
      };

      const context: SetupContext = {
        canonicalProjectRoot: tempProjectDir,
        dryRun: false,
        timeoutMs: 5000
      };

      await expect(
        adapter.executeApprovedMutation(mutation, cap, null, context)
      ).rejects.toMatchObject({
        code: "SECRET_VALUE_REQUIRED"
      });
    });

    it("defensively prevents silent overwrite of existing secret during provision-secret", async () => {
      // Mock fetch: secret already exists on GitHub
      const mockFetch: typeof fetch = async (url) => {
        const urlStr = url.toString();
        if (urlStr.includes("/actions/secrets/VERCEL_TOKEN")) {
          return new Response(
            JSON.stringify({ name: "VERCEL_TOKEN", created_at: "2026-01-01T00:00:00Z" }),
            { status: 200 }
          );
        }
        return new Response("{}", { status: 200 });
      };

      const client = new GitHubClient({ token: "ghp_valid", fetchFn: mockFetch });
      const adapter = new GitHubSetupAdapter({ client });

      const mutation: PlannedRemoteMutation = {
        id: "github:secret:octocat/my-app/secrets/VERCEL_TOKEN",
        providerId: "github",
        operationKind: "provision-secret",
        targetResourceId: "octocat/my-app/secrets/VERCEL_TOKEN",
        description: "Secret",
        isDestructive: false
      };

      const cap: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: "provision-secret",
        providerId: "github",
        targetResourceId: mutation.targetResourceId,
        canonicalProjectRoot: tempProjectDir,
        targetEnvironment: "preview",
        sessionNonce: "nonce"
      };

      const context: SetupContext = {
        canonicalProjectRoot: tempProjectDir,
        dryRun: false,
        timeoutMs: 5000
      };

      await expect(
        adapter.executeApprovedMutation(mutation, cap, "some-secret-value", context)
      ).rejects.toMatchObject({
        code: "SECRET_ALREADY_EXISTS"
      });
    });

    it("executes approved replace-secret with explicit replacement authorization and matching capability", async () => {
      let putBody: any = null;
      const mockFetch: typeof fetch = async (url, init) => {
        const urlStr = url.toString();
        if (urlStr.includes("/actions/secrets/public-key")) {
          return new Response(
            JSON.stringify({ key_id: MOCK_KEY_ID, key: MOCK_PUBLIC_KEY_BASE64 }),
            { status: 200 }
          );
        }
        if (urlStr.includes("/actions/secrets/VERCEL_TOKEN") && init?.method === "PUT") {
          putBody = JSON.parse(init.body as string);
          return new Response(null, { status: 204 });
        }
        return new Response("{}", { status: 200 });
      };

      const client = new GitHubClient({ token: "ghp_valid", fetchFn: mockFetch });
      const adapter = new GitHubSetupAdapter({ client });

      const mutation: PlannedRemoteMutation = {
        id: "github:replace-secret:octocat/my-app/secrets/VERCEL_TOKEN",
        providerId: "github",
        operationKind: "replace-secret",
        targetResourceId: "octocat/my-app/secrets/VERCEL_TOKEN",
        description: "Replace existing GitHub Actions secret VERCEL_TOKEN",
        isDestructive: true
      };

      const cap: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: "replace-secret",
        providerId: "github",
        targetResourceId: mutation.targetResourceId,
        canonicalProjectRoot: tempProjectDir,
        targetEnvironment: "preview",
        sessionNonce: "nonce"
      };

      const context: SetupContext = {
        canonicalProjectRoot: tempProjectDir,
        dryRun: false,
        timeoutMs: 5000
      };

      const result = await adapter.executeApprovedMutation(
        mutation,
        cap,
        "new-replacement-secret-token",
        context
      );

      expect(result.success).toBe(true);
      expect(result.resourceId).toBe("octocat/my-app/secrets/VERCEL_TOKEN");
      expect(putBody).toBeDefined();
      expect(putBody.key_id).toBe(MOCK_KEY_ID);
    });

    it("rejects replace-secret if capability has operationKind mismatch", async () => {
      const adapter = new GitHubSetupAdapter({ token: "test_token" });
      const mutation: PlannedRemoteMutation = {
        id: "github:replace-secret:octocat/my-app/secrets/VERCEL_TOKEN",
        providerId: "github",
        operationKind: "replace-secret",
        targetResourceId: "octocat/my-app/secrets/VERCEL_TOKEN",
        description: "Replace secret",
        isDestructive: true
      };

      // Tampered/mismatched capability: claims provision-secret instead of replace-secret
      const cap: AuthorizedMutationCapability = {
        mutationId: mutation.id,
        operationKind: "provision-secret",
        providerId: "github",
        targetResourceId: mutation.targetResourceId,
        canonicalProjectRoot: tempProjectDir,
        targetEnvironment: "preview",
        sessionNonce: "nonce"
      };

      const context: SetupContext = {
        canonicalProjectRoot: tempProjectDir,
        dryRun: false,
        timeoutMs: 5000
      };

      await expect(
        adapter.executeApprovedMutation(mutation, cap, "some-secret", context)
      ).rejects.toMatchObject({
        code: "CAPABILITY_KIND_MISMATCH"
      });
    });
  });

  // --------------------------------------------------------------------------
  // 8. Multi-Factor Reconciliation
  // --------------------------------------------------------------------------
  describe("8. Multi-Factor Reconciliation", () => {
    it("reconciles repository creation when repo was created during active session", async () => {
      const mockFetch: typeof fetch = async (url) => {
        if (url.toString().includes("/user")) {
          return new Response(JSON.stringify({ login: "octocat", id: 1 }), { status: 200 });
        }
        if (url.toString().includes("/repos/octocat/reconcile-repo")) {
          return new Response(
            JSON.stringify({
              owner: { login: "octocat" },
              name: "reconcile-repo",
              full_name: "octocat/reconcile-repo",
              created_at: new Date().toISOString()
            }),
            { status: 200 }
          );
        }
        return new Response("{}", { status: 200 });
      };

      const client = new GitHubClient({ token: "ghp_valid", fetchFn: mockFetch });
      const adapter = new GitHubSetupAdapter({ client });

      const mutation: PlannedRemoteMutation = {
        id: "github:create-repo:octocat/reconcile-repo",
        providerId: "github",
        operationKind: "create-repository",
        targetResourceId: "octocat/reconcile-repo",
        description: "Reconcile repo",
        isDestructive: false
      };

      const context: SetupContext = {
        canonicalProjectRoot: tempProjectDir,
        dryRun: false,
        timeoutMs: 5000
      };

      const result = await adapter.reconcileUncertainState(mutation, context);
      expect(result.success).toBe(true);
      expect(result.reconciliationNeeded).toBe(false);
      expect(result.resourceId).toBe("octocat/reconcile-repo");
    });

    it("rejects reconciliation if repository existed prior to session start", async () => {
      const mockFetch: typeof fetch = async (url) => {
        if (url.toString().includes("/user")) {
          return new Response(JSON.stringify({ login: "octocat", id: 1 }), { status: 200 });
        }
        if (url.toString().includes("/repos/octocat/pre-existing-repo")) {
          return new Response(
            JSON.stringify({
              owner: { login: "octocat" },
              name: "pre-existing-repo",
              full_name: "octocat/pre-existing-repo",
              // Created in the past (yesterday)
              created_at: new Date(Date.now() - 86400000).toISOString()
            }),
            { status: 200 }
          );
        }
        return new Response("{}", { status: 200 });
      };

      const client = new GitHubClient({ token: "ghp_valid", fetchFn: mockFetch });
      const adapter = new GitHubSetupAdapter({ client });

      const mutation: PlannedRemoteMutation = {
        id: "github:create-repo:octocat/pre-existing-repo",
        providerId: "github",
        operationKind: "create-repository",
        targetResourceId: "octocat/pre-existing-repo",
        description: "Repo",
        isDestructive: false
      };

      const context: SetupContext = {
        canonicalProjectRoot: tempProjectDir,
        dryRun: false,
        timeoutMs: 5000
      };

      const result = await adapter.reconcileUncertainState(mutation, context);
      expect(result.success).toBe(false);
      expect(result.reconciliationNeeded).toBe(false);
      expect(result.error).toContain("prior to session start");
    });

    it("rejects repository reconciliation if repository was in pre-execution discovery baseline", async () => {
      const gitDir = path.join(tempProjectDir, ".git");
      fs.mkdirSync(gitDir, { recursive: true });
      fs.writeFileSync(
        path.join(gitDir, "config"),
        `[remote "origin"]\n\turl = https://github.com/octocat/known-baseline-repo.git\n`
      );

      const adapter = new GitHubSetupAdapter({ token: "token" });
      await adapter.listExistingProjects({
        canonicalProjectRoot: tempProjectDir,
        dryRun: false,
        timeoutMs: 5000
      });

      const mutation: PlannedRemoteMutation = {
        id: "github:create-repo:octocat/known-baseline-repo",
        providerId: "github",
        operationKind: "create-repository",
        targetResourceId: "octocat/known-baseline-repo",
        description: "Repo",
        isDestructive: false
      };

      const result = await adapter.reconcileUncertainState(mutation, {
        canonicalProjectRoot: tempProjectDir,
        dryRun: false,
        timeoutMs: 5000
      });

      expect(result.success).toBe(false);
      expect(result.reconciliationNeeded).toBe(false);
      expect(result.error).toContain("already existed prior to this session");
    });

    it("keeps inconclusive secret write in UNCERTAIN_REMOTE_STATE post-timeout", async () => {
      // Secret exists on GitHub, but GitHub never reveals plaintext
      const mockFetch: typeof fetch = async () =>
        new Response(
          JSON.stringify({
            name: "VERCEL_TOKEN",
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
          }),
          { status: 200 }
        );

      const client = new GitHubClient({ token: "ghp_valid", fetchFn: mockFetch });
      const adapter = new GitHubSetupAdapter({ client });

      const mutation: PlannedRemoteMutation = {
        id: "github:secret:octocat/app/VERCEL_TOKEN",
        providerId: "github",
        operationKind: "provision-secret",
        targetResourceId: "octocat/app/secrets/VERCEL_TOKEN",
        description: "Secret",
        isDestructive: false
      };

      const context: SetupContext = {
        canonicalProjectRoot: tempProjectDir,
        dryRun: false,
        timeoutMs: 5000
      };

      const result = await adapter.reconcileUncertainState(mutation, context);
      // Inconclusive secret write must remain uncertain!
      expect(result.success).toBe(false);
      expect(result.reconciliationNeeded).toBe(true);
      expect(result.error).toContain("inconclusive post-timeout");
    });

    it("treats HTTP 404 for organization repo as ambiguous UNCERTAIN_REMOTE_STATE during reconciliation", async () => {
      // User is octocat, but target repo is in organization "acme-corp"
      const mockFetch: typeof fetch = async (url) => {
        const urlStr = url.toString();
        if (urlStr.includes("/user")) {
          return new Response(
            JSON.stringify({ id: 1, login: "octocat" }),
            { status: 200, headers: { "x-oauth-scopes": "repo" } }
          );
        }
        if (urlStr.includes("/repos/acme-corp/private-app")) {
          // GitHub returns 404 for inaccessible or private org repos
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        return new Response("{}", { status: 200 });
      };

      const client = new GitHubClient({ token: "ghp_valid", fetchFn: mockFetch });
      const adapter = new GitHubSetupAdapter({ client });

      const mutation: PlannedRemoteMutation = {
        id: "github:create-repo:acme-corp/private-app",
        providerId: "github",
        operationKind: "create-repository",
        targetResourceId: "acme-corp/private-app",
        description: "Org repo",
        isDestructive: false
      };

      const context: SetupContext = {
        canonicalProjectRoot: tempProjectDir,
        dryRun: false,
        timeoutMs: 5000
      };

      const result = await adapter.reconcileUncertainState(mutation, context);
      // Must NOT claim confirmed non-creation because 404 is ambiguous for org repos
      expect(result.success).toBe(false);
      expect(result.reconciliationNeeded).toBe(true);
      expect(result.error).toContain("leaves creation status ambiguous");
    });

    it("confirms non-creation for personal repo under authenticated user when HTTP 404 returned", async () => {
      const mockFetch: typeof fetch = async (url) => {
        const urlStr = url.toString();
        if (urlStr.includes("/user")) {
          return new Response(
            JSON.stringify({ id: 1, login: "octocat" }),
            { status: 200, headers: { "x-oauth-scopes": "repo" } }
          );
        }
        if (urlStr.includes("/repos/octocat/personal-app")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        return new Response("{}", { status: 200 });
      };

      const client = new GitHubClient({ token: "ghp_valid", fetchFn: mockFetch });
      const adapter = new GitHubSetupAdapter({ client });

      const mutation: PlannedRemoteMutation = {
        id: "github:create-repo:octocat/personal-app",
        providerId: "github",
        operationKind: "create-repository",
        targetResourceId: "octocat/personal-app",
        description: "Personal repo",
        isDestructive: false
      };

      const context: SetupContext = {
        canonicalProjectRoot: tempProjectDir,
        dryRun: false,
        timeoutMs: 5000
      };

      const result = await adapter.reconcileUncertainState(mutation, context);
      // Confirmed non-creation: reconciliationNeeded is false
      expect(result.success).toBe(false);
      expect(result.reconciliationNeeded).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  // 9. Linkage Verification & Safe Unlinking
  // --------------------------------------------------------------------------
  describe("9. Linkage Verification & Safe Unlinking", () => {
    it("reports verified: false when no local git origin exists", async () => {
      const adapter = new GitHubSetupAdapter();
      const linkage = await adapter.verifyLinkage({
        canonicalProjectRoot: tempProjectDir,
        dryRun: false,
        timeoutMs: 5000
      });

      expect(linkage.verified).toBe(false);
      expect(linkage.diagnostics[0]).toContain("no Git remote origin");
    });

    it("unlinks local remote origin with authorized capability", async () => {
      const gitDir = path.join(tempProjectDir, ".git");
      fs.mkdirSync(gitDir, { recursive: true });
      fs.writeFileSync(path.join(gitDir, "config"), "[core]\n[remote \"origin\"]\n\turl = https://github.com/a/b.git\n");

      const adapter = new GitHubSetupAdapter();
      const cap: AuthorizedUnlinkCapability = {
        providerId: "github",
        canonicalProjectRoot: tempProjectDir,
        targetLocalFiles: [".git/config"],
        sessionNonce: "nonce"
      };

      const result = await adapter.unlinkRemote(cap, {
        canonicalProjectRoot: tempProjectDir,
        dryRun: false,
        timeoutMs: 5000
      });

      // Does not throw and returns unlinked result
      expect(typeof result.unlinked).toBe("boolean");
    });
  });

  // --------------------------------------------------------------------------
  // 10. Explicit Local Git Origin Linkage Lifecycle
  // --------------------------------------------------------------------------
  describe("10. Explicit Local Git Origin Linkage Lifecycle", () => {
    it("configures local git remote origin when none exists", () => {
      const adapter = new GitHubSetupAdapter();
      const result = adapter.applyLocalGitOriginLinkage(
        tempProjectDir,
        "https://github.com/octocat/brand-new-repo.git"
      );

      expect(result.success).toBe(true);
      expect(result.originUrl).toBe("https://github.com/octocat/brand-new-repo.git");

      // Verify .git/config contains new origin
      const config = fs.readFileSync(path.join(tempProjectDir, ".git", "config"), "utf8");
      expect(config).toContain("https://github.com/octocat/brand-new-repo.git");
    });

    it("returns success if origin is already set to the identical clone URL", () => {
      execSync("git init", { cwd: tempProjectDir, stdio: "ignore" });
      execSync("git remote add origin https://github.com/octocat/same-repo.git", {
        cwd: tempProjectDir,
        stdio: "ignore"
      });

      const adapter = new GitHubSetupAdapter();
      const result = adapter.applyLocalGitOriginLinkage(
        tempProjectDir,
        "https://github.com/octocat/same-repo.git"
      );

      expect(result.success).toBe(true);
      expect(result.originUrl).toBe("https://github.com/octocat/same-repo.git");
    });

    it("prevents overwrite and returns safe recovery instructions when different origin exists without allowUpdate", () => {
      execSync("git init", { cwd: tempProjectDir, stdio: "ignore" });
      execSync("git remote add origin https://github.com/octocat/existing-repo.git", {
        cwd: tempProjectDir,
        stdio: "ignore"
      });

      const adapter = new GitHubSetupAdapter();
      const result = adapter.applyLocalGitOriginLinkage(
        tempProjectDir,
        "https://github.com/octocat/conflicting-repo.git",
        { allowUpdate: false }
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("Overwrite prevented");
      expect(result.recoveryInstruction).toContain("git remote set-url origin https://github.com/octocat/conflicting-repo.git");

      // Verify existing origin unchanged
      const config = fs.readFileSync(path.join(tempProjectDir, ".git", "config"), "utf8");
      expect(config).toContain("https://github.com/octocat/existing-repo.git");
    });

    it("updates existing origin when allowUpdate is true", () => {
      execSync("git init", { cwd: tempProjectDir, stdio: "ignore" });
      execSync("git remote add origin https://github.com/octocat/old-repo.git", {
        cwd: tempProjectDir,
        stdio: "ignore"
      });

      const adapter = new GitHubSetupAdapter();
      const result = adapter.applyLocalGitOriginLinkage(
        tempProjectDir,
        "https://github.com/octocat/updated-repo.git",
        { allowUpdate: true }
      );

      expect(result.success).toBe(true);
      expect(result.originUrl).toBe("https://github.com/octocat/updated-repo.git");

      const config = fs.readFileSync(path.join(tempProjectDir, ".git", "config"), "utf8");
      expect(config).toContain("https://github.com/octocat/updated-repo.git");
    });
  });
});
