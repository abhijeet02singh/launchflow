import type {
  HostingBuildSettings,
  HostingEnvironmentTarget,
  HostingEnvVarType,
  SanitizedHostingEnvVarMetadata
} from "@launchflow/core";

export interface VercelSetupAdapterOptions {
  readonly client?: VercelSetupClientInterface | undefined;
  readonly token?: string | undefined;
  readonly teamId?: string | undefined;
}

export interface VercelUserResponse {
  readonly id: string;
  readonly username: string;
  readonly email: string;
  readonly name?: string | null | undefined;
}

export interface VercelTeamResponse {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly membership?: { readonly role: string } | undefined;
}

export interface VercelGitLink {
  readonly type: string;
  readonly repo?: string | undefined;
  readonly org?: string | undefined;
  readonly repoId?: number | string | undefined;
}

export interface VercelProjectSummary {
  readonly id: string;
  readonly name: string;
  readonly accountId: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly framework?: string | null | undefined;
  readonly link?: VercelGitLink | null | undefined;
}

export interface VercelProjectDetails extends VercelProjectSummary {
  readonly buildCommand?: string | null | undefined;
  readonly outputDirectory?: string | null | undefined;
  readonly rootDirectory?: string | null | undefined;
  readonly installCommand?: string | null | undefined;
}

export interface VercelRawEnvVar {
  readonly id: string;
  readonly key: string;
  readonly value?: string | undefined;
  readonly type: string;
  readonly target: string | readonly string[];
  readonly configurationId?: string | null | undefined;
  readonly createdAt?: number | undefined;
  readonly updatedAt?: number | undefined;
}

export interface VercelCreateProjectInput {
  readonly name: string;
  readonly framework?: string | null | undefined;
  readonly buildCommand?: string | null | undefined;
  readonly outputDirectory?: string | null | undefined;
  readonly rootDirectory?: string | null | undefined;
  readonly gitRepository?: { readonly type: "github"; readonly repo: string } | undefined;
}

export interface VercelUpdateProjectInput {
  readonly framework?: string | null | undefined;
  readonly buildCommand?: string | null | undefined;
  readonly outputDirectory?: string | null | undefined;
  readonly rootDirectory?: string | null | undefined;
  readonly installCommand?: string | null | undefined;
}

export interface VercelAddEnvInput {
  readonly key: string;
  readonly value: string;
  readonly type: HostingEnvVarType;
  readonly target: readonly HostingEnvironmentTarget[];
}

export interface VercelPermissionsStatus {
  readonly authenticated: boolean;
  readonly accountIdentity: string | null;
  readonly teamId: string | null;
  readonly teamRole: string | null;
  readonly projectCreate: "verified" | "unknown" | "missing";
  readonly buildConfigWrite: "verified" | "unknown" | "missing";
  readonly envAdd: "verified" | "unknown" | "missing";
  readonly envUpdate: "verified" | "unknown" | "missing";
  readonly envDelete: "verified" | "unknown" | "missing";
  readonly gitLinkWrite: "verified" | "unknown" | "missing";
}

export interface VercelSetupClientInterface {
  getAuthenticatedUser(): Promise<VercelUserResponse>;
  listTeams(): Promise<readonly VercelTeamResponse[]>;
  listProjects(): Promise<readonly VercelProjectSummary[]>;
  getProject(projectIdOrName: string): Promise<VercelProjectDetails | null>;
  createProject(input: VercelCreateProjectInput): Promise<VercelProjectDetails>;
  updateProject(projectId: string, input: VercelUpdateProjectInput): Promise<VercelProjectDetails>;
  listEnvVars(projectId: string): Promise<readonly SanitizedHostingEnvVarMetadata[]>;
  addEnvVar(projectId: string, input: VercelAddEnvInput): Promise<SanitizedHostingEnvVarMetadata>;
  updateEnvVar(projectId: string, envId: string, input: Partial<VercelAddEnvInput>): Promise<SanitizedHostingEnvVarMetadata>;
  deleteEnvVar(projectId: string, envId: string): Promise<void>;
  linkGitRepo(projectId: string, link: { readonly type: "github"; readonly repo: string }): Promise<VercelGitLink>;
  unlinkGitRepo(projectId: string): Promise<void>;
}

