export const PACKAGE_NAME = "@launchflow/netlify-adapter" as const;

export {
  NetlifySetupAdapter,
  inspectLocalNetlifyProject,
  isEnvReplacementExplicitlyAuthorized,
  isGitLinkReplacementExplicitlyAuthorized
} from "./netlify-adapter.js";

export {
  NetlifySetupRestClient,
  classifyNetlify404,
  mapNetlifyContextToTarget,
  mapTargetToNetlifyContext,
  type Netlify404Classification,
  type NetlifySetupRestClientOptions
} from "./netlify-rest-client.js";

export type {
  NetlifyAccountResponse,
  NetlifyAddEnvInput,
  NetlifyBuildSettings,
  NetlifyCreateSiteInput,
  NetlifyEnvVarValue,
  NetlifyGitRepo,
  NetlifyPermissionsStatus,
  NetlifyRawEnvVar,
  NetlifySetupAdapterOptions,
  NetlifySetupClientInterface,
  NetlifySiteDetails,
  NetlifySiteSummary,
  NetlifyUpdateSiteInput,
  NetlifyUserResponse
} from "./types.js";

