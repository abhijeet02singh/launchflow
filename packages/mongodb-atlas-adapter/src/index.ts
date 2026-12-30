/**
 * LaunchFlow Phase 2 — Milestone 2.5C.2: MongoDB Atlas Setup Adapter
 *
 * Public API Entry Point.
 */

export {
  MongoDbAtlasSetupAdapter,
  inspectLocalMongoDbAtlasProject
} from "./mongodb-atlas-adapter.js";

export { AtlasRestClient } from "./atlas-client.js";

export {
  buildAuthoritativeMongoUri,
  parseMongoConnectionUri,
  rfc3986EncodeComponent,
  safeDecodeUriComponent,
  type ParsedMongoUri
} from "./connection-resolver.js";

export {
  AtlasApiError,
  classifyAtlasError,
  redactAtlasCredentials
} from "./errors.js";

export {
  OfficialMongoTransportDriver,
  type OfficialMongoTransportDriverOptions,
  type MongoClientFactory,
  type MongoClientLike,
  type MongoClientDbLike,
  type MongoClientCommandResult
} from "./official-mongo-transport.js";

export {
  MONGODB_ATLAS_PROVIDER_CAPABILITIES,
  type AtlasAccessListEntry,
  type AtlasCluster,
  type AtlasConnectionStrings,
  type AtlasCreateAccessListEntryInput,
  type AtlasCreateClusterInput,
  type AtlasCreateDatabaseUserInput,
  type AtlasCreateProjectInput,
  type AtlasDatabaseUser,
  type AtlasDatabaseUserRole,
  type AtlasDatabaseUserScope,
  type AtlasOrganization,
  type AtlasProject,
  type AtlasProviderSettings,
  type AtlasRoleAssignment,
  type AtlasTokenResponse,
  type AtlasUpdateDatabaseUserInput,
  type AtlasClientInterface,
  type MongoDbAtlasLinkageMetadata,
  type MongoDbAtlasSetupAdapterOptions
} from "./types.js";

