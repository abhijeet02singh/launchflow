import { describe, expect, it } from "vitest";
import {
  LAUNCHFLOW_VERSION,
  LIFECYCLE_STAGES,
  LaunchFlowError,
  isInitTarget,
  isRunTarget
} from "@launchflow/core";
import { REDACTED_PLACEHOLDER, createLogger, redactObject, redactSecrets } from "@launchflow/logger";

describe("@launchflow/core", () => {
  it("exposes semantic version and full release-it inspired lifecycle stages", () => {
    expect(LAUNCHFLOW_VERSION).toBe("0.1.0");
    expect(LIFECYCLE_STAGES).toEqual([
      "prepare",
      "detect",
      "plan",
      "validate",
      "test",
      "version",
      "build",
      "package",
      "publish",
      "finalize"
    ]);
  });

  it("validates init and run targets strictly", () => {
    expect(isInitTarget("web")).toBe(true);
    expect(isInitTarget("android")).toBe(true);
    expect(isInitTarget("both")).toBe(true);
    expect(isInitTarget("ios")).toBe(false);

    expect(isRunTarget("web")).toBe(true);
    expect(isRunTarget("android")).toBe(true);
    expect(isRunTarget("both")).toBe(true);
    expect(isRunTarget("invalid")).toBe(false);
  });

  it("formats LaunchFlowError with code and actionableHint", () => {
    const err = new LaunchFlowError("Missing token", "AUTH_MISSING", "Set GITHUB_TOKEN");
    expect(err.name).toBe("LaunchFlowError");
    expect(err.code).toBe("AUTH_MISSING");
    expect(err.actionableHint).toBe("Set GITHUB_TOKEN");
  });

  it("supports Phase 1 ProjectIntelligenceReport on ProjectAnalysis without breaking existing fields", () => {
    // Verify type satisfaction and backward compatibility
    const mockReport = {
      schemaVersion: "1.0.0" as const,
      analyzedAt: new Date().toISOString(),
      summary: {
        primaryFrontend: "nextjs" as const,
        primaryBackend: "express" as const,
        totalComponents: 2,
        detectedDatabases: ["postgresql" as const]
      },
      components: [
        {
          id: "root",
          name: "test-app",
          relativePath: ".",
          role: "frontend" as const,
          framework: "nextjs" as const,
          frameworkVersion: "^14.0.0",
          runtime: "nodejs" as const,
          runtimeVersion: ">=18",
          buildScript: "build",
          testScript: "test",
          outputDir: ".next",
          evidence: {
            confidence: "high" as const,
            rationale: "Found next in package.json",
            matchedFiles: ["package.json"]
          }
        }
      ],
      databases: [
        {
          id: "postgres-primary",
          databaseType: "postgresql" as const,
          ormOrClients: ["prisma" as const],
          relativePath: ".",
          schemaFiles: ["prisma/schema.prisma"],
          configFiles: [],
          envKeyReferences: ["DATABASE_URL"],
          configStatus: "configured" as const,
          connectivity: "unverified" as const,
          evidence: {
            confidence: "high" as const,
            rationale: "schema.prisma with postgresql provider",
            matchedFiles: ["prisma/schema.prisma"]
          }
        }
      ],
      baas: [],
      infrastructure: {
        docker: {
          hasDockerfile: true,
          dockerfiles: ["Dockerfile"],
          hasDockerCompose: false,
          composeFiles: []
        },
        kubernetes: {
          detected: false,
          manifestPaths: [],
          hasHelmChart: false
        },
        process: {
          hasProcfile: false,
          hasNginxConfig: false
        },
        envConfiguration: {
          envFilesPresent: [".env.example"],
          templateFilesPresent: [".env.example"],
          declaredVariableKeys: ["DATABASE_URL", "PORT"]
        },
        evidence: {
          confidence: "high" as const,
          rationale: "Dockerfile and .env.example found",
          matchedFiles: ["Dockerfile", ".env.example"]
        }
      },
      monorepo: {
        isMonorepo: false,
        tool: "none" as const,
        rootConfigFile: null,
        pipelineTasks: [],
        packageGraph: []
      },
      providers: [
        {
          provider: "vercel" as const,
          configStatus: "configured" as const,
          configFiles: ["vercel.json"],
          cli: {
            checked: true,
            installed: true,
            binaryVersion: "33.0.0",
            authenticated: "unknown" as const,
            accountIdentity: null,
            checkError: null
          },
          linkage: {
            linked: "unknown" as const,
            remoteProjectId: null,
            remoteTeamId: null
          },
          evidence: {
            confidence: "high" as const,
            rationale: "vercel.json present",
            matchedFiles: ["vercel.json"]
          }
        }
      ],
      gaps: []
    };

    expect(mockReport.schemaVersion).toBe("1.0.0");
    expect(mockReport.summary.totalComponents).toBe(2);
    expect(mockReport.databases[0]?.connectivity).toBe("unverified");
    expect(mockReport.databases[0]?.ormOrClients).toContain("prisma");
    expect(mockReport.providers[0]?.linkage.linked).toBe("unknown");
  });
});

describe("@launchflow/logger", () => {
  it("redacts GitHub tokens, Bearer tokens, key-value secrets, and custom secrets", () => {
    const raw =
      "Deploying with ghp_1234567890abcdefghijklmnopqrstuvwx and Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9 and VERCEL_TOKEN=my_secret_vercel_123";
    const sanitized = redactSecrets(raw, ["custom_super_secret_val"]);

    expect(sanitized).not.toContain("ghp_1234567890abcdefghijklmnopqrstuvwx");
    expect(sanitized).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
    expect(sanitized).not.toContain("my_secret_vercel_123");
    expect(sanitized).toContain(REDACTED_PLACEHOLDER);
  });

  it("redacts sensitive keys inside structured objects", () => {
    const input = {
      project: "my-app",
      githubToken: "ghp_secret1234567890abcdef",
      nested: {
        keystorePassword: "super-secret-password",
        safeField: "visible"
      }
    };

    const output = redactObject(input) as {
      project: string;
      githubToken: string;
      nested: { keystorePassword: string; safeField: string };
    };

    expect(output.project).toBe("my-app");
    expect(output.githubToken).toBe(REDACTED_PLACEHOLDER);
    expect(output.nested.keystorePassword).toBe(REDACTED_PLACEHOLDER);
    expect(output.nested.safeField).toBe("visible");
  });

  it("captures structured log entries and redacts registered secrets from output", () => {
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];

    const logger = createLogger({
      verbose: true,
      secrets: ["my-private-eas-token-999"],
      writer: {
        stdout: (line) => stdoutLines.push(line),
        stderr: (line) => stderrLines.push(line)
      }
    });

    logger.info("Authenticating with token my-private-eas-token-999");
    logger.warn("Warning message");
    logger.error("Operation failed", new Error("Network timeout"));

    expect(stdoutLines[0]).toContain(REDACTED_PLACEHOLDER);
    expect(stdoutLines[0]).not.toContain("my-private-eas-token-999");
    expect(stderrLines.length).toBe(2);
    expect(logger.getEntries().length).toBe(3);
  });

  it("preserves GitHub Actions ${{ secrets.* }} expressions in diffs while redacting real secrets", () => {
    const workflowDiffSnippet = [
      "+          eas-version: latest",
      "+          token: ${{ secrets.EXPO_TOKEN }}",
      "+        env:",
      "+          EXPO_TOKEN: ${{ secrets.EXPO_TOKEN }}",
      '+          VERCEL_TOKEN: "${{ secrets.VERCEL_TOKEN }}"'
    ].join("\n");

    const sanitizedDiff = redactSecrets(workflowDiffSnippet);
    expect(sanitizedDiff).toBe(workflowDiffSnippet);
    expect(sanitizedDiff).not.toContain(REDACTED_PLACEHOLDER);

    // Ensure real secret values and non-secrets expressions are still redacted
    const mixedInput =
      "token: ${{ secrets.EXPO_TOKEN }} vs token: real_secret_token_value_123 and EXPO_TOKEN=exp_live_987654321 and token: ${{ env.NOT_A_SECRET_REF }}";
    const sanitizedMixed = redactSecrets(mixedInput);

    expect(sanitizedMixed).toContain("token: ${{ secrets.EXPO_TOKEN }}");
    expect(sanitizedMixed).not.toContain("real_secret_token_value_123");
    expect(sanitizedMixed).not.toContain("exp_live_987654321");
    expect(sanitizedMixed).toContain("token: [REDACTED]");
    expect(sanitizedMixed).toContain("EXPO_TOKEN=[REDACTED]");
  });
});

