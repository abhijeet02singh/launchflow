/**
 * @launchflow/github-adapter
 * Phase 2 Milestone 2.2 — GitHub Setup & Repository Connection Adapter
 */
export const PACKAGE_NAME = "@launchflow/github-adapter" as const;
export const IMPLEMENTED = true as const;

export {
  GitHubSetupAdapter,
  createGitHubSetupAdapter,
  parseGitHubOwnerRepo,
  type GitHubSetupAdapterOptions
} from "./github-adapter.js";

export {
  GitHubClient,
  GitHubApiError,
  type GitHubClientOptions,
  type AuthenticatedUser,
  type DiscoveredRepository,
  type ActionsPublicKey,
  type ActionsSecretMetadata,
  type CreateRepoOptions,
  type GitHubReleaseAsset,
  type GitHubReleaseRecord,
  type CreateGitHubReleaseOptions,
  type UploadReleaseAssetOptions
} from "./github-client.js";

export {
  sealSecretPayload,
  openSealedBoxForTesting,
  generateKeyPairForTesting
} from "./sealed-box.js";
