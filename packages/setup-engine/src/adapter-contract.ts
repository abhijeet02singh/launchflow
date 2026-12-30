import type {
  AuthorizedMutationCapability,
  AuthorizedUnlinkCapability,
  BackendBuildInferenceResult,
  BackendHealthCheckEvidence,
  BackendHostingBuildSettings,
  BackendPortBindingEvidence,
  BackendRuntimeType,
  DiscoveredRemoteResource,
  HostingBuildSettings,
  HostingEnvironmentTarget,
  HostingEnvVarType,
  MutationExecutionResult,
  PlannedFileClassification,
  PlannedFileMutation,
  PlannedRemoteMutation,
  PrerequisiteStatus,
  PublicSecretWarning,
  RemoteMutationOperationKind,
  SanitizedHostingEnvVarMetadata,
  SecretRequirement,
  SetupContext,
  SetupPlanInput,
  SetupProviderAdapter,
  SetupProviderCapabilities,
  SetupProviderCategory
} from "@launchflow/core";

export type {
  AuthorizedMutationCapability,
  AuthorizedUnlinkCapability,
  BackendBuildInferenceResult,
  BackendHealthCheckEvidence,
  BackendHostingBuildSettings,
  BackendPortBindingEvidence,
  BackendRuntimeType,
  DiscoveredRemoteResource,
  HostingBuildSettings,
  HostingEnvironmentTarget,
  HostingEnvVarType,
  MutationExecutionResult,
  PlannedFileClassification,
  PlannedFileMutation,
  PlannedRemoteMutation,
  PrerequisiteStatus,
  PublicSecretWarning,
  RemoteMutationOperationKind,
  SanitizedHostingEnvVarMetadata,
  SecretRequirement,
  SetupContext,
  SetupPlanInput,
  SetupProviderAdapter,
  SetupProviderCapabilities,
  SetupProviderCategory
};

/**
 * Validates that a candidate object adheres to the universal SetupProviderAdapter contract.
 */
export function isSetupProviderAdapter(value: unknown): value is SetupProviderAdapter {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate["id"] === "string" &&
    typeof candidate["displayName"] === "string" &&
    typeof candidate["category"] === "string" &&
    typeof candidate["capabilities"] === "object" &&
    typeof candidate["checkPrerequisites"] === "function" &&
    typeof candidate["listExistingProjects"] === "function" &&
    typeof candidate["planLocalFiles"] === "function" &&
    typeof candidate["planRemoteMutations"] === "function" &&
    typeof candidate["getSecretRequirements"] === "function" &&
    typeof candidate["executeApprovedMutation"] === "function" &&
    typeof candidate["verifyLinkage"] === "function" &&
    typeof candidate["reconcileUncertainState"] === "function" &&
    typeof candidate["unlinkRemote"] === "function"
  );
}

