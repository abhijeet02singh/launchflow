/**
 * LaunchFlow Phase 2 — Milestone 2.5B.4: Supabase Adapter Types
 *
 * Strongly-typed data models for Supabase Management API responses,
 * project linkage metadata, connection resolution, and client options.
 */

import type {
  DatabaseProviderCapabilities,
  HostingEnvironmentTarget,
  SupportedDatabaseType
} from "@launchflow/core";

// ============================================================================
// 1. Linkage Metadata
// ============================================================================

export interface SupabaseLinkageMetadata {
  readonly schemaVersion: "1.0";
  readonly providerId: "supabase";
  readonly projectId: string; // The canonical 20-character reference (e.g. "yxyabcdeqwertpoiuytr")
  readonly projectName: string;
  readonly organizationId: string;
  readonly region: string;
  readonly targetEnvironment: HostingEnvironmentTarget;
  readonly linkedAt: number;
}

// ============================================================================
// 2. Management API Entities
// ============================================================================

export interface SupabaseOrganization {
  readonly id: string;
  readonly name: string;
  readonly slug?: string | undefined;
}

export type SupabaseProjectStatus =
  | "ACTIVE_HEALTHY"
  | "COMING_UP"
  | "GOING_DOWN"
  | "RESTORING"
  | "PAUSED"
  | "FAILED"
  | "UNKNOWN";

export interface SupabaseProject {
  readonly id: string; // 20-character reference string
  readonly name: string;
  readonly organization_id: string;
  readonly region: string;
  readonly status: SupabaseProjectStatus | string;
  readonly created_at: string;
  readonly endpoint?: string | undefined;
}

export interface SupabasePoolerConfig {
  readonly identifier: string;
  readonly database_type: string;
  readonly is_using_scram_auth: boolean;
  readonly db_user: string;
  readonly db_host: string;
  readonly db_port: number;
  readonly db_name: string;
  readonly pool_mode: "transaction" | "session";
  readonly connection_string?: string | undefined;
  readonly default_pool_size?: number | undefined;
  readonly max_client_conn?: number | undefined;
}

export interface SupabaseCreateProjectInput {
  readonly name: string;
  readonly organization_id: string;
  readonly region: string;
  readonly db_pass: string;
  readonly plan?: string | undefined;
}

// ============================================================================
// 3. Connection & Workload Models
// ============================================================================

export type SupabaseWorkloadType =
  | "serverless"
  | "stateful"
  | "migration"
  | "hybrid";

export interface SupabaseConnectionConfig {
  readonly engine: SupportedDatabaseType;
  readonly host: string;
  readonly port: number;
  readonly databaseName: string;
  readonly user: string;
  readonly isPooled: boolean;
  readonly poolMode: "transaction" | "session";
  readonly databaseUrl: string;
  readonly directUrl?: string | undefined;
  readonly envVars: Readonly<Record<string, string>>;
}

// ============================================================================
// 4. Client & Adapter Interface Definitions
// ============================================================================

export interface SupabaseRestClientOptions {
  readonly accessToken: string;
  readonly baseUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchFn?: typeof fetch | undefined;
}

export interface SupabaseClientInterface {
  readonly accessToken: string;
  getOrganizations(): Promise<readonly SupabaseOrganization[]>;
  listProjects(): Promise<readonly SupabaseProject[]>;
  getProject(ref: string): Promise<SupabaseProject>;
  createProject(input: SupabaseCreateProjectInput): Promise<SupabaseProject>;
  getPoolerConfig(ref: string): Promise<readonly SupabasePoolerConfig[]>;
  resetDatabasePassword(ref: string, newPassword: string): Promise<void>;
  pollProjectUntilReady(
    ref: string,
    maxWaitMs?: number,
    pollIntervalMs?: number
  ): Promise<SupabaseProject>;
}

export interface SupabaseSetupAdapterOptions {
  readonly accessToken?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchFn?: typeof fetch | undefined;
  readonly client?: SupabaseClientInterface | undefined;
}

// ============================================================================
// 5. Provider Capabilities Constant
// ============================================================================

export const SUPABASE_PROVIDER_CAPABILITIES: DatabaseProviderCapabilities = {
  supportsReadOnlyDiscovery: true,
  supportsLocalConfigGen: true,
  supportsLocalLinkageFile: true,
  supportsRemoteResourceCreation: true,
  supportsRemoteSecretProvisioning: true,
  supportsRemoteUnlink: false, // In accordance with LaunchFlow safety: no remote deletion
  supportedEngines: ["postgresql"],
  supportsConnectionPooling: true,
  supportsBranching: true,
  supportsPointInTimeRecovery: true,
  supportsIpAllowlisting: true,
  supportedRegions: [
    "us-east-1",
    "us-east-2",
    "us-west-1",
    "ca-central-1",
    "eu-west-1",
    "eu-west-2",
    "eu-west-3",
    "eu-central-1",
    "ap-southeast-1",
    "ap-southeast-2",
    "ap-northeast-1",
    "ap-northeast-2",
    "ap-south-1",
    "sa-east-1"
  ],
  requiresExplicitPlanSelection: true,
  defaultPlanTier: "free"
};
