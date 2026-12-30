import type {
  HostingBuildSettings,
  HostingEnvironmentTarget,
  HostingEnvVarType,
  SanitizedHostingEnvVarMetadata
} from "@launchflow/core";

export interface NetlifySetupAdapterOptions {
  readonly client?: NetlifySetupClientInterface | undefined;
  readonly token?: string | undefined;
  readonly accountId?: string | undefined;
  readonly accountSlug?: string | undefined;
}

export interface NetlifyUserResponse {
  readonly id: string;
  readonly email?: string | undefined;
  readonly full_name?: string | null | undefined;
  readonly slug?: string | undefined;
}

export interface NetlifyAccountResponse {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly type?: string | undefined;
  readonly roles_allowed?: readonly string[] | undefined;
  readonly default_account?: boolean | undefined;
}

export interface NetlifyGitRepo {
  readonly provider?: string | undefined;
  readonly repo_path?: string | undefined;
  readonly repo_branch?: string | undefined;
  readonly id?: number | string | undefined;
  readonly deploy_key_id?: string | undefined;
}

export interface NetlifyBuildSettings {
  readonly cmd?: string | null | undefined;
  readonly dir?: string | null | undefined;
  readonly base?: string | null | undefined;
  readonly functions_dir?: string | null | undefined;
}

export interface NetlifySiteSummary {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly admin_url: string;
  readonly accountId?: string | undefined;
  readonly accountSlug?: string | undefined;
  readonly createdAt?: string | number | undefined;
  readonly updatedAt?: string | number | undefined;
  readonly repo?: NetlifyGitRepo | null | undefined;
  readonly buildSettings?: NetlifyBuildSettings | null | undefined;
  readonly customDomain?: string | null | undefined;
}

export interface NetlifySiteDetails extends NetlifySiteSummary {
  readonly plugins?: readonly unknown[] | undefined;
}

export interface NetlifyCreateSiteInput {
  readonly name?: string | undefined;
  readonly custom_domain?: string | undefined;
  readonly repo?: {
    readonly provider: "github";
    readonly repo_path: string;
    readonly repo_branch?: string | undefined;
  } | undefined;
  readonly build_settings?: NetlifyBuildSettings | undefined;
}

export interface NetlifyUpdateSiteInput {
  readonly name?: string | undefined;
  readonly repo?: NetlifyGitRepo | null | undefined;
  readonly build_settings?: NetlifyBuildSettings | undefined;
}

export interface NetlifyEnvVarValue {
  readonly id?: string | undefined;
  readonly context: "all" | "production" | "deploy-preview" | "branch-deploy" | "dev";
  readonly value?: string | undefined;
  readonly context_parameter?: string | null | undefined;
}

export interface NetlifyRawEnvVar {
  readonly key: string;
  readonly scopes?: readonly string[] | undefined;
  readonly values?: readonly NetlifyEnvVarValue[] | undefined;
  readonly is_secret?: boolean | undefined;
  readonly updated_at?: string | undefined;
}

export interface NetlifyAddEnvInput {
  readonly key: string;
  readonly value: string;
  readonly scopes?: readonly string[] | undefined;
  readonly context?: HostingEnvironmentTarget | "all" | "production" | "deploy-preview" | "dev" | undefined;
  readonly isSecret?: boolean | undefined;
}

export interface NetlifyPermissionsStatus {
  readonly authenticated: boolean;
  readonly accountIdentity: string | null;
  readonly accountId: string | null;
  readonly accountRole: string | null;
  readonly siteCreate: "verified" | "unknown" | "missing";
  readonly buildConfigWrite: "verified" | "unknown" | "missing";
  readonly envAdd: "verified" | "unknown" | "missing";
  readonly envUpdate: "verified" | "unknown" | "missing";
  readonly envDelete: "verified" | "unknown" | "missing";
  readonly gitLinkWrite: "verified" | "unknown" | "missing";
}

export interface NetlifySetupClientInterface {
  getAuthenticatedUser(): Promise<NetlifyUserResponse>;
  listAccounts(): Promise<readonly NetlifyAccountResponse[]>;
  listSites(accountIdOrSlug?: string): Promise<readonly NetlifySiteSummary[]>;
  getSite(siteId: string): Promise<NetlifySiteDetails | null>;
  createSite(input: NetlifyCreateSiteInput, accountSlug?: string): Promise<NetlifySiteDetails>;
  updateSite(siteId: string, input: NetlifyUpdateSiteInput): Promise<NetlifySiteDetails>;
  deleteSite(siteId: string): Promise<void>;
  listEnvVars(siteId: string, accountId?: string): Promise<readonly SanitizedHostingEnvVarMetadata[]>;
  addEnvVar(siteId: string, input: NetlifyAddEnvInput, accountId?: string): Promise<SanitizedHostingEnvVarMetadata>;
  updateEnvVar(siteId: string, key: string, input: NetlifyAddEnvInput, accountId?: string): Promise<SanitizedHostingEnvVarMetadata>;
  deleteEnvVar(siteId: string, key: string, accountId?: string): Promise<void>;
  linkGitRepo(
    siteId: string,
    repo: { readonly provider: "github"; readonly repo_path: string; readonly repo_branch?: string | undefined }
  ): Promise<NetlifySiteDetails>;
  unlinkGitRepo(siteId: string): Promise<void>;
}
