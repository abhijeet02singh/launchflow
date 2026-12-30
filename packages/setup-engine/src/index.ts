export const PACKAGE_NAME = "@launchflow/setup-engine" as const;
export const IMPLEMENTED = true as const;

export {
  evaluateAndroidProviders,
  evaluateTargetCompatibility,
  evaluateWebProviders,
  getAndroidProviderSecretsChecklist,
  getWebProviderSecretsChecklist,
  resolveEffectiveAndroidFramework,
  resolveEffectiveWebFramework
} from "./provider-catalog.js";

export {
  InquirerPromptAdapter,
  SetupCancelledError,
  isInteractiveEnvironment,
  type ConfirmPromptConfig,
  type InputPromptConfig,
  type PromptAdapter,
  type SelectOption,
  type SelectPromptConfig
} from "./prompt-adapter.js";

export {
  assembleSetupPlan,
  buildAndroidPipelinePlan,
  buildWebPipelinePlan,
  createCancelledSetupPlan,
  createUnsupportedSetupPlan,
  type AndroidPipelineSelectionInput,
  type WebPipelineSelectionInput
} from "./plan-builder.js";

export { runSetupWizard, type SetupWizardOptions } from "./setup-wizard.js";

// ============================================================================
// Phase 2 Interactive Setup Engine — Milestone 2.1 Exports
// ============================================================================

export {
  isSetupProviderAdapter,
  type AuthorizedMutationCapability,
  type AuthorizedUnlinkCapability,
  type DiscoveredRemoteResource,
  type HostingBuildSettings,
  type HostingEnvironmentTarget,
  type HostingEnvVarType,
  type MutationExecutionResult,
  type PlannedFileClassification,
  type PlannedFileMutation,
  type PlannedRemoteMutation,
  type PrerequisiteStatus,
  type PublicSecretWarning,
  type RemoteMutationOperationKind,
  type SanitizedHostingEnvVarMetadata,
  type SecretRequirement,
  type SetupContext,
  type SetupPlanInput,
  type SetupProviderAdapter,
  type SetupProviderCapabilities,
  type SetupProviderCategory
} from "./adapter-contract.js";

export {
  SetupStateMachine,
  VALID_SETUP_TRANSITIONS,
  type StateTransitionRecord
} from "./state-machine.js";

export {
  evaluateSetupRecommendations
} from "./recommendation-engine.js";

export {
  clearKeyCacheForTesting,
  computeTokenSignature,
  consumePlanApprovalToken,
  generatePlanApprovalToken,
  getOrCreateSigningKey,
  getSecureFallbackDir,
  isTokenConsumed,
  resetConsumedTokensForTesting,
  resolveSigningKeyDir,
  rotateSigningKey,
  validatePlanApprovalToken,
  type GenerateTokenOptions,
  type TokenValidationOptions
} from "./approval-token.js";

export {
  ExecutionSession,
  type ExecutionSessionOptions,
  type JournalActionRecord,
  type SessionPlan
} from "./execution-session.js";

export {
  EphemeralCredentialBroker,
  buildMinimalCliEnv,
  zeroizeBuffer
} from "./credential-broker.js";

// ============================================================================
// Phase 2 Frontend Hosting Integration — Milestone 2.3A Shared Foundation
// ============================================================================

export {
  FRAMEWORK_PUBLIC_PREFIXES,
  SENSITIVE_KEY_PATTERN,
  classifyHostingEnvironmentVariable,
  isPublicSecretExplicitlyConfirmed,
  isPublicSecretExplicitlyConfirmedForTargets,
  inferHostingBuildSettings,
  parseWhitelistedHostingError,
  assertValidHostingEnvResponse,
  sanitizeHostingEnvMetadataList,
  type HostingBuildInferenceResult
} from "./hosting-foundation.js";

// ============================================================================
// Phase 2 Backend Hosting Integration — Milestone 2.4A Shared Foundation
// ============================================================================

export {
  analyzePortBinding,
  detectHealthCheckRoute,
  extractBackendEnvironmentRequirements,
  inferBackendHostingBuildSettings,
  sanitizeBackendEnvRequirements,
  validateBackendBuildSettings
} from "./backend-foundation.js";

export type {
  BackendBuildInferenceResult,
  BackendHealthCheckEvidence,
  BackendHostingBuildSettings,
  BackendPortBindingEvidence,
  BackendRuntimeType
} from "./adapter-contract.js";

// ============================================================================
// Phase 2 Backend Hosting Integration — Milestone 2.4D Intelligence & Setup
// ============================================================================

export {
  discoverBackendServices,
  evaluateBackendReadiness,
  evaluateBackendProviderRecommendations,
  getBackendProviderCapabilityMatrix,
  generateConsolidatedBackendSetupPlan,
  resolveLocalRailwayLinkage,
  resolveLocalRenderLinkage,
  synthesizeBackendIntelligence,
  type LocalRailwayLinkageInfo,
  type LocalRenderLinkageInfo,
  type DiscoverBackendServicesOptions,
  type EvaluateReadinessContext,
  type RecommendationEngineOptions,
  type GeneratePlanOptions,
  type SynthesizeBackendIntelligenceOptions
} from "./backend-intelligence.js";

// ============================================================================
// Phase 2 Milestone 2.4E — Cross-Provider Orchestration & Multi-Service
// ============================================================================

export {
  discoverOrchestratedServices,
  buildServiceDependencyGraph,
  assignServiceProviders,
  generateConsolidatedOrchestrationPlan,
  executeOrchestratedPlan,
  synthesizeOrchestrationIntelligence,
  type DiscoverOrchestratedServicesOptions,
  type BuildDependencyGraphOptions,
  type ProviderAssignmentOptions,
  type ProviderAssignmentResult,
  type GenerateOrchestrationPlanOptions,
  type ExecuteOrchestratedPlanOptions,
  type SynthesizeOrchestrationOptions
} from "./service-orchestration.js";

// ============================================================================
// Phase 2 Milestone 2.5A & 2.5C.3A — Database Foundation & Verification Engine
// ============================================================================

export {
  sanitizeDatabaseUri,
  createDatabaseEngineMetadata,
  EphemeralSecretBroker,
  MockDatabaseProbeRunner,
  type CreateEngineMetadataOptions,
  type DatabaseProbeRunnerInterface,
  type MockProbeBehavior
} from "./database-foundation.js";

export {
  MongoConnectivityVerifier,
  MockMongoTransportDriver,
  type MongoConnectivityVerifierOptions,
  type MockMongoTransportBehavior
} from "./mongo-verifier.js";

// ============================================================================
// Phase 2 Milestone 2.5C.3C.3 — Verification Persistence & Exclusive Locking
// ============================================================================

export {
  DATABASE_VERIFICATION_FILENAME,
  DATABASE_VERIFICATION_LOCK_FILENAME,
  SUPPORTED_VERIFICATION_PERSISTENCE_SCHEMA_VERSION,
  resolveDatabaseStateDir,
  projectSafeVerificationForPersistence,
  validatePersistedVerificationDocument,
  loadPersistedDatabaseVerification,
  savePersistedDatabaseVerification,
  inspectDatabaseVerificationLock,
  acquireDatabaseVerificationLock,
  safeReleaseDatabaseLock,
  persistDatabaseVerificationResult,
  setCustomWindowsReplaceAdapterForTesting,
  setPreUnlinkHookForTesting,
  syncDirectoryIfSupported,
  type CustomWindowsReplaceAdapter,
  type DatabaseLockHandle,
  type DirectorySyncStatus,
  type DirectorySyncReport
} from "./database-persistence.js";







