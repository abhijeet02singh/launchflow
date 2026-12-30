/**
 * LaunchFlow Phase 2 — Milestone 2.5C.2: MongoDB Atlas Adapter Types
 */

import type { DatabaseProviderCapabilities, SupportedDatabaseType } from "@launchflow/core";

// ============================================================================
// 1. Atlas API Data Models
// ============================================================================

export interface AtlasOrganization {
  readonly id: string;
  readonly name: string;
  readonly isDeleted?: boolean | undefined;
}

export interface AtlasProject {
  readonly id: string;
  readonly orgId: string;
  readonly name: string;
  readonly clusterCount?: number | undefined;
  readonly created?: string | undefined;
}

export interface AtlasConnectionStrings {
  readonly standard?: string | undefined;
  readonly standardSrv?: string | undefined;
  readonly private?: string | undefined;
  readonly privateSrv?: string | undefined;
}

export interface AtlasProviderSettings {
  readonly providerName: string;
  readonly instanceSizeName: string;
  readonly regionName: string;
  readonly backingProviderName?: string | undefined;
}

export interface AtlasCluster {
  readonly name: string;
  readonly groupId: string;
  readonly stateName: "IDLE" | "CREATING" | "UPDATING" | "DELETING" | "REPAIRING" | string;
  readonly mongoDBVersion?: string | undefined;
  readonly connectionStrings?: AtlasConnectionStrings | undefined;
  readonly providerSettings?: AtlasProviderSettings | undefined;
  readonly clusterType?: "REPLICASET" | "SHARDED" | "GEOSHARDED" | string | undefined;
  readonly createDate?: string | undefined;
}

export interface AtlasDatabaseUserRole {
  readonly roleName: string;
  readonly databaseName: string;
}

export interface AtlasDatabaseUserScope {
  readonly name: string;
  readonly type: "CLUSTER" | "DATA_LAKE" | string;
}

export interface AtlasDatabaseUser {
  readonly username: string;
  readonly databaseName: string;
  readonly groupId: string;
  readonly roles: readonly AtlasDatabaseUserRole[];
  readonly scopes?: readonly AtlasDatabaseUserScope[] | undefined;
  readonly deleteAfterDate?: string | undefined;
}

export interface AtlasCreateDatabaseUserInput {
  readonly username: string;
  readonly password: string;
  readonly databaseName?: string | undefined; // defaults to "admin"
  readonly roles: readonly AtlasDatabaseUserRole[];
  readonly scopes?: readonly AtlasDatabaseUserScope[] | undefined;
  readonly deleteAfterDate?: string | undefined;
}

export interface AtlasUpdateDatabaseUserInput {
  readonly password?: string | undefined;
  readonly roles?: readonly AtlasDatabaseUserRole[] | undefined;
  readonly scopes?: readonly AtlasDatabaseUserScope[] | undefined;
}

export interface AtlasAccessListEntry {
  readonly groupId?: string | undefined;
  readonly cidrBlock?: string | undefined;
  readonly ipAddress?: string | undefined;
  readonly comment?: string | undefined;
  readonly deleteAfterDate?: string | undefined;
}

export interface AtlasCreateAccessListEntryInput {
  readonly cidrBlock?: string | undefined;
  readonly ipAddress?: string | undefined;
  readonly comment?: string | undefined;
  readonly deleteAfterDate?: string | undefined;
}

export interface AtlasCreateProjectInput {
  readonly name: string;
  readonly orgId: string;
}

export interface AtlasCreateClusterInput {
  readonly name: string;
  readonly providerSettings: AtlasProviderSettings;
  readonly clusterType?: "REPLICASET" | "SHARDED" | string | undefined;
}

export interface AtlasTokenResponse {
  readonly access_token: string;
  readonly token_type: "Bearer" | string;
  readonly expires_in: number;
}

export interface AtlasRoleAssignment {
  readonly roleName: string;
  readonly groupId?: string | undefined;
  readonly orgId?: string | undefined;
}

// ============================================================================
// 2. Local Linkage Model (.mongodb-atlas/project.json)
// ============================================================================

export interface MongoDbAtlasLinkageMetadata {
  readonly schemaVersion: "1.0";
  readonly providerId: "mongodb-atlas";
  readonly engine: "mongodb";
  readonly orgId?: string | undefined;
  readonly projectId: string;
  readonly groupId?: string | undefined;
  readonly projectName?: string | undefined;
  readonly clusterName: string;
  readonly databaseName?: string | undefined;
  readonly connectionType: "srv" | "standard";
  readonly srvHost?: string | undefined;
  readonly authDatabase?: string | undefined;
  readonly environment: "preview" | "development" | "production";
  readonly linkedAt: string;
}

// ============================================================================
// 3. Client & Adapter Interface Specifications
// ============================================================================

export interface AtlasClientInterface {
  readonly isOAuth: boolean;
  getOrganizations(): Promise<readonly AtlasOrganization[]>;
  getProjects(): Promise<readonly AtlasProject[]>;
  getProject(projectId: string): Promise<AtlasProject | null>;
  createProject(input: AtlasCreateProjectInput): Promise<AtlasProject>;
  getClusters(projectId: string): Promise<readonly AtlasCluster[]>;
  getCluster(projectId: string, clusterName: string): Promise<AtlasCluster | null>;
  createCluster(projectId: string, input: AtlasCreateClusterInput): Promise<AtlasCluster>;
  getDatabaseUsers(projectId: string): Promise<readonly AtlasDatabaseUser[]>;
  getDatabaseUser(projectId: string, username: string, authDatabase?: string): Promise<AtlasDatabaseUser | null>;
  createDatabaseUser(projectId: string, input: AtlasCreateDatabaseUserInput): Promise<AtlasDatabaseUser>;
  updateDatabaseUser(projectId: string, username: string, input: AtlasUpdateDatabaseUserInput, authDatabase?: string): Promise<AtlasDatabaseUser>;
  getAccessList(projectId: string): Promise<readonly AtlasAccessListEntry[]>;
  addAccessListEntry(projectId: string, entry: AtlasCreateAccessListEntryInput): Promise<readonly AtlasAccessListEntry[]>;
}

export interface MongoDbAtlasSetupAdapterOptions {
  readonly clientId?: string | undefined;
  readonly clientSecret?: string | undefined;
  readonly publicKey?: string | undefined;
  readonly privateKey?: string | undefined;
  readonly defaultGroupId?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchFn?: typeof fetch | undefined;
}

// ============================================================================
// 4. Provider Capabilities
// ============================================================================

export const MONGODB_ATLAS_PROVIDER_CAPABILITIES: DatabaseProviderCapabilities = {
  supportsReadOnlyDiscovery: true,
  supportsLocalConfigGen: true,
  supportsLocalLinkageFile: true,
  supportsRemoteResourceCreation: true,
  supportsRemoteSecretProvisioning: true,
  supportsRemoteUnlink: false,
  supportedEngines: ["mongodb" as SupportedDatabaseType],
  supportsConnectionPooling: true,
  supportsBranching: false,
  supportsPointInTimeRecovery: true,
  supportsIpAllowlisting: true,
  supportedRegions: [
    "AWS:us-east-1",
    "AWS:us-east-2",
    "AWS:us-west-2",
    "AWS:eu-west-1",
    "AWS:ap-southeast-1",
    "GCP:us-central1",
    "GCP:europe-west1",
    "AZURE:eastus"
  ],
  requiresExplicitPlanSelection: false,
  defaultPlanTier: "M0"
};
