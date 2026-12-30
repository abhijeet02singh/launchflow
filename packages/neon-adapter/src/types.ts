import type { HostingEnvironmentTarget } from "@launchflow/core";

// ============================================================================
// 1. Neon API v2 Data Models
// ============================================================================

export interface NeonUser {
  readonly id: string;
  readonly email?: string | undefined;
  readonly name?: string | undefined;
  readonly plan?: string | undefined;
}

export interface NeonOrganization {
  readonly id: string;
  readonly name: string;
}

export interface NeonUserMeResponse {
  readonly user: NeonUser;
  readonly organizations?: readonly NeonOrganization[] | undefined;
}

export interface NeonRegion {
  readonly id: string;
  readonly name: string;
}

export interface NeonRegionsResponse {
  readonly regions: readonly NeonRegion[];
}

export interface NeonProject {
  readonly id: string;
  readonly name: string;
  readonly region_id: string;
  readonly pg_version: number;
  readonly created_at: string;
  readonly updated_at?: string | undefined;
}

export interface NeonProjectsListResponse {
  readonly projects: readonly NeonProject[];
  readonly pagination?: {
    readonly cursor?: string | undefined;
  } | undefined;
}

export interface NeonProjectResponse {
  readonly project: NeonProject;
}

export interface NeonBranch {
  readonly id: string;
  readonly project_id: string;
  readonly name: string;
  readonly current_state: string;
  readonly default: boolean;
  readonly parent_id?: string | undefined;
  readonly parent_timestamp?: string | undefined;
  readonly parent_lsn?: string | undefined;
}

export interface NeonBranchesListResponse {
  readonly branches: readonly NeonBranch[];
}

export interface NeonBranchResponse {
  readonly branch: NeonBranch;
}

export interface NeonDatabase {
  readonly id: number;
  readonly branch_id: string;
  readonly name: string;
  readonly owner_name: string;
  readonly created_at: string;
}

export interface NeonDatabasesListResponse {
  readonly databases: readonly NeonDatabase[];
}

export interface NeonDatabaseResponse {
  readonly database: NeonDatabase;
}

export interface NeonRole {
  readonly name: string;
  readonly branch_id: string;
  readonly created_at?: string | undefined;
  readonly protected?: boolean | undefined;
}

export interface NeonRolesListResponse {
  readonly roles: readonly NeonRole[];
}

export interface NeonRoleCreateResponse {
  readonly role: {
    readonly name: string;
    readonly password?: string | undefined;
    readonly branch_id: string;
  };
}

export interface NeonEndpoint {
  readonly id: string;
  readonly project_id: string;
  readonly branch_id: string;
  readonly host: string;
  readonly current_state: string;
  readonly type: "read_write" | "read_only";
  readonly autoscaling_limit_min_cu?: number | undefined;
  readonly autoscaling_limit_max_cu?: number | undefined;
  readonly suspend_timeout_seconds?: number | undefined;
}

export interface NeonEndpointsListResponse {
  readonly endpoints: readonly NeonEndpoint[];
}

export interface NeonConnectionUriResponse {
  readonly uri: string;
}

// ============================================================================
// 2. Neon API Creation & Mutation Payloads
// ============================================================================

export interface NeonCreateProjectInput {
  readonly name?: string | undefined;
  readonly region_id: string;
  readonly pg_version?: number | undefined;
  readonly org_id?: string | undefined;
  readonly autoscaling_limit_min_cu?: number | undefined;
  readonly autoscaling_limit_max_cu?: number | undefined;
  readonly suspend_timeout_seconds?: number | undefined;
}

export interface NeonProjectCreateResponse {
  readonly project: NeonProject;
  readonly connection_uris?: readonly {
    readonly connection_uri: string;
    readonly connection_parameters?: Record<string, string> | undefined;
  }[] | undefined;
  readonly roles?: readonly {
    readonly name: string;
    readonly password?: string | undefined;
  }[] | undefined;
  readonly databases?: readonly {
    readonly id: number;
    readonly name: string;
    readonly owner_name: string;
  }[] | undefined;
  readonly endpoints?: readonly NeonEndpoint[] | undefined;
  readonly branch?: NeonBranch | undefined;
}

export interface NeonCreateBranchInput {
  readonly name?: string | undefined;
  readonly parent_id?: string | undefined;
  readonly parent_timestamp?: string | undefined;
  readonly parent_lsn?: string | undefined;
}

export interface NeonCreateDatabaseInput {
  readonly name: string;
  readonly owner_name: string;
}

export interface NeonCreateRoleInput {
  readonly name: string;
}

// ============================================================================
// 3. Local Linkage Metadata
// ============================================================================

export interface NeonLinkageMetadata {
  readonly schemaVersion: "1.0";
  readonly providerId: "neon";
  readonly projectId: string;
  readonly branchId: string;
  readonly regionId: string;
  readonly pgVersion: number;
  readonly targetEnvironment: HostingEnvironmentTarget;
  readonly linkedAt: number;
}

// ============================================================================
// 4. Client & Adapter Interface Definitions
// ============================================================================

export interface NeonSetupRestClientOptions {
  readonly apiKey: string;
  readonly baseUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchFn?: typeof fetch | undefined;
}

export interface NeonSetupClientInterface {
  readonly apiKey: string;
  getMe(): Promise<NeonUserMeResponse>;
  listRegions(orgId?: string): Promise<NeonRegionsResponse>;
  listProjects(cursor?: string, limit?: number, orgId?: string): Promise<NeonProjectsListResponse>;
  getProject(projectId: string): Promise<NeonProjectResponse>;
  createProject(input: NeonCreateProjectInput): Promise<NeonProjectCreateResponse>;
  listBranches(projectId: string): Promise<NeonBranchesListResponse>;
  getBranch(projectId: string, branchId: string): Promise<NeonBranchResponse>;
  createBranch(projectId: string, input: NeonCreateBranchInput): Promise<NeonBranchResponse>;
  listDatabases(projectId: string, branchId: string): Promise<NeonDatabasesListResponse>;
  createDatabase(projectId: string, branchId: string, input: NeonCreateDatabaseInput): Promise<NeonDatabaseResponse>;
  listRoles(projectId: string, branchId: string): Promise<NeonRolesListResponse>;
  createRole(projectId: string, branchId: string, input: NeonCreateRoleInput): Promise<NeonRoleCreateResponse>;
  resetRolePassword(projectId: string, branchId: string, roleName: string): Promise<NeonRoleCreateResponse>;
  listEndpoints(projectId: string): Promise<NeonEndpointsListResponse>;
  getConnectionUri(projectId: string, params: {
    readonly database_name: string;
    readonly role_name: string;
    readonly branch_id?: string | undefined;
    readonly endpoint_id?: string | undefined;
    readonly pooled?: boolean | undefined;
  }): Promise<NeonConnectionUriResponse>;
}

export interface NeonSetupAdapterOptions {
  readonly client?: NeonSetupClientInterface | undefined;
  readonly apiKey?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchFn?: typeof fetch | undefined;
}

