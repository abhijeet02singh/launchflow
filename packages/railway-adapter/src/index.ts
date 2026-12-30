export const PACKAGE_NAME = "@launchflow/railway-adapter" as const;
export const IMPLEMENTED = true as const;

export {
  RailwaySetupAdapter,
  inspectLocalRailwayProject,
  isEnvReplacementExplicitlyAuthorized
} from "./railway-adapter.js";

export {
  RailwayGraphQLClient,
  type RailwayGraphQLClientOptions
} from "./railway-graphql-client.js";

export type {
  RailwayCreateProjectInput,
  RailwayCreateServiceInput,
  RailwayDeleteVariableInput,
  RailwayEnvironment,
  RailwayLinkageMetadata,
  RailwayPermissionsStatus,
  RailwayProject,
  RailwayProjectWithDetails,
  RailwayService,
  RailwaySetupAdapterOptions,
  RailwaySetupClientInterface,
  RailwayTeam,
  RailwayUpdateServiceInstanceInput,
  RailwayUpsertVariableInput,
  RailwayUser
} from "./types.js";
