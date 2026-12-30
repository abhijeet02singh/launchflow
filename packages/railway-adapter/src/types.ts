import type {
  HostingEnvironmentTarget,
  SanitizedHostingEnvVarMetadata
} from "@launchflow/core";

export interface RailwayUser {
  readonly id: string;
  readonly name: string | null;
  readonly email: string;
}

export interface RailwayTeam {
  readonly id: string;
  readonly name: string;
}

export interface RailwayEnvironment {
  readonly id: string;
  readonly name: string;
  readonly isEphemeral?: boolean | undefined;
}

export interface RailwayService {
  readonly id: string;
  readonly name: string;
  readonly icon?: string | null | undefined;
}

export interface RailwayProject {
  readonly id: string;
  readonly name: string;
  readonly description?: string | null | undefined;
  readonly createdAt?: string | undefined;
  readonly updatedAt?: string | undefined;
}

export interface RailwayProjectWithDetails extends RailwayProject {
  readonly services: readonly RailwayService[];
  readonly environments: readonly RailwayEnvironment[];
}

export interface RailwayLinkageMetadata {
  readonly schemaVersion: "1.0";
  readonly projectId: string;
  readonly serviceId: string;
  readonly environmentId: string;
  readonly teamId?: string | null | undefined;
  readonly projectName?: string | undefined;
  readonly serviceName?: string | undefined;
  readonly linkedAt: number;
}

export interface RailwayCreateProjectInput {
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly teamId?: string | undefined;
}

export interface RailwayCreateServiceInput {
  readonly projectId: string;
  readonly name?: string | undefined;
  readonly source?: {
    readonly repo?: string | undefined;
    readonly image?: string | undefined;
  } | undefined;
}

export interface RailwayUpdateServiceInstanceInput {
  readonly buildCommand?: string | null | undefined;
  readonly startCommand?: string | null | undefined;
  readonly rootDirectory?: string | null | undefined;
  readonly healthcheckPath?: string | null | undefined;
}

export interface RailwayUpsertVariableInput {
  readonly projectId: string;
  readonly environmentId: string;
  readonly serviceId?: string | undefined;
  readonly name: string;
  readonly value: string;
}

export interface RailwayDeleteVariableInput {
  readonly projectId: string;
  readonly environmentId: string;
  readonly serviceId?: string | undefined;
  readonly name: string;
}

export interface RailwayPermissionsStatus {
  readonly authenticated: boolean;
  readonly accountIdentity: string | null;
  readonly teams: readonly RailwayTeam[];
  readonly writePermissionsVerified: boolean;
  readonly status: "unknown" | "verified" | "denied";
}

export interface RailwaySetupClientInterface {
  readonly token: string;
  getMe(): Promise<{ readonly user: RailwayUser; readonly teams: readonly RailwayTeam[] }>;
  listProjects(): Promise<readonly RailwayProjectWithDetails[]>;
  getProject(projectId: string): Promise<RailwayProjectWithDetails | null>;
  createProject(input: RailwayCreateProjectInput): Promise<RailwayProject>;
  createService(input: RailwayCreateServiceInput): Promise<RailwayService>;
  updateServiceInstance(
    serviceId: string,
    environmentId: string,
    input: RailwayUpdateServiceInstanceInput
  ): Promise<boolean>;
  listVariables(
    projectId: string,
    environmentId: string,
    serviceId?: string
  ): Promise<readonly SanitizedHostingEnvVarMetadata[]>;
  upsertVariable(input: RailwayUpsertVariableInput): Promise<boolean>;
  deleteVariable(input: RailwayDeleteVariableInput): Promise<boolean>;
}

export interface RailwaySetupAdapterOptions {
  readonly client?: RailwaySetupClientInterface | undefined;
  readonly defaultEnvironment?: HostingEnvironmentTarget | undefined;
}
