import type {
  HostingEnvironmentTarget,
  SanitizedHostingEnvVarMetadata
} from "@launchflow/core";

export interface RenderOwner {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly type: "user" | "team" | string;
}

export interface RenderServiceDetails {
  readonly env?: "node" | "python" | "go" | "rust" | "docker" | "ruby" | "elixir" | string | undefined;
  readonly plan?: "free" | "starter" | "standard" | "pro" | "pro_plus" | string | undefined;
  readonly buildCommand?: string | undefined;
  readonly startCommand?: string | undefined;
  readonly healthCheckPath?: string | undefined;
  readonly numInstances?: number | undefined;
  readonly region?: string | undefined;
}

export interface RenderService {
  readonly id: string;
  readonly name: string;
  readonly ownerId: string;
  readonly type: "web_service" | "private_service" | "background_worker" | "cron_job" | "static_site" | string;
  readonly repo?: string | undefined;
  readonly branch?: string | undefined;
  readonly rootDir?: string | undefined;
  readonly autoDeploy?: "yes" | "no" | undefined;
  readonly serviceDetails?: RenderServiceDetails | undefined;
  readonly createdAt?: string | undefined;
  readonly updatedAt?: string | undefined;
  readonly suspended?: "suspended" | "not_suspended" | undefined;
}

export interface RenderLinkageMetadata {
  readonly schemaVersion: "1.0";
  readonly serviceId: string;
  readonly ownerId: string;
  readonly serviceType: "web_service" | string;
  readonly serviceName?: string | undefined;
  readonly repo?: string | undefined;
  readonly branch?: string | undefined;
  readonly rootDir?: string | undefined;
  readonly targetEnvironment?: HostingEnvironmentTarget | undefined;
  readonly linkedAt: number;
}

export interface RenderCreateServiceInput {
  readonly type: "web_service" | string;
  readonly name: string;
  readonly ownerId: string;
  readonly repo?: string | undefined;
  readonly branch?: string | undefined;
  readonly rootDir?: string | undefined;
  readonly autoDeploy?: "yes" | "no" | undefined;
  readonly serviceDetails?: RenderServiceDetails | undefined;
}

export interface RenderUpdateServiceInput {
  readonly name?: string | undefined;
  readonly branch?: string | undefined;
  readonly rootDir?: string | undefined;
  readonly autoDeploy?: "yes" | "no" | undefined;
  readonly serviceDetails?: RenderServiceDetails | undefined;
}

export interface RenderUpsertEnvVarInput {
  readonly serviceId: string;
  readonly key: string;
  readonly value: string;
}

export interface RenderDeleteEnvVarInput {
  readonly serviceId: string;
  readonly key: string;
}

export interface RenderPermissionsStatus {
  readonly authenticated: boolean;
  readonly accountIdentity: string | null;
  readonly owners: readonly RenderOwner[];
  readonly writePermissionsVerified: boolean;
  readonly status: "unknown" | "verified" | "denied";
}

export interface RenderSetupClientInterface {
  readonly apiKey: string;
  getOwners(): Promise<readonly RenderOwner[]>;
  listServices(options?: {
    readonly limit?: number | undefined;
    readonly cursor?: string | undefined;
    readonly ownerId?: string | undefined;
  }): Promise<readonly RenderService[]>;
  getService(serviceId: string): Promise<RenderService | null>;
  createService(input: RenderCreateServiceInput): Promise<RenderService>;
  updateService(serviceId: string, input: RenderUpdateServiceInput): Promise<RenderService>;
  listEnvVars(serviceId: string): Promise<readonly SanitizedHostingEnvVarMetadata[]>;
  upsertEnvVar(input: RenderUpsertEnvVarInput): Promise<boolean>;
  deleteEnvVar(input: RenderDeleteEnvVarInput): Promise<boolean>;
}

export interface RenderSetupAdapterOptions {
  readonly client?: RenderSetupClientInterface | undefined;
  readonly defaultEnvironment?: HostingEnvironmentTarget | undefined;
  readonly ownerId?: string | undefined;
}
