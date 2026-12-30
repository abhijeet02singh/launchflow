/**
 * LaunchFlow Phase 2 — Milestone 2.5B.4: Supabase Connection Resolver
 *
 * Implements strict API-authoritative Supavisor pooler resolution, conservative
 * hostname validation, mode/port consistency checks, and workload classification.
 */

import {
  LaunchFlowError,
  type DatabaseEngineMetadata,
  type ProjectAnalysis,
  type SupportedDatabaseType
} from "@launchflow/core";
import { SupabaseApiError } from "./errors.js";
import type {
  SupabaseConnectionConfig,
  SupabasePoolerConfig,
  SupabaseWorkloadType
} from "./types.js";

/**
 * Strict regex for validating authoritative Supabase pooler hostnames.
 * Conservative pattern: <cluster-or-tenant>.pooler.supabase.com
 * Validates DNS label boundaries and rejects labels beginning or ending with hyphens.
 */
export const SUPABASE_POOLER_HOST_REGEX =
  /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*\.pooler\.supabase\.com$/;

/**
 * Validates whether a given hostname is a legitimate Supabase pooler host.
 */
export function isValidSupabasePoolerHost(host: string): boolean {
  if (!host || typeof host !== "string") {
    return false;
  }
  return SUPABASE_POOLER_HOST_REGEX.test(host.trim());
}

/**
 * Validates raw pooler configuration retrieved from Supabase Management API.
 * Fail-closed on missing, malformed, or untrusted endpoints.
 */
export function validatePoolerConfig(response: unknown): SupabasePoolerConfig {
  if (!Array.isArray(response) || response.length === 0) {
    throw new SupabaseApiError(
      "[SUPABASE_POOLER_DISABLED] No active connection pooler configuration was returned by the Supabase API.",
      "SUPABASE_POOLER_DISABLED",
      {
        recoverySuggestion: "Enable database pooling (Supavisor) in your Supabase project settings."
      }
    );
  }

  const primary = (response as readonly Record<string, unknown>[]).find(
    (c) => c && typeof c === "object" && c.database_type === "PRIMARY"
  ) ?? (response[0] as Record<string, unknown>);

  if (!primary || typeof primary !== "object") {
    throw new SupabaseApiError(
      "[SUPABASE_POOLER_DISABLED] Empty or invalid pooler configuration object returned.",
      "SUPABASE_POOLER_DISABLED"
    );
  }

  // 1. Hostname validation
  const dbHost = typeof primary.db_host === "string" ? primary.db_host.trim() : "";
  if (!dbHost) {
    throw new SupabaseApiError(
      "[SUPABASE_POOLER_HOST_MISSING] The Supabase pooler response did not contain a valid 'db_host'.",
      "SUPABASE_POOLER_HOST_MISSING"
    );
  }

  if (!isValidSupabasePoolerHost(dbHost)) {
    throw new SupabaseApiError(
      `[SUPABASE_POOLER_HOST_UNTRUSTED] Untrusted or invalid pooler hostname '${dbHost}'. Expected pattern: '<subdomain>.pooler.supabase.com'.`,
      "SUPABASE_POOLER_HOST_UNTRUSTED",
      {
        recoverySuggestion: "Verify that your Supabase project has valid pooler settings in the Supabase Dashboard."
      }
    );
  }

  // 2. Port validation
  const dbPort = typeof primary.db_port === "number" ? primary.db_port : NaN;
  if (!Number.isInteger(dbPort) || dbPort <= 0 || dbPort > 65535) {
    throw new SupabaseApiError(
      `[SUPABASE_POOLER_PORT_INVALID] Invalid pooler port '${primary.db_port}' returned by Supabase API. Expected a valid TCP port number.`,
      "SUPABASE_POOLER_PORT_INVALID"
    );
  }

  // 3. Pool mode validation
  const poolMode = typeof primary.pool_mode === "string" ? primary.pool_mode.toLowerCase() : "";
  if (poolMode !== "transaction" && poolMode !== "session") {
    throw new SupabaseApiError(
      `[SUPABASE_POOLER_MODE_INVALID] Unknown or invalid pool mode '${primary.pool_mode}'. Expected 'transaction' or 'session'.`,
      "SUPABASE_POOLER_MODE_INVALID"
    );
  }

  // 4. Strict Mode and Port Invariant Enforcement
  if (poolMode === "transaction" && dbPort !== 6543) {
    throw new SupabaseApiError(
      `[SUPABASE_POOLER_PORT_MISMATCH] Port mismatch for transaction pooler: expected port 6543, received port ${dbPort}.`,
      "SUPABASE_POOLER_PORT_MISMATCH"
    );
  }

  if (poolMode === "session" && dbPort !== 5432) {
    throw new SupabaseApiError(
      `[SUPABASE_POOLER_PORT_MISMATCH] Port mismatch for session pooler: expected port 5432, received port ${dbPort}.`,
      "SUPABASE_POOLER_PORT_MISMATCH"
    );
  }

  // 5. User and database name validation
  const dbUser = typeof primary.db_user === "string" ? primary.db_user.trim() : "";
  if (!dbUser) {
    throw new SupabaseApiError(
      "[SUPABASE_VALIDATION_FAILED] Pooler configuration missing required 'db_user'.",
      "SUPABASE_VALIDATION_FAILED"
    );
  }

  const dbName = typeof primary.db_name === "string" ? primary.db_name.trim() : "postgres";

  return {
    identifier: typeof primary.identifier === "string" ? primary.identifier : "default",
    database_type: typeof primary.database_type === "string" ? primary.database_type : "PRIMARY",
    is_using_scram_auth: Boolean(primary.is_using_scram_auth),
    db_user: dbUser,
    db_host: dbHost,
    db_port: dbPort,
    db_name: dbName,
    pool_mode: poolMode as "transaction" | "session",
    connection_string: typeof primary.connection_string === "string" ? primary.connection_string : undefined,
    default_pool_size: typeof primary.default_pool_size === "number" ? primary.default_pool_size : undefined,
    max_client_conn: typeof primary.max_client_conn === "number" ? primary.max_client_conn : undefined
  };
}

/**
 * Classifies the application workload based on detected framework and ORMs.
 */
export function classifySupabaseWorkload(
  analysis: ProjectAnalysis,
  dbMetadata?: DatabaseEngineMetadata | undefined
): SupabaseWorkloadType {
  const detectedOrms = dbMetadata?.detectedOrms ?? [];
  const detectedMigrationTools = dbMetadata?.detectedMigrationTools ?? [];

  const isPrisma =
    detectedOrms.includes("prisma") ||
    detectedMigrationTools.includes("prisma-migrate") ||
    Boolean(analysis.intelligence?.databases.some((d) => d.ormOrClients.includes("prisma")));

  const hasMigrations =
    detectedMigrationTools.length > 0 ||
    isPrisma ||
    Boolean(analysis.intelligence?.databases.some((d) => d.schemaFiles.length > 0));

  const frameworkList = (analysis.frameworks ?? []) as readonly string[];
  const isServerless =
    frameworkList.includes("nextjs") ||
    frameworkList.includes("astro") ||
    frameworkList.includes("svelte") ||
    frameworkList.includes("vue") ||
    frameworkList.includes("react-vite") ||
    analysis.primaryFramework === "nextjs";

  if (hasMigrations && isServerless) {
    return "hybrid"; // Serverless runtime for app queries, but requires session semantics for migration
  }

  if (hasMigrations) {
    return "migration";
  }

  if (isServerless) {
    return "serverless";
  }

  return "stateful";
}

export interface BuildSupabaseConnectionConfigInput {
  readonly projectId: string;
  readonly poolerConfig: SupabasePoolerConfig;
  readonly dbPass: string;
  readonly workloadType: SupabaseWorkloadType;
  readonly useNativeDirectUrl?: boolean | undefined;
}

/**
 * Assembles safe connection URIs and environment variables authoritatively.
 */
export function buildSupabaseConnectionConfig(
  input: BuildSupabaseConnectionConfigInput
): SupabaseConnectionConfig {
  const { projectId, poolerConfig, dbPass, workloadType, useNativeDirectUrl } = input;

  if (!dbPass || dbPass.trim().length === 0) {
    throw new LaunchFlowError(
      "[SECRET_REQUIRED] Database password is required to generate connection configuration.",
      "SECRET_REQUIRED"
    );
  }

  // Workload check: If migration requires session mode, but API only confirmed transaction mode (port 6543)
  if (
    (workloadType === "migration") &&
    poolerConfig.pool_mode === "transaction"
  ) {
    throw new SupabaseApiError(
      `[SUPABASE_POOLER_MODE_INCOMPATIBLE] Active Supabase pooler is configured in 'transaction' mode on port 6543, but the detected workload requires 'session' mode (port 5432) for schema migrations.`,
      "SUPABASE_POOLER_MODE_INCOMPATIBLE",
      {
        recoverySuggestion: "Switch your Supabase pooler mode to 'session' in the Supabase Dashboard, or configure an explicit session connection string."
      }
    );
  }

  const encodedUser = encodeURIComponent(poolerConfig.db_user);
  const encodedPass = encodeURIComponent(dbPass);
  const encodedDb = encodeURIComponent(poolerConfig.db_name);

  const isPrisma = workloadType === "hybrid" || workloadType === "serverless";
  const pgbouncerFlag = isPrisma && poolerConfig.pool_mode === "transaction" ? "?pgbouncer=true" : "";

  // Transaction or session pooler URL
  const databaseUrl = `postgres://${encodedUser}:${encodedPass}@${poolerConfig.db_host}:${poolerConfig.db_port}/${encodedDb}${pgbouncerFlag}`;

  let directUrl: string | undefined = undefined;
  if (useNativeDirectUrl) {
    // Native direct connection: IPv6-only on modern AWS projects
    directUrl = `postgres://postgres:${encodedPass}@db.${encodeURIComponent(projectId)}.supabase.co:5432/${encodedDb}`;
  }

  const envVars: Record<string, string> = {
    DATABASE_URL: databaseUrl,
    SUPABASE_DB_HOST: poolerConfig.db_host,
    SUPABASE_DB_PORT: String(poolerConfig.db_port),
    SUPABASE_DB_NAME: poolerConfig.db_name,
    SUPABASE_DB_USER: poolerConfig.db_user
  };

  if (directUrl) {
    envVars.DIRECT_URL = directUrl;
  }

  return {
    engine: "postgresql",
    host: poolerConfig.db_host,
    port: poolerConfig.db_port,
    databaseName: poolerConfig.db_name,
    user: poolerConfig.db_user,
    isPooled: true,
    poolMode: poolerConfig.pool_mode,
    databaseUrl,
    directUrl,
    envVars
  };
}
