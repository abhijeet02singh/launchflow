export const PACKAGE_NAME = "@launchflow/neon-adapter" as const;
export const IMPLEMENTED = true as const;

export {
  NeonSetupAdapter,
  inspectLocalNeonProject
} from "./neon-adapter.js";

export {
  NeonRestClient
} from "./neon-client.js";

export {
  classifyNeonWorkload,
  buildNeonConnectionConfig,
  type NeonWorkloadType,
  type NeonConnectionPlan
} from "./connection-resolver.js";

export {
  NeonApiError,
  redactNeonApiKey,
  classifyNeonError,
  type NeonErrorCode
} from "./errors.js";

export type {
  NeonBranch,
  NeonBranchResponse,
  NeonBranchesListResponse,
  NeonCreateBranchInput,
  NeonCreateDatabaseInput,
  NeonCreateProjectInput,
  NeonCreateRoleInput,
  NeonDatabase,
  NeonDatabaseResponse,
  NeonDatabasesListResponse,
  NeonEndpoint,
  NeonEndpointsListResponse,
  NeonLinkageMetadata,
  NeonOrganization,
  NeonProject,
  NeonProjectCreateResponse,
  NeonProjectResponse,
  NeonProjectsListResponse,
  NeonRegion,
  NeonRegionsResponse,
  NeonRole,
  NeonRoleCreateResponse,
  NeonRolesListResponse,
  NeonSetupAdapterOptions,
  NeonSetupClientInterface,
  NeonSetupRestClientOptions,
  NeonUser,
  NeonUserMeResponse,
  NeonConnectionUriResponse
} from "./types.js";

