import type {
  DeploymentStatus,
  DeployRequest,
  DeployResult,
  RollbackRequest,
  RollbackResult,
  WebProvider,
  WebProviderCapabilities
} from "@launchflow/core";
import type { Logger } from "@launchflow/logger";
import type { StateStoreOptions } from "@launchflow/snapshot-manager";

/**
 * Execution context supplied to WebDeploymentProvider operations.
 */
export interface ProviderContext {
  readonly canonicalProjectRoot: string;
  readonly workingDirectory: string;
  readonly dryRun: boolean;
  readonly logger: Logger;
  readonly signal?: AbortSignal | undefined;
  readonly environment?: Readonly<Record<string, string | undefined>> | undefined;
  readonly customSecrets?: readonly string[] | undefined;
  readonly stateStoreOptions?: StateStoreOptions | undefined;
}

/**
 * Outcome of the provider's `prepare` lifecycle phase.
 */
export interface PrepareResult {
  readonly success: boolean;
  readonly frameworkDetected?: string | undefined;
  readonly outputDirectory?: string | undefined;
  readonly warnings: readonly string[];
}

/**
 * Outcome of the provider's `validate` lifecycle phase.
 */
export interface ValidationResult {
  readonly valid: boolean;
  readonly detectedConfigPath?: string | undefined;
  readonly missingSecretNames: readonly string[];
  readonly errorMessages: readonly string[];
}

/**
 * Outcome of the provider's `verify` lifecycle phase (health check).
 */
export interface VerificationResult {
  readonly verified: boolean;
  readonly finalUrl: string;
  readonly statusCode: number;
  readonly durationMs: number;
  readonly redirectCount: number;
  readonly error?: string | undefined;
}

/**
 * Outcome of the provider's `cancel` lifecycle phase.
 */
export interface CancellationResult {
  readonly cancelled: boolean;
  readonly remoteDeploymentId: string;
  readonly reason?: string | undefined;
}

/**
 * Provider deployment status query result.
 */
export interface StatusResult {
  readonly remoteDeploymentId: string;
  readonly status: DeploymentStatus;
  readonly deploymentUrl?: string | undefined;
  readonly readyState?: string | undefined;
  readonly error?: string | undefined;
  readonly rawResponse?: unknown;
}

/**
 * Universal web deployment provider contract.
 * Every concrete provider adapter (Vercel, Netlify, Railway, Render, GitHub Actions)
 * implements this interface.
 */
export interface WebDeploymentProvider {
  readonly provider: WebProvider;
  readonly displayName: string;
  readonly capabilities: WebProviderCapabilities;

  prepare(context: ProviderContext): Promise<PrepareResult>;
  validate(context: ProviderContext): Promise<ValidationResult>;
  deploy(request: DeployRequest, context: ProviderContext): Promise<DeployResult>;
  verify(url: string, context: ProviderContext): Promise<VerificationResult>;
  cancel(deploymentId: string, context: ProviderContext): Promise<CancellationResult>;
  rollback(request: RollbackRequest, context: ProviderContext): Promise<RollbackResult>;
  status(deploymentId: string, context: ProviderContext): Promise<StatusResult>;
}

