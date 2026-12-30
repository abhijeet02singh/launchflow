export const PACKAGE_NAME = "@launchflow/vercel-adapter" as const;
export const IMPLEMENTED = true as const;

export {
  VercelSetupAdapter,
  inspectLocalVercelProject,
  isEnvReplacementExplicitlyAuthorized
} from "./vercel-adapter.js";

export {
  VercelSetupRestClient,
  type VercelSetupRestClientOptions
} from "./vercel-rest-client.js";

export type {
  VercelAddEnvInput,
  VercelCreateProjectInput,
  VercelGitLink,
  VercelPermissionsStatus,
  VercelProjectDetails,
  VercelProjectSummary,
  VercelRawEnvVar,
  VercelSetupAdapterOptions,
  VercelSetupClientInterface,
  VercelTeamResponse,
  VercelUpdateProjectInput,
  VercelUserResponse
} from "./types.js";

