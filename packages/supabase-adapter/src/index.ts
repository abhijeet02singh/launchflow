/**
 * LaunchFlow Phase 2 — Milestone 2.5B.4: Supabase PostgreSQL Setup Adapter
 *
 * Public Exports
 */

export {
  SupabaseSetupAdapter,
  inspectLocalSupabaseProject
} from "./supabase-adapter.js";

export {
  SupabaseRestClient
} from "./supabase-client.js";

export {
  isValidSupabasePoolerHost,
  validatePoolerConfig,
  classifySupabaseWorkload,
  buildSupabaseConnectionConfig,
  SUPABASE_POOLER_HOST_REGEX
} from "./connection-resolver.js";

export {
  SupabaseApiError,
  redactSupabaseToken,
  classifySupabaseError,
  type SupabaseErrorCode
} from "./errors.js";

export {
  SUPABASE_PROVIDER_CAPABILITIES,
  type SupabaseLinkageMetadata,
  type SupabaseOrganization,
  type SupabaseProject,
  type SupabaseProjectStatus,
  type SupabasePoolerConfig,
  type SupabaseCreateProjectInput,
  type SupabaseWorkloadType,
  type SupabaseConnectionConfig,
  type SupabaseRestClientOptions,
  type SupabaseClientInterface,
  type SupabaseSetupAdapterOptions
} from "./types.js";

