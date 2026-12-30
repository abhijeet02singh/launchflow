export const PACKAGE_NAME = "@launchflow/render-adapter" as const;
export const IMPLEMENTED = true as const;

export {
  RenderSetupAdapter,
  inspectLocalRenderService,
  isEnvReplacementExplicitlyAuthorized
} from "./render-adapter.js";

export {
  RenderRestClient,
  type RenderSetupRestClientOptions
} from "./render-rest-client.js";

export type {
  RenderCreateServiceInput,
  RenderDeleteEnvVarInput,
  RenderLinkageMetadata,
  RenderOwner,
  RenderPermissionsStatus,
  RenderService,
  RenderServiceDetails,
  RenderSetupAdapterOptions,
  RenderSetupClientInterface,
  RenderUpdateServiceInput,
  RenderUpsertEnvVarInput
} from "./types.js";

