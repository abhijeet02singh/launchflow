import {
  type DatabaseConnectionConfigMetadata,
  type DatabaseEngineMetadata,
  type ProjectAnalysis,
  type SupportedDatabaseType
} from "@launchflow/core";

export type NeonWorkloadType =
  | "serverless"
  | "stateful-backend"
  | "migration-runner"
  | "hybrid-prisma"
  | "unknown";

export interface NeonConnectionPlan {
  readonly workloadType: NeonWorkloadType;
  readonly databaseUrlMode: "pooled" | "direct";
  readonly requiresDirectUrl: boolean;
  readonly rationale: string;
}

/**
 * Evaluates the detected project analysis and database metadata to classify the workload
 * and plan the appropriate PostgreSQL connection topology.
 */
export function classifyNeonWorkload(
  analysis: ProjectAnalysis,
  dbMetadata?: DatabaseEngineMetadata | undefined
): NeonConnectionPlan {
  const detectedOrms = dbMetadata?.detectedOrms ?? [];
  const detectedMigrationTools = dbMetadata?.detectedMigrationTools ?? [];

  const isPrisma =
    detectedOrms.includes("prisma") ||
    detectedMigrationTools.includes("prisma-migrate") ||
    Boolean(analysis.intelligence?.databases.some((d) => d.ormOrClients.includes("prisma")));

  const isDrizzle =
    detectedOrms.includes("drizzle") ||
    detectedMigrationTools.includes("drizzle-kit") ||
    Boolean(analysis.intelligence?.databases.some((d) => d.ormOrClients.includes("drizzle")));

  // Check for serverless framework signals
  const frameworkStrings = analysis.frameworks as readonly string[];
  const hasServerlessFramework =
    frameworkStrings.includes("nextjs") ||
    frameworkStrings.includes("nuxt") ||
    frameworkStrings.includes("remix") ||
    frameworkStrings.includes("astro") ||
    frameworkStrings.includes("sveltekit") ||
    Boolean(
      analysis.intelligence?.components.some(
        (c) =>
          c.framework === "nextjs" ||
          c.framework === "nuxt" ||
          c.framework === "astro" ||
          c.framework === "sveltekit"
      )
    );

  // Check for stateful backend signals (Express, Fastify, NestJS, Django, FastAPI, Rails)
  const hasStatefulBackend =
    frameworkStrings.includes("express") ||
    frameworkStrings.includes("fastify") ||
    frameworkStrings.includes("nestjs") ||
    Boolean(
      analysis.intelligence?.components.some(
        (c) =>
          c.framework === "express" ||
          c.framework === "fastify" ||
          c.framework === "nestjs" ||
          c.framework === "fastapi" ||
          c.framework === "django" ||
          c.framework === "spring-boot"
      )
    );

  // 1. Hybrid Prisma (Very common: Next.js + Prisma or Backend + Prisma)
  // Prisma Migrate specifically requires an unpooled DIRECT_URL to acquire advisory locks.
  if (isPrisma) {
    return {
      workloadType: "hybrid-prisma",
      databaseUrlMode: "pooled",
      requiresDirectUrl: true,
      rationale:
        "Prisma detected: Configures DATABASE_URL with PgBouncer pooled connection and DIRECT_URL with direct compute connection for Prisma Migrate."
    };
  }

  // 2. Migration runners (Drizzle Kit, TypeORM migrations, etc.) without serverless
  if ((isDrizzle || detectedMigrationTools.length > 0) && !hasServerlessFramework) {
    return {
      workloadType: "migration-runner",
      databaseUrlMode: "direct",
      requiresDirectUrl: true,
      rationale:
        "Dedicated migration tooling detected: Requires direct unpooled connection for transactional DDL and session advisory locks."
    };
  }

  // 3. Serverless web workloads
  if (hasServerlessFramework && !hasStatefulBackend) {
    return {
      workloadType: "serverless",
      databaseUrlMode: "pooled",
      requiresDirectUrl: false,
      rationale:
        "Serverless runtime detected: Configures pooled connection via Neon PgBouncer transaction mode to prevent compute connection exhaustion."
    };
  }

  // 4. Dedicated stateful backend
  if (hasStatefulBackend && !hasServerlessFramework) {
    return {
      workloadType: "stateful-backend",
      databaseUrlMode: "direct",
      requiresDirectUrl: false,
      rationale:
        "Stateful backend daemon detected: Configures direct connection for native in-process connection pooling and prepared statements."
    };
  }

  // 5. Unknown or mixed workload without clear primary runtime
  return {
    workloadType: "unknown",
    databaseUrlMode: "direct",
    requiresDirectUrl: false,
    rationale:
      "Workload runtime architecture is ambiguous: Requires explicit user connection mode confirmation during setup planning."
  };
}

/**
 * Constructs the connection config metadata for a Neon database endpoint.
 */
export function buildNeonConnectionConfig(options: {
  readonly host: string;
  readonly port?: number | undefined;
  readonly databaseName: string;
  readonly isPooled: boolean;
  readonly envVarName?: string | undefined;
}): DatabaseConnectionConfigMetadata {
  return {
    engine: "postgresql" as SupportedDatabaseType,
    host: options.host,
    port: options.port ?? 5432,
    databaseName: options.databaseName,
    tlsMode: "require",
    isPooled: options.isPooled,
    poolerMode: options.isPooled ? "transaction" : undefined,
    envVarMappings: {
      [options.envVarName ?? "DATABASE_URL"]: options.databaseName
    }
  };
}
