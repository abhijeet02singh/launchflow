import type { DatabaseConnectivityResult } from "./database.js";

export const LAUNCHFLOW_VERSION = "0.1.0";
export const DEFAULT_CONFIG_FILENAME = "launchflow.yml";
export const ALTERNATE_CONFIG_FILENAMES = ["launchflow.yaml", ".launchflow.yml", ".launchflow.yaml"] as const;

/**
 * Strict permission tiers enforced by LaunchFlow before any operation executes.
 * - `read-only`: Analyze, doctor, status, history, init planning, and diff preview.
 * - `local-write`: Modify approved local configuration and workflow files within the project root.
 * - `external-actions`: Remote/production actions (Git push, deploy, APK release, GitHub Release upload) — blocked in Phase 4.
 */
export type PermissionLevel =
  | "read-only"
  | "local-process"
  | "local-write"
  | "external-actions"
  | "local-modification"
  | "external-sensitive";

/**
 * Supported workflow targets for initialization and execution.
 * Web and Android workflows are strictly separated.
 */
export type WorkflowTarget = "web" | "android" | "both" | "custom";

export const VALID_INIT_TARGETS = ["web", "android", "both"] as const;
export type InitTarget = (typeof VALID_INIT_TARGETS)[number];

export const VALID_RUN_TARGETS = ["web", "android", "both"] as const;
export type RunTarget = (typeof VALID_RUN_TARGETS)[number];

/**
 * Extensible lifecycle stages inspired by release-it.
 */
export const LIFECYCLE_STAGES = [
  "prepare",
  "detect",
  "plan",
  "validate",
  "test",
  "version",
  "build",
  "package",
  "publish",
  "finalize"
] as const;

export type LifecycleStage = (typeof LIFECYCLE_STAGES)[number];

/**
 * Supported web deployment providers.
 */
export const WEB_PROVIDERS = [
  "vercel",
  "netlify",
  "railway",
  "render",
  "custom-github-actions"
] as const;
export type WebProvider = (typeof WEB_PROVIDERS)[number];

/**
 * Supported Android build/release providers.
 * Note: In Phase 3/4, only `eas` is implemented; `gradle` and `custom` are planned/unsupported.
 */
export const ANDROID_PROVIDERS = ["eas", "gradle", "custom"] as const;
export type AndroidProvider = (typeof ANDROID_PROVIDERS)[number];

/**
 * Semantic versioning bump types.
 */
export const RELEASE_BUMP_TYPES = ["patch", "minor", "major"] as const;
export type ReleaseBumpType = (typeof RELEASE_BUMP_TYPES)[number];

/**
 * Package manager types detected by LaunchFlow.
 */
export type PackageManagerName = "pnpm" | "npm" | "yarn" | "bun" | "unknown";

/**
 * Deterministic framework classifications ordered by priority.
 */
export type FrameworkName =
  | "expo"
  | "react-native"
  | "android-gradle"
  | "nextjs"
  | "angular"
  | "astro"
  | "svelte"
  | "vue"
  | "react-vite"
  | "vite"
  | "react"
  | "nestjs"
  | "express"
  | "fastify"
  | "nodejs"
  | "static-web"
  | "unknown";

/**
 * Programming languages detected in the workspace.
 */
export type DetectedLanguage = "typescript" | "javascript" | "kotlin" | "java";

/**
 * High-level project classification.
 */
export type ProjectCategory = "web" | "android" | "fullstack-mobile" | "backend" | "monorepo" | "unknown";

/**
 * Parsed summary of a package.json manifest (without exposing sensitive scripts or tokens).
 */
export interface PackageJsonSummary {
  readonly exists: boolean;
  readonly valid: boolean;
  readonly name?: string;
  readonly version?: string;
  readonly private?: boolean;
  readonly scripts: Readonly<Record<string, string>>;
  readonly dependencies: readonly string[];
  readonly devDependencies: readonly string[];
  readonly parseError?: string;
}

/**
 * Summary of an individual workspace package or application inside a monorepo.
 */
export interface WorkspaceSubprojectInfo {
  readonly name: string;
  readonly relativePath: string;
  readonly category: Exclude<ProjectCategory, "monorepo">;
  readonly primaryFramework: FrameworkName;
  readonly frameworks: readonly FrameworkName[];
  readonly languages: readonly DetectedLanguage[];
  readonly scripts: Readonly<Record<string, string>>;
  readonly buildScript: string | null;
  readonly inferredOutputDir: string | null;
}

/**
 * Sanitized Git repository metadata. Embedded URL credentials are always stripped.
 */
export interface GitRepositoryInfo {
  readonly gitAvailable: boolean;
  readonly isGitRepo: boolean;
  readonly currentBranch: string | null;
  readonly isClean: boolean | null;
  readonly uncommittedChangesCount: number;
  readonly remoteOriginUrl: string | null;
  readonly githubRepo: {
    readonly owner: string;
    readonly repo: string;
  } | null;
}

/**
 * Existing CI/CD and deployment provider configurations discovered in the workspace.
 */
export interface ExistingDeploymentConfigs {
  readonly vercel: { readonly detected: boolean; readonly files: readonly string[] };
  readonly netlify: { readonly detected: boolean; readonly files: readonly string[] };
  readonly render: { readonly detected: boolean; readonly files: readonly string[] };
  readonly railway: { readonly detected: boolean; readonly files: readonly string[] };
  readonly githubActions: { readonly detected: boolean; readonly workflowFiles: readonly string[] };
  readonly expoEas: {
    readonly detected: boolean;
    readonly files: readonly string[];
    readonly hasEasJson: boolean;
    readonly profiles: readonly string[];
  };
  readonly androidGradle: {
    readonly detected: boolean;
    readonly files: readonly string[];
    readonly hasGradleWrapper: boolean;
  };
}

/**
 * Readiness assessment for Pipeline A (Website / Web Application deployment).
 */
export interface WebBuildReadiness {
  readonly applicable: boolean;
  readonly ready: boolean;
  readonly targetPath: string;
  readonly buildScript: string | null;
  readonly buildCommand: string | null;
  readonly lintScript: string | null;
  readonly typecheckScript: string | null;
  readonly testScript: string | null;
  readonly inferredOutputDir: string | null;
  readonly missingPrerequisites: readonly string[];
}

/**
 * Readiness assessment for Pipeline B (Android Production Release).
 */
export interface AndroidReleaseReadiness {
  readonly applicable: boolean;
  readonly ready: boolean;
  readonly targetPath: string;
  readonly providerType: "eas" | "gradle" | "none";
  readonly appName: string | null;
  readonly applicationId: string | null;
  readonly versionName: string | null;
  readonly versionCode: number | null;
  readonly signingConfigured: boolean;
  readonly missingPrerequisites: readonly string[];
}

/**
 * Non-fatal warning or actionable recommendation emitted during read-only project analysis.
 */
export interface ProjectAnalysisWarning {
  readonly code: string;
  readonly message: string;
  readonly suggestion?: string;
}

// ============================================================================
// Phase 1 Intelligence Schema & Types
// ============================================================================

export type ConfidenceLevel = "high" | "medium" | "low";

export interface DetectionEvidence {
  readonly confidence: ConfidenceLevel;
  readonly rationale: string;
  readonly matchedFiles: readonly string[];
  readonly matchedDependencies?: readonly string[];
}

export type StaticConfigurationStatus =
  | "configured"
  | "detected-unconfigured"
  | "missing";

export type ComponentRole =
  | "frontend"
  | "backend"
  | "worker"
  | "mobile"
  | "desktop"
  | "library"
  | "tooling";

export type SupportedComponentFramework =
  // Frontend
  | "nextjs"
  | "react-vite"
  | "vite"
  | "react"
  | "vue"
  | "nuxt"
  | "svelte"
  | "sveltekit"
  | "angular"
  | "astro"
  | "static-web"
  // Backend
  | "express"
  | "nestjs"
  | "fastify"
  | "nodejs"
  | "fastapi"
  | "django"
  | "flask"
  | "spring-boot"
  | "go-service"
  // Mobile & Desktop
  | "expo"
  | "react-native"
  | "android-gradle"
  | "flutter"
  | "electron"
  // Generic
  | "library"
  | "unknown";

export interface DetectedProjectComponent {
  readonly id: string;
  readonly name: string;
  readonly relativePath: string;
  readonly role: ComponentRole;
  readonly framework: SupportedComponentFramework;
  readonly frameworkVersion: string | null;
  readonly runtime: "nodejs" | "python" | "java" | "go" | "dart" | "static" | "unknown";
  readonly runtimeVersion: string | null;
  readonly buildScript: string | null;
  readonly testScript: string | null;
  readonly outputDir: string | null;
  readonly evidence: DetectionEvidence;
}

export type SupportedDatabaseType =
  | "postgresql"
  | "mysql"
  | "sqlite"
  | "mongodb"
  | "redis";

export type SupportedOrmClient =
  | "prisma"
  | "drizzle"
  | "typeorm"
  | "sequelize"
  | "mongoose"
  | "sqlalchemy"
  | "redis-client"
  | "none";

export type SupportedBaaSType =
  | "supabase"
  | "firebase"
  | "none";

export interface DetectedDatabaseComponent {
  readonly id: string;
  readonly databaseType: SupportedDatabaseType;
  readonly ormOrClients: readonly SupportedOrmClient[];
  readonly relativePath: string;
  readonly schemaFiles: readonly string[];
  readonly configFiles: readonly string[];
  readonly envKeyReferences: readonly string[];
  readonly configStatus: StaticConfigurationStatus;
  readonly connectivity: "unverified";
  readonly evidence: DetectionEvidence;
}

export interface DetectedBaaSComponent {
  readonly provider: SupportedBaaSType;
  readonly configFiles: readonly string[];
  readonly status: StaticConfigurationStatus;
  readonly evidence: DetectionEvidence;
}

export interface InfrastructureIntelligence {
  readonly docker: {
    readonly hasDockerfile: boolean;
    readonly dockerfiles: readonly string[];
    readonly hasDockerCompose: boolean;
    readonly composeFiles: readonly string[];
  };
  readonly kubernetes: {
    readonly detected: boolean;
    readonly manifestPaths: readonly string[];
    readonly hasHelmChart: boolean;
  };
  readonly process: {
    readonly hasProcfile: boolean;
    readonly hasNginxConfig: boolean;
  };
  readonly envConfiguration: {
    readonly envFilesPresent: readonly string[];
    readonly templateFilesPresent: readonly string[];
    readonly declaredVariableKeys: readonly string[];
  };
  readonly evidence: DetectionEvidence;
}

export interface MonorepoWorkspaceIntelligence {
  readonly isMonorepo: boolean;
  readonly tool: "turborepo" | "nx" | "pnpm-workspace" | "lerna" | "npm-yarn-workspaces" | "none";
  readonly rootConfigFile: string | null;
  readonly pipelineTasks: readonly string[];
  readonly packageGraph: readonly {
    readonly name: string;
    readonly relativePath: string;
    readonly internalDependencies: readonly string[];
  }[];
}

export interface ProviderCliStatus {
  readonly checked: boolean;
  readonly installed: boolean;
  readonly binaryVersion: string | null;
  readonly authenticated: boolean | "unknown";
  readonly accountIdentity: string | null;
  readonly checkError: string | null;
}

export interface ProviderLinkageStatus {
  readonly linked: boolean | "unknown";
  readonly remoteProjectId: string | null;
  readonly remoteTeamId: string | null;
}

export interface ProviderIntegrationState {
  readonly provider: "vercel" | "netlify" | "railway" | "render" | "github-actions" | "expo-eas";
  readonly configStatus: StaticConfigurationStatus;
  readonly configFiles: readonly string[];
  readonly cli: ProviderCliStatus;
  readonly linkage: ProviderLinkageStatus;
  readonly evidence: DetectionEvidence;
}

export interface ProjectIntelligenceReport {
  readonly schemaVersion: "1.0.0";
  readonly analyzedAt: string;
  readonly summary: {
    readonly primaryFrontend: SupportedComponentFramework | "none";
    readonly primaryBackend: SupportedComponentFramework | "none";
    readonly totalComponents: number;
    readonly detectedDatabases: readonly SupportedDatabaseType[];
  };
  readonly components: readonly DetectedProjectComponent[];
  readonly databases: readonly DetectedDatabaseComponent[];
  readonly baas: readonly DetectedBaaSComponent[];
  readonly infrastructure: InfrastructureIntelligence;
  readonly monorepo: MonorepoWorkspaceIntelligence;
  readonly providers: readonly ProviderIntegrationState[];
  readonly gaps: readonly {
    readonly domain: "frontend" | "backend" | "database" | "cicd" | "infrastructure" | "mobile";
    readonly severity: "info" | "warning" | "blocking";
    readonly description: string;
    readonly suggestion: string;
  }[];
}

/**
 * Complete read-only analysis report produced by `@launchflow/detector`.
 */
export interface ProjectAnalysis {
  readonly rootDir: string;
  readonly projectName: string;
  readonly analyzedAt: string;
  readonly category: ProjectCategory;
  readonly packageManager: {
    readonly name: PackageManagerName;
    readonly lockfile: string | null;
    readonly isMonorepo: boolean;
    readonly workspaceGlobs: readonly string[];
  };
  readonly subprojects: readonly WorkspaceSubprojectInfo[];
  readonly frameworks: readonly FrameworkName[];
  readonly primaryFramework: FrameworkName;
  readonly languages: readonly DetectedLanguage[];
  readonly primaryLanguage: DetectedLanguage | "unknown";
  readonly packageJson: PackageJsonSummary;
  readonly envFilesDetected: readonly string[];
  readonly git: GitRepositoryInfo;
  readonly deployments: ExistingDeploymentConfigs;
  readonly webReadiness: WebBuildReadiness;
  readonly androidReadiness: AndroidReleaseReadiness;
  readonly warnings: readonly ProjectAnalysisWarning[];
  readonly intelligence?: ProjectIntelligenceReport;
  readonly backendIntelligence?: BackendIntelligenceReport;
  readonly orchestration?: OrchestrationReport | undefined;
}

/**
 * Setup target choices for `launchflow init`.
 */
export type SetupTarget = InitTarget;

/**
 * Compatibility evaluation for a Web or Android provider against a specific project.
 */
export interface ProviderCompatibilityInfo<TProvider extends string = string> {
  readonly provider: TProvider;
  readonly displayName: string;
  readonly summary: string;
  readonly compatible: boolean;
  readonly implemented: boolean;
  readonly recommended: boolean;
  readonly existingConfigDetected: boolean;
  readonly reason: string;
}

/**
 * Planned file action within a setup plan.
 */
export interface PlannedFileAction {
  readonly path: string;
  readonly action: "create" | "keep-existing";
  readonly pipeline: "shared" | "web" | "android";
  readonly purpose: string;
}

/**
 * Environment variable or repository secret requirement (NAME & instructions only; never secret values).
 */
export interface SecretChecklistItem {
  readonly name: string;
  readonly pipeline: "web" | "android";
  readonly provider: string;
  readonly description: string;
  readonly whereToConfigure: string;
}

/**
 * Prerequisite item checked during setup planning.
 */
export interface SetupPrerequisiteItem {
  readonly id: string;
  readonly pipeline: "shared" | "web" | "android";
  readonly description: string;
  readonly status: "satisfied" | "action-required";
  readonly remediation?: string;
}

/**
 * Independent Pipeline A (Web) setup configuration and plan details.
 */
export interface WebSetupPipelinePlan {
  readonly pipelineId: "web";
  readonly triggerType: "branch-push-or-manual";
  readonly provider: WebProvider;
  readonly providerDisplayName: string;
  readonly targetDirectory: string;
  readonly deploymentBranch: string;
  readonly buildCommand: string | null;
  readonly outputDirectory: string | null;
  readonly lintScript: string | null;
  readonly typecheckScript: string | null;
  readonly testScript: string | null;
  readonly generateGitHubAction: boolean;
  readonly workflowFile: string;
  readonly plannedFiles: readonly PlannedFileAction[];
  readonly requiredCommands: readonly string[];
  readonly prerequisites: readonly SetupPrerequisiteItem[];
  readonly secretsChecklist: readonly SecretChecklistItem[];
}

/**
 * Independent Pipeline B (Android Production Release) setup configuration and plan details.
 */
export interface AndroidSetupPipelinePlan {
  readonly pipelineId: "android";
  readonly triggerType: "explicit-release-only";
  readonly provider: AndroidProvider;
  readonly providerDisplayName: string;
  readonly targetDirectory: string;
  readonly buildProfile: string;
  readonly artifactType: "apk";
  readonly applicationId: string | null;
  readonly versionName: string | null;
  readonly versionCode: number | null;
  readonly publishToGitHubReleases: boolean;
  readonly syncReleaseMetadata: boolean;
  readonly generateGitHubAction: boolean;
  readonly workflowFile: string;
  readonly plannedFiles: readonly PlannedFileAction[];
  readonly requiredCommands: readonly string[];
  readonly prerequisites: readonly SetupPrerequisiteItem[];
  readonly secretsChecklist: readonly SecretChecklistItem[];
}

/**
 * Validated, read-only Setup Plan produced by `@launchflow/setup-engine`.
 * Web and Android pipelines are strictly separated even when `selectedTarget === "both"`.
 */
export interface SetupPlan {
  readonly schemaVersion: "1.0";
  readonly createdAt: string;
  readonly status: "ready" | "incomplete-prerequisites" | "unsupported" | "cancelled";
  readonly mode: "interactive" | "non-interactive";
  readonly projectSummary: {
    readonly name: string;
    readonly rootDir: string;
    readonly category: ProjectCategory;
    readonly primaryFramework: FrameworkName;
    readonly frameworks: readonly FrameworkName[];
    readonly packageManager: PackageManagerName;
    readonly isMonorepo: boolean;
    readonly isGitRepo: boolean;
    readonly currentBranch: string | null;
    readonly githubRepo: string | null;
  };
  readonly selectedTarget: SetupTarget | null;
  readonly webPipeline?: WebSetupPipelinePlan;
  readonly androidPipeline?: AndroidSetupPipelinePlan;
  readonly requiredWorkflows: readonly string[];
  readonly plannedFiles: readonly PlannedFileAction[];
  readonly requiredCommands: readonly string[];
  readonly prerequisites: readonly SetupPrerequisiteItem[];
  readonly secretsChecklist: readonly SecretChecklistItem[];
  readonly warnings: readonly string[];
  readonly unsupportedCapabilities: readonly string[];
  readonly plannedActions: readonly string[];
}

/**
 * Structured representation of `launchflow.yml` validated by `@launchflow/config`.
 */
export interface LaunchFlowYamlConfig {
  readonly name: string;
  readonly project: {
    readonly type: "auto" | ProjectCategory;
    readonly framework: FrameworkName;
    readonly packageManager: PackageManagerName;
  };
  readonly triggers: {
    readonly ci: readonly ("push" | "pull_request")[];
    readonly web?: {
      readonly branches: readonly string[];
    };
    readonly android?: {
      readonly manual: true;
    };
  };
  readonly web?: {
    readonly enabled: boolean;
    readonly provider: WebProvider;
    readonly targetDirectory: string;
    readonly build: {
      readonly command: string | null;
      readonly output: string | null;
    };
  };
  readonly android?: {
    readonly enabled: boolean;
    readonly provider: "eas";
    readonly platform: "android";
    readonly targetDirectory: string;
    readonly profile: string;
    readonly artifact: "apk";
    readonly applicationId?: string;
  };
  readonly release?: {
    readonly provider: "github";
    readonly versioning: "semantic";
    readonly changelog: boolean;
    readonly publishApk: boolean;
    readonly syncMetadata: boolean;
  };
}

/**
 * Single generated file proposal produced by `@launchflow/config`.
 */
export interface GeneratedFileProposal {
  readonly relativePath: string;
  readonly pipeline: "shared" | "web" | "android";
  readonly purpose: string;
  readonly proposedContent: string;
  readonly proposedSha256: string;
  readonly allowUpdateIfExists: boolean;
}

/**
 * Deterministic bundle of configuration and workflow files generated from a `SetupPlan`.
 */
export interface GeneratedConfigBundle {
  readonly schemaVersion: "1.0";
  readonly projectName: string;
  readonly rootDir: string;
  readonly selectedTarget: SetupTarget;
  readonly launchFlowConfig: LaunchFlowYamlConfig;
  readonly files: readonly GeneratedFileEntry[];
}

export type GeneratedFileEntry = GeneratedFileProposal;

/**
 * Classification of a file operation during preview, apply, or revert.
 */
export type FileChangeClassification =
  | "create"
  | "update"
  | "keep-existing"
  | "unchanged"
  | "conflict"
  | "delete-on-revert"
  | "restore-on-revert";

/**
 * State of a single file before or after a configuration operation.
 */
export interface FileSnapshotState {
  readonly exists: boolean;
  readonly content: string | null;
  readonly sha256: string | null;
  readonly byteLength: number;
}

/**
 * Detailed diff entry for a single file in a workspace preview.
 */
export interface FileDiffEntry {
  readonly relativePath: string;
  readonly pipeline: "shared" | "web" | "android";
  readonly purpose: string;
  readonly classification: FileChangeClassification;
  readonly before: FileSnapshotState;
  readonly after: FileSnapshotState;
  readonly unifiedDiff: string;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly conflictReason?: string;
}

/**
 * Complete workspace diff preview and cryptographic fingerprint (`planHash`) for `apply` or `revert`.
 */
export interface WorkspaceDiffPreview {
  readonly schemaVersion: "1.0";
  readonly operationKind: "apply" | "revert";
  readonly permissionLevel: "local-write";
  readonly canonicalProjectRoot: string;
  readonly projectName: string;
  readonly selectedTarget: SetupTarget | null;
  readonly referencedSnapshotId?: string;
  readonly planHash: string;
  readonly hasConflicts: boolean;
  readonly hasActionableChanges: boolean;
  readonly files: readonly FileDiffEntry[];
  readonly summaryCounts: {
    readonly create: number;
    readonly update: number;
    readonly keepExisting: number;
    readonly unchanged: number;
    readonly conflict: number;
    readonly deleteOnRevert: number;
    readonly restoreOnRevert: number;
  };
}

/**
 * Single-use, cryptographically bound approval token required before any `local-write` apply or revert.
 */
export interface ApprovalToken {
  readonly schemaVersion: "1.0";
  readonly tokenId: string;
  readonly operationKind: "apply" | "revert";
  readonly permissionLevel: "local-write";
  readonly canonicalProjectRoot: string;
  readonly planHash: string;
  readonly approvedFiles: readonly {
    readonly relativePath: string;
    readonly classification: FileChangeClassification;
    readonly beforeHash: string | null;
    readonly afterHash: string | null;
  }[];
  readonly issuedAt: string;
}

/**
 * Immutable snapshot record persisted in the user-level LaunchFlow state directory on `apply`.
 */
export interface SnapshotRecord {
  readonly schemaVersion: "1.0";
  readonly snapshotId: string;
  readonly createdAt: string;
  readonly canonicalProjectRoot: string;
  readonly projectName: string;
  readonly selectedTarget: SetupTarget;
  readonly planHash: string;
  readonly approvalTokenId: string;
  readonly files: readonly {
    readonly relativePath: string;
    readonly pipeline: "shared" | "web" | "android";
    readonly classification: "create" | "update" | "keep-existing" | "unchanged";
    readonly modifiedByApply: boolean;
    readonly before: FileSnapshotState;
    readonly after: FileSnapshotState;
  }[];
  readonly integrityHash: string;
}

/**
 * Append-only audit history event recorded in the user-level LaunchFlow state directory.
 */
export interface HistoryEntry {
  readonly schemaVersion: "1.0";
  readonly eventId: string;
  readonly eventType: "apply" | "revert";
  readonly timestamp: string;
  readonly canonicalProjectRoot: string;
  readonly projectName: string;
  readonly snapshotId: string;
  readonly planHash: string;
  readonly approvalTokenId: string;
  readonly affectedFiles: readonly string[];
  readonly summary: string;
}

/**
 * Result returned by `applyApprovedChanges`.
 */
export interface ApplyExecutionReport {
  readonly applied: boolean;
  readonly idempotentNoOp: boolean;
  readonly snapshotId: string | null;
  readonly planHash: string;
  readonly writtenFiles: readonly string[];
  readonly preservedFiles: readonly string[];
  readonly stateDirectory: string;
}

/**
 * Result returned by `revertSnapshot`.
 */
export interface RevertExecutionReport {
  readonly reverted: boolean;
  readonly referencedSnapshotId: string;
  readonly revertEventId: string;
  readonly restoredFiles: readonly string[];
  readonly deletedFiles: readonly string[];
  readonly stateDirectory: string;
}

/**
 * Standard result structure returned by CLI commands and engine modules.
 */
export interface CommandExecutionResult<TData = unknown> {
  readonly success: boolean;
  readonly command: string;
  readonly summary: string;
  readonly permissionLevel: PermissionLevel;
  readonly implemented: boolean;
  readonly phase: string;
  readonly details?: readonly string[];
  readonly warnings?: readonly string[];
  readonly errors?: readonly string[];
  readonly data?: TData;
}

/**
 * Single environment check item returned by `launchflow doctor`.
 */
export interface DoctorCheckItem {
  readonly id: string;
  readonly name: string;
  readonly status: "pass" | "warn" | "fail";
  readonly message: string;
  readonly remediation?: string;
}

/**
 * Overall diagnostic report produced by `launchflow doctor`.
 */
export interface DoctorReport {
  readonly healthy: boolean;
  readonly workspacePath: string;
  readonly timestamp: string;
  readonly checks: readonly DoctorCheckItem[];
}

/**
 * Execution context passed to CLI command handlers.
 */
export interface CliExecutionContext {
  readonly cwd: string;
  readonly dryRun: boolean;
  readonly verbose: boolean;
  readonly json: boolean;
}

/**
 * Custom structured error class for LaunchFlow errors.
 */
export class LaunchFlowError extends Error {
  public readonly code: string;
  public readonly actionableHint: string | undefined;

  constructor(message: string, code = "LAUNCHFLOW_ERROR", actionableHint?: string) {
    super(message);
    this.name = "LaunchFlowError";
    this.code = code;
    this.actionableHint = actionableHint;
  }
}

export function isInitTarget(value: string): value is InitTarget {
  return (VALID_INIT_TARGETS as readonly string[]).includes(value);
}

export function isRunTarget(value: string): value is RunTarget {
  return (VALID_RUN_TARGETS as readonly string[]).includes(value);
}

/* ============================================================================
 * Phase 5.1 — DAG & Plan Engine domain contracts
 * Pure, declarative planning types. Nothing in this section executes steps.
 * ========================================================================== */

/**
 * Pipeline identifiers. `pipelineId` is the single canonical field name across
 * setup plans, workflow steps, DAGs, and execution plans.
 */
export const PIPELINE_IDS = ["web", "android"] as const;
export type PipelineId = (typeof PIPELINE_IDS)[number];

/**
 * Declarative executor adapter categories. Phase 5.1 only *describes* steps;
 * no adapter executes anything.
 */
export const EXECUTOR_TYPES = [
  "internal-check",
  "package-script",
  "local-file-mutation",
  "provider-cli",
  "git-operation",
  "github-release"
] as const;
export type ExecutorType = (typeof EXECUTOR_TYPES)[number];

/**
 * Idempotency classification used by later phases for retry/recovery decisions.
 * `non-idempotent` steps are always restricted to `maxAttempts = 1`.
 */
export const IDEMPOTENCY_CLASSIFICATIONS = [
  "idempotent",
  "conditionally-idempotent",
  "non-idempotent"
] as const;
export type IdempotencyClassification = (typeof IDEMPOTENCY_CLASSIFICATIONS)[number];

/**
 * Permission tiers a workflow step may declare (legacy aliases are not accepted for steps).
 */
export const STEP_PERMISSION_LEVELS = ["read-only", "local-write", "external-actions"] as const;
export type StepPermissionLevel = (typeof STEP_PERMISSION_LEVELS)[number];

export const RETRY_BACKOFF_STRATEGIES = ["none", "fixed", "exponential"] as const;
export type RetryBackoffStrategy = (typeof RETRY_BACKOFF_STRATEGIES)[number];

/**
 * Declarative retry policy (never executed in Phase 5.1).
 */
export interface StepRetryPolicy {
  readonly maxAttempts: number;
  readonly backoffStrategy: RetryBackoffStrategy;
  readonly initialDelayMs: number;
  readonly maxDelayMs: number;
}

export const STEP_IO_KINDS = [
  "file",
  "directory",
  "env-var-name",
  "metadata-key",
  "artifact-checksum"
] as const;
export type StepIoKind = (typeof STEP_IO_KINDS)[number];

/**
 * Declared step input/output. `env-var-name` entries carry the variable NAME only, never a value.
 */
export interface StepIoDeclaration {
  readonly name: string;
  readonly kind: StepIoKind;
  readonly valueOrPath: string;
  readonly required: boolean;
}

/**
 * Declarative command specification (argument array, never a raw shell string).
 */
export interface StepCommandSpec {
  readonly executable: string;
  readonly args: readonly string[];
}

/**
 * Input accepted by the planning engine.
 * Required fields must always be present; optional fields receive canonical defaults.
 */
export interface WorkflowStepDefinitionInput {
  // Required
  readonly stepId: string;
  readonly name: string;
  readonly description: string;
  readonly pipelineId: PipelineId;
  readonly stage: LifecycleStage;
  readonly executorType: ExecutorType;
  readonly dependencies: readonly string[];
  readonly permissionLevel: StepPermissionLevel;
  readonly idempotency: IdempotencyClassification;
  // Optional (normalized to canonical defaults)
  readonly timeoutMs?: number;
  readonly retryPolicy?: Partial<StepRetryPolicy>;
  readonly workingDirectory?: string;
  readonly commandSpec?: StepCommandSpec | null;
  readonly requiredEnvVarNames?: readonly string[];
  readonly inputs?: readonly StepIoDeclaration[];
  readonly outputs?: readonly StepIoDeclaration[];
}

/**
 * Fully normalized immutable step. Every optional input field is resolved to an explicit value,
 * and set-like arrays are deduplicated and sorted by code point.
 */
export interface WorkflowStepDefinition {
  readonly stepId: string;
  readonly name: string;
  readonly description: string;
  readonly pipelineId: PipelineId;
  readonly stage: LifecycleStage;
  readonly stageOrderIndex: number;
  readonly executorType: ExecutorType;
  readonly dependencies: readonly string[];
  readonly timeoutMs: number;
  readonly retryPolicy: StepRetryPolicy;
  readonly permissionLevel: StepPermissionLevel;
  readonly idempotency: IdempotencyClassification;
  readonly workingDirectory: string;
  readonly commandSpec: StepCommandSpec | null;
  readonly requiredEnvVarNames: readonly string[];
  readonly inputs: readonly StepIoDeclaration[];
  readonly outputs: readonly StepIoDeclaration[];
}

export interface DagEdge {
  readonly fromStepId: string;
  readonly toStepId: string;
}

export interface DagNode {
  readonly stepId: string;
  readonly step: WorkflowStepDefinition;
  readonly dependencies: readonly string[];
  readonly dependents: readonly string[];
  readonly inDegree: number;
  readonly outDegree: number;
  readonly depth: number;
}

/**
 * Validated, acyclic, single-pipeline workflow graph.
 */
export interface ValidatedWorkflowDag {
  readonly pipelineId: PipelineId;
  readonly nodeCount: number;
  readonly edgeCount: number;
  readonly rootStepIds: readonly string[];
  readonly terminalStepIds: readonly string[];
  readonly nodesById: Readonly<Record<string, DagNode>>;
  readonly edges: readonly DagEdge[];
  readonly topologicalOrder: readonly string[];
  readonly executionLayers: readonly (readonly string[])[];
}

export type PipelineTriggerSpec =
  | {
      readonly pipelineId: "web";
      readonly triggerType: "branch-push-or-manual";
      readonly branches: readonly string[];
    }
  | {
      readonly pipelineId: "android";
      readonly triggerType: "explicit-release-only";
      readonly manualOnly: true;
    };

/**
 * Validated execution plan for exactly ONE pipeline.
 * `planHash` is a SHA-256 over the canonical plan payload, excluding `planHash` itself.
 */
export interface WorkflowExecutionPlan {
  readonly schemaVersion: "1.0";
  readonly planHash: string;
  readonly pipelineId: PipelineId;
  readonly projectName: string;
  readonly canonicalProjectRoot: string;
  readonly provider: string;
  readonly targetDirectory: string;
  readonly trigger: PipelineTriggerSpec;
  readonly highestPermissionRequired: StepPermissionLevel;
  readonly requiredEnvVarNames: readonly string[];
  readonly dag: ValidatedWorkflowDag;
  readonly orderedSteps: readonly WorkflowStepDefinition[];
}

/**
 * Container for one or two strictly independent pipeline plans.
 */
export interface WorkspaceExecutionPlanBundle {
  readonly schemaVersion: "1.0";
  readonly selectedTarget: RunTarget;
  readonly canonicalProjectRoot: string;
  readonly projectName: string;
  readonly bundleHash: string;
  readonly webPlan: WorkflowExecutionPlan | null;
  readonly androidPlan: WorkflowExecutionPlan | null;
}

export const WORKFLOW_PLAN_ERROR_CODES = [
  "EMPTY_WORKFLOW_STEPS",
  "DUPLICATE_STEP_ID",
  "MISSING_STEP_DEPENDENCY",
  "SELF_DEPENDENCY_DETECTED",
  "CIRCULAR_DEPENDENCY_DETECTED",
  "INVALID_STEP_CONFIGURATION",
  "PIPELINE_BOUNDARY_VIOLATION",
  "INVALID_PIPELINE_TARGET",
  "INVALID_EXECUTION_PLAN",
  "SECRET_VALUE_IN_PLAN_FORBIDDEN"
] as const;
export type WorkflowPlanErrorCode = (typeof WORKFLOW_PLAN_ERROR_CODES)[number];

/**
 * Structured diagnostic context attached to planning errors.
 * Never contains secret values.
 */
export interface WorkflowPlanErrorDetails {
  readonly pipelineId?: string;
  readonly stepId?: string;
  readonly dependencyId?: string;
  readonly field?: string;
  readonly cyclePath?: readonly string[];
  readonly target?: string;
}

/**
 * Typed error for DAG construction, step validation, and execution plan validation failures.
 */
export class WorkflowPlanError extends LaunchFlowError {
  public readonly planErrorCode: WorkflowPlanErrorCode;
  public readonly details: WorkflowPlanErrorDetails;

  constructor(
    code: WorkflowPlanErrorCode,
    message: string,
    details: WorkflowPlanErrorDetails = {},
    actionableHint?: string
  ) {
    super(message, code, actionableHint);
    this.name = "WorkflowPlanError";
    this.planErrorCode = code;
    this.details = details;
  }
}

/* ============================================================================
 * Phase 5.2 — Execution Runtime Domain Contracts
 * ========================================================================== */

/**
 * Fingerprint representing exact command specification, directory, and env names
 * required for dedicated local-process approval.
 */
export interface ProcessCommandFingerprint {
  readonly stepId: string;
  readonly pipelineId: PipelineId;
  readonly resolvedExecutable: string;
  readonly args: readonly string[];
  readonly canonicalWorkingDirectory: string;
  readonly requiredEnvVarNames: readonly string[];
  readonly inspectedScriptDefinition?: string | null;
}

/**
 * Dedicated approval token authorizing child-process execution.
 * Completely separate from `local-write` approval.
 */
export interface ProcessApprovalToken {
  readonly schemaVersion: "1.0";
  readonly tokenId: string;
  readonly permissionLevel: "local-process";
  readonly canonicalProjectRoot: string;
  readonly processFingerprintHash: string;
  readonly issuedAt: string;
}

export const STEP_EXECUTION_STATUSES = [
  "success",
  "failure",
  "timeout",
  "cancelled",
  "skipped",
  "dry-run"
] as const;
export type StepExecutionStatus = (typeof STEP_EXECUTION_STATUSES)[number];

/**
 * Execution result for an individual step returned by a StepExecutor.
 */
export interface StepExecutionResult {
  readonly stepId: string;
  readonly status: StepExecutionStatus;
  readonly durationMs: number;
  readonly attempts: number;
  readonly exitCode?: number | null;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly error?: string;
  readonly outputs?: Readonly<Record<string, unknown>>;
}

/**
 * Recorded step execution metadata in workflow reports.
 */
export interface StepExecutionRecord {
  readonly stepId: string;
  readonly name: string;
  readonly stage: LifecycleStage;
  readonly status: StepExecutionStatus;
  readonly permissionLevel: StepPermissionLevel;
  readonly idempotency: IdempotencyClassification;
  readonly attempts: number;
  readonly durationMs: number;
  readonly exitCode: number | null;
  readonly stdoutSummary?: string;
  readonly stderrSummary?: string;
  readonly error?: string;
}

export const WORKFLOW_EXECUTION_STATUSES = [
  "success",
  "failure",
  "cancelled",
  "dry-run"
] as const;
export type WorkflowExecutionStatus = (typeof WORKFLOW_EXECUTION_STATUSES)[number];

/**
 * Structured report for a single pipeline execution.
 */
export interface WorkflowExecutionReport {
  readonly schemaVersion: "1.0";
  readonly pipelineId: PipelineId;
  readonly planHash: string;
  readonly status: WorkflowExecutionStatus;
  readonly dryRun: boolean;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly durationMs: number;
  readonly stepRecords: readonly StepExecutionRecord[];
  readonly summaryCounts: {
    readonly total: number;
    readonly succeeded: number;
    readonly failed: number;
    readonly skipped: number;
    readonly timedOut: number;
    readonly cancelled: number;
    readonly dryRun: number;
  };
}

/**
 * Combined execution report for a workspace run (Web and/or Android).
 */
export interface WorkspaceExecutionReport {
  readonly schemaVersion: "1.0";
  readonly selectedTarget: RunTarget;
  readonly bundleHash: string;
  readonly status: WorkflowExecutionStatus;
  readonly dryRun: boolean;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly durationMs: number;
  readonly webReport: WorkflowExecutionReport | null;
  readonly androidReport: WorkflowExecutionReport | null;
}

/* ============================================================================
 * Phase 5.3 — Pipeline Locks, Execution Journal & Crash Recovery Domain Contracts
 * ========================================================================== */

/**
 * Metadata recorded inside a pipeline's atomic lock directory (`pipeline-<name>.lock/lease.json`).
 */
export interface LockLeaseMetadata {
  readonly schemaVersion: "1.0";
  readonly pipelineId: PipelineId;
  readonly leaseId: string;
  readonly runId: string;
  readonly pid: number;
  readonly processCreationTime?: string | undefined;
  readonly hostname: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly heartbeatAt: string;
  readonly ttlMs: number;
}

export type ProcessLivenessStatus = "alive" | "dead" | "unknown";

export type LockConflictReason =
  | "HELD_BY_ACTIVE_PROCESS"
  | "CROSS_HOST_LOCKED"
  | "INCOMPLETE_LOCK_METADATA"
  | "HELD_BY_UNKNOWN_PROCESS";

export interface LockAcquisitionResult {
  readonly acquired: boolean;
  readonly lease?: LockLeaseMetadata | undefined;
  readonly conflict?:
    | {
        readonly reason: LockConflictReason;
        readonly existingLease?: LockLeaseMetadata | undefined;
        readonly message: string;
      }
    | undefined;
}

export type PipelineLockErrorCode =
  | "PIPELINE_LOCKED"
  | "INCOMPLETE_LOCK_METADATA"
  | "LEASE_LOST"
  | "STALE_LOCK_TAKEOVER_FAILED"
  | "UNLOCK_CONFIRMATION_REQUIRED"
  | "INVALID_UNLOCK_TARGET"
  | "ATOMIC_REPLACE_UNAVAILABLE";

export class PipelineLockError extends LaunchFlowError {
  public readonly lockErrorCode: PipelineLockErrorCode;
  public readonly pipelineId?: PipelineId | undefined;
  public readonly lockPath?: string | undefined;

  constructor(
    code: PipelineLockErrorCode,
    message: string,
    options: { pipelineId?: PipelineId; lockPath?: string; actionableHint?: string } = {}
  ) {
    super(message, code, options.actionableHint);
    this.name = "PipelineLockError";
    this.lockErrorCode = code;
    this.pipelineId = options.pipelineId;
    this.lockPath = options.lockPath;
  }
}

/**
 * Journal event types recorded sequentially in append-only JSONL files.
 */
export type JournalEventType =
  | "run_started"
  | "step_started"
  | "step_completed"
  | "run_completed"
  | "checkpoint_saved";

export interface JournalEventBase {
  readonly seq: number;
  readonly type: JournalEventType;
  readonly timestamp: string;
}

export interface RunStartedJournalEvent extends JournalEventBase {
  readonly type: "run_started";
  readonly runId: string;
  readonly pipelineId: PipelineId;
  readonly planHash: string;
  readonly startedAt: string;
  readonly dryRun: boolean;
}

export interface StepStartedJournalEvent extends JournalEventBase {
  readonly type: "step_started";
  readonly stepId: string;
  readonly stage: LifecycleStage;
  readonly permissionLevel: StepPermissionLevel;
  readonly idempotency: IdempotencyClassification;
}

export interface StepCompletedJournalEvent extends JournalEventBase {
  readonly type: "step_completed";
  readonly stepId: string;
  readonly status: StepExecutionStatus;
  readonly durationMs: number;
  readonly attempts: number;
  readonly exitCode: number | null;
  readonly stdoutSummary?: string | undefined;
  readonly stderrSummary?: string | undefined;
  readonly error?: string | undefined;
}

export interface RunCompletedJournalEvent extends JournalEventBase {
  readonly type: "run_completed";
  readonly status: WorkflowExecutionStatus;
  readonly durationMs: number;
  readonly summaryCounts: {
    readonly total: number;
    readonly succeeded: number;
    readonly failed: number;
    readonly skipped: number;
    readonly timedOut: number;
    readonly cancelled: number;
    readonly dryRun: number;
  };
}

export interface CheckpointSavedJournalEvent extends JournalEventBase {
  readonly type: "checkpoint_saved";
  readonly generation: number;
  readonly checkpointHash: string;
}

export type JournalEvent =
  | RunStartedJournalEvent
  | StepStartedJournalEvent
  | StepCompletedJournalEvent
  | RunCompletedJournalEvent
  | CheckpointSavedJournalEvent;

export interface JournalRecoveryReport {
  readonly totalRecords: number;
  readonly validEvents: readonly JournalEvent[];
  readonly highestSequence: number;
  readonly truncatedLineDiscarded: boolean;
  readonly isClean: boolean;
}

/**
 * Immutable checkpoint generation file data contract (`gen-<seq>-<hash>.json`).
 */
export interface CheckpointGeneration {
  readonly schemaVersion: "1.0";
  readonly pipelineId: PipelineId;
  readonly runId: string;
  readonly generation: number;
  readonly lastAppliedJournalSequence: number;
  readonly timestamp: string;
  readonly status: WorkflowExecutionStatus | "in-progress";
  readonly planHash: string;
  readonly stepRecords: readonly StepExecutionRecord[];
  readonly stepResults: Readonly<Record<string, StepExecutionResult>>;
  readonly integrityHash: string;
}

/**
 * Append-only run index entry for durable run discovery (`run-index.jsonl`).
 */
export interface RunIndexEntry {
  readonly schemaVersion: "1.0";
  readonly runId: string;
  readonly pipelineId: PipelineId;
  readonly startedAt: string;
  readonly completedAt?: string | undefined;
  readonly status: WorkflowExecutionStatus | "in-progress";
  readonly planHash: string;
  readonly totalSteps: number;
  readonly succeededSteps: number;
  readonly failedSteps: number;
}

/**
 * Classification of recovery action for an individual step during resume.
 */
export type RecoveryStepDecisionKind =
  | "reuse_verified_success"
  | "rerun_idempotent"
  | "require_approval_conditional"
  | "abort_non_idempotent"
  | "execute_unattempted";

export interface RecoveryStepDecision {
  readonly stepId: string;
  readonly decision: RecoveryStepDecisionKind;
  readonly reason: string;
  readonly cachedResult?: StepExecutionResult | undefined;
}

export interface RecoveryAnalysisReport {
  readonly pipelineId: PipelineId;
  readonly runId: string;
  readonly canResume: boolean;
  readonly reason: string;
  readonly lastAppliedJournalSequence: number;
  readonly highestJournalSequence: number;
  readonly reconciledStepRecords: readonly StepExecutionRecord[];
  readonly decisions: readonly RecoveryStepDecision[];
  readonly blockingStepId?: string | undefined;
}

export type CrashRecoveryErrorCode =
  | "CANNOT_AUTO_RECOVER_NON_IDEMPOTENT_STEP"
  | "CONDITIONAL_STEP_APPROVAL_REQUIRED"
  | "RUN_ALREADY_COMPLETED"
  | "RUN_NOT_FOUND"
  | "PLAN_HASH_MISMATCH"
  | "JOURNAL_CORRUPTED";

export class CrashRecoveryError extends LaunchFlowError {
  public readonly recoveryErrorCode: CrashRecoveryErrorCode;
  public readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: CrashRecoveryErrorCode,
    message: string,
    details: Readonly<Record<string, unknown>> = {},
    actionableHint?: string
  ) {
    super(message, code, actionableHint);
    this.name = "CrashRecoveryError";
    this.recoveryErrorCode = code;
    this.details = details;
  }
}

/**
 * --------------------------------------------------------------------------
 * Web Deployment Provider Contracts (Phase 6)
 * --------------------------------------------------------------------------
 */

export const DEPLOYMENT_STATUSES = [
  "QUEUED",
  "BUILDING",
  "READY",
  "FAILED",
  "CANCELLED",
  "UNKNOWN"
] as const;
export type DeploymentStatus = (typeof DEPLOYMENT_STATUSES)[number];

export const DEPLOYMENT_TARGETS = ["preview", "production"] as const;
export type DeploymentTarget = (typeof DEPLOYMENT_TARGETS)[number];

export interface WebProviderCapabilities {
  readonly supportsPreview: boolean;
  readonly supportsRollback: boolean;
  readonly supportsHealthCheck: boolean;
  readonly supportsCancellation: boolean;
}

export interface DeployRequest {
  readonly intentId: string;
  readonly requestFingerprint: string;
  readonly canonicalProjectRoot: string;
  readonly targetDirectory: string;
  readonly targetBranch: string;
  readonly commitSha: string;
  readonly artifactHash: string;
  readonly target: DeploymentTarget;
  readonly environmentVariables?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface VerifiedRemoteIdentity {
  readonly intentId: string;
  readonly requestFingerprint: string;
  readonly projectId: string;
  readonly commitSha: string;
  readonly target: DeploymentTarget;
  readonly repoId?: number | string | undefined;
}

export interface DeployResult {
  readonly remoteDeploymentId: string;
  readonly deploymentUrl: string;
  readonly target: DeploymentTarget;
  readonly status: DeploymentStatus;
  readonly durationMs: number;
  readonly buildOutputs?: Readonly<Record<string, unknown>> | undefined;
  readonly verifiedIdentity?: VerifiedRemoteIdentity | undefined;
}

export interface RollbackRequest {
  readonly targetDeploymentId: string;
  readonly targetDomain?: string | undefined;
  readonly currentDeploymentId?: string | undefined;
}

export interface RollbackResult {
  readonly targetDeploymentId: string;
  readonly restoredDomain: string;
  readonly aliasUid: string;
  readonly status: DeploymentStatus;
  readonly durationMs: number;
}

export interface PreTriggerIntent {
  readonly intentId: string;
  readonly requestFingerprint: string;
  readonly projectId: string;
  readonly targetBranch: string;
  readonly commitSha: string;
  readonly targetEnvironment: DeploymentTarget;
  readonly timestamp: string;
  readonly status: "PRE_TRIGGER_INTENT";
  readonly repoId?: number | string | undefined;
}

export interface BaseDeploymentApprovalToken {
  readonly schemaVersion: "1.0";
  readonly tokenId: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly workspaceId: string;
  readonly canonicalProjectRoot: string;
  readonly canonicalWorkingDir: string;
  readonly provider: WebProvider;
  readonly environment: "preview" | "staging" | "production";
  readonly configHash: string;
  readonly planHash: string;
  readonly signature: string;
}

export interface DeployApprovalToken extends BaseDeploymentApprovalToken {
  readonly exactOperation: "deploy";
  readonly targetBranch: string;
  readonly commitSha: string;
  readonly artifactHash: string;
  readonly requiredEnvVarNames: readonly string[];
}

export interface RollbackApprovalToken extends BaseDeploymentApprovalToken {
  readonly exactOperation: "rollback";
  readonly targetDeploymentId: string;
  readonly currentDeploymentId?: string | undefined;
}

export type DeploymentApprovalToken = DeployApprovalToken | RollbackApprovalToken;

export type ProviderErrorCode =
  | "PROVIDER_NOT_REGISTERED"
  | "PROVIDER_CAPABILITY_UNSUPPORTED"
  | "PROVIDER_CONFIG_INVALID"
  | "PROVIDER_CREDENTIALS_MISSING"
  | "PROVIDER_AUTHENTICATION_FAILED"
  | "PROVIDER_TRANSIENT_ERROR"
  | "PROVIDER_TERMINAL_ERROR"
  | "REMOTE_DEPLOYMENT_RECONCILIATION_REQUIRED"
  | "REMOTE_DEPLOYMENT_IDENTITY_MISMATCH"
  | "UNRESOLVED_DEPLOYMENT_INTENT"
  | "SSRF_BLOCKED"
  | "HEALTH_CHECK_FAILED"
  | "DEPLOYMENT_APPROVAL_REQUIRED"
  | "DEPLOYMENT_APPROVAL_INVALIDATED"
  | "DEPLOYMENT_APPROVAL_EXPIRED"
  | "SECURITY_DESCRIPTOR_VERIFICATION_FAILED"
  | "DEPLOYMENT_APPROVAL_ALREADY_CONSUMED";

export class ProviderError extends LaunchFlowError {
  public readonly providerErrorCode: ProviderErrorCode;
  public readonly provider?: WebProvider | undefined;
  public readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: ProviderErrorCode,
    message: string,
    details: Readonly<Record<string, unknown>> = {},
    actionableHint?: string,
    provider?: WebProvider
  ) {
    super(message, code, actionableHint);
    this.name = "ProviderError";
    this.providerErrorCode = code;
    this.provider = provider;
    this.details = details;
  }
}

// ============================================================================
// Phase 2 Interactive Setup & Configuration Engine Schema & Types
// ============================================================================

export type SetupState =
  | "DETECTED"
  | "RECOMMENDED"
  | "CONNECTED_READONLY"
  | "PLANNED"
  | "PREVIEWED"
  | "AWAITING_APPROVAL"
  | "APPROVED"
  | "APPLYING_LOCAL"
  | "APPLYING_REMOTE"
  | "APPLIED"
  | "VERIFYING"
  | "VERIFIED"
  | "FAILED_PRE_MUTATION"
  | "ROLLBACK_PENDING"
  | "ROLLED_BACK"
  | "PARTIALLY_APPLIED"
  | "UNCERTAIN_REMOTE_STATE"
  | "VERIFICATION_FAILED"
  | "NEEDS_MANUAL_INTERVENTION";

export type SetupProviderCategory =
  | "git-scm"
  | "frontend-hosting"
  | "backend-hosting"
  | "fullstack-hosting"
  | "database"
  | "mobile"
  | "ci-cd";

export interface SetupProviderCapabilities {
  readonly supportsReadOnlyDiscovery: boolean;
  readonly supportsLocalConfigGen: boolean;
  readonly supportsLocalLinkageFile: boolean;
  readonly supportsRemoteResourceCreation: boolean;
  readonly supportsRemoteSecretProvisioning: boolean;
  readonly supportsRemoteUnlink: boolean;
}

export interface SetupContext {
  readonly canonicalProjectRoot: string;
  readonly dryRun: boolean;
  readonly timeoutMs: number;
  readonly logger?: unknown;
  readonly signal?: AbortSignal | undefined;
}

export interface PrerequisiteStatus {
  readonly ready: boolean;
  readonly cliInstalled: boolean;
  readonly authenticated: boolean | "unknown";
  readonly accountIdentity: string | null;
  readonly missingPrerequisites: readonly string[];
}

export interface DiscoveredRemoteResource {
  readonly id: string;
  readonly name: string;
  readonly url?: string | undefined;
}

export type PlannedFileClassification =
  | "standard-config"
  | "env-template"
  | "local-linkage"
  | "destructive-override";

export interface PlannedFileMutation {
  readonly relativePath: string;
  readonly operation: "create" | "modify" | "delete";
  readonly content: string;
  readonly description: string;
  readonly classification: PlannedFileClassification;
}

export type RemoteMutationOperationKind =
  // GitHub Adapter (Milestone 2.2)
  | "create-repository"
  | "provision-secret"
  | "replace-secret"
  // Frontend Hosting Integration (Milestone 2.3)
  | "connect-hosting-project"
  | "create-hosting-project"
  | "link-git-repository"
  | "replace-git-repository"
  | "update-build-config"
  | "add-env-var"
  | "update-env-var"
  | "delete-env-var"
  // Backend Hosting Integration (Milestone 2.4)
  | "connect-backend-service"
  | "create-backend-service"
  | "update-backend-config"
  // Database Integration (Milestone 2.5)
  | "create-database-project"
  | "create-database-branch"
  | "create-logical-database"
  | "create-database-role"
  | "reset-database-password"
  | "resolve-database-connection-uri";

export interface PlannedRemoteMutation {
  readonly id: string;
  readonly providerId: string;
  readonly operationKind: RemoteMutationOperationKind;
  readonly targetResourceId: string;
  readonly description: string;
  readonly isDestructive: boolean;
}

export interface SecretRequirement {
  readonly key: string;
  readonly providerId: string;
  readonly description: string;
  readonly requiredFor: "local-env" | "github-actions-secret" | "hosting-env-var";
  readonly whereToAcquire: string;
}

export interface AuthorizedMutationCapability {
  readonly mutationId: string;
  readonly operationKind: RemoteMutationOperationKind;
  readonly providerId: string;
  readonly targetResourceId: string;
  readonly canonicalProjectRoot: string;
  readonly targetEnvironment: "preview" | "development" | "production";
  readonly sessionNonce: string;
  readonly capabilitySignature?: string;
}

export interface AuthorizedUnlinkCapability {
  readonly providerId: string;
  readonly canonicalProjectRoot: string;
  readonly targetLocalFiles: readonly string[];
  readonly sessionNonce: string;
  readonly capabilitySignature?: string;
}

export interface MutationExecutionResult {
  readonly success: boolean;
  readonly resourceId?: string | undefined;
  readonly error?: string | undefined;
  readonly reconciliationNeeded: boolean;
}

export interface SetupPlanInput {
  readonly canonicalProjectRoot: string;
  readonly target: string;
  readonly selectedProviders: Readonly<Record<string, string>>;
  readonly intelligence?: ProjectIntelligenceReport | undefined;
}

export interface SetupProviderAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly category: SetupProviderCategory;
  readonly capabilities: SetupProviderCapabilities;

  checkPrerequisites(context: SetupContext): Promise<PrerequisiteStatus>;
  listExistingProjects(context: SetupContext): Promise<readonly DiscoveredRemoteResource[]>;

  planLocalFiles(input: SetupPlanInput, context: SetupContext): Promise<readonly PlannedFileMutation[]>;
  planRemoteMutations(input: SetupPlanInput, context: SetupContext): Promise<readonly PlannedRemoteMutation[]>;
  getSecretRequirements(input: SetupPlanInput): readonly SecretRequirement[];

  executeApprovedMutation(
    mutation: PlannedRemoteMutation,
    capability: AuthorizedMutationCapability,
    ephemeralSecret: string | null,
    context: SetupContext
  ): Promise<MutationExecutionResult>;

  verifyLinkage(context: SetupContext): Promise<{ readonly verified: boolean; readonly diagnostics: readonly string[] }>;
  reconcileUncertainState(mutation: PlannedRemoteMutation, context: SetupContext): Promise<MutationExecutionResult>;
  unlinkRemote(
    capability: AuthorizedUnlinkCapability,
    context: SetupContext
  ): Promise<{ readonly unlinked: boolean; readonly compensationGuide?: string | undefined }>;
}

export interface PlanApprovalToken {
  readonly tokenId: string;
  readonly schemaVersion: "2.0";
  readonly planHash: string;
  readonly canonicalProjectRoot: string;
  readonly targetEnvironment: "preview" | "development" | "production";
  readonly affectedPaths: readonly string[];
  readonly plannedRemoteMutations: readonly Pick<
    PlannedRemoteMutation,
    "id" | "providerId" | "operationKind" | "targetResourceId"
  >[];
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly signature: string;
}

export interface SetupRecommendation {
  readonly targetComponentId?: string | undefined;
  readonly targetRole: ComponentRole | "ci-cd" | "database" | "global";
  readonly providerId: string;
  readonly displayName: string;
  readonly confidence: ConfidenceLevel;
  readonly rationale: string;
  readonly matchedCapabilities: readonly string[];
  readonly warnings: readonly string[];
}

// ============================================================================
// Phase 2 Milestone 2.3 — Frontend Hosting Integration Shared Contracts
// ============================================================================

export type HostingEnvironmentTarget = "development" | "preview" | "production";

export type HostingEnvVarType = "plain" | "secret" | "encrypted" | "sensitive";

export interface HostingBuildSettings {
  readonly framework: SupportedComponentFramework | null;
  readonly buildCommand: string | null;
  readonly devCommand: string | null;
  readonly outputDirectory: string | null;
  readonly rootDirectory: string | null;
  readonly nodeVersion?: string | undefined;
}

export interface SanitizedHostingEnvVarMetadata {
  readonly id: string;
  readonly key: string;
  readonly targets: readonly HostingEnvironmentTarget[];
  readonly type: HostingEnvVarType;
  readonly configurationId?: string | null | undefined;
  readonly createdAt?: number | string | undefined;
  readonly updatedAt?: number | string | undefined;
  readonly scopes?: readonly string[] | undefined;
}

export interface PublicSecretWarning {
  readonly variableName: string;
  readonly matchedPrefix: string;
  readonly targetEnvironment: HostingEnvironmentTarget;
  readonly reason: string;
  readonly requiresExplicitConfirmation: boolean;
}

// ============================================================================
// Phase 2 Milestone 2.4 — Backend Hosting Integration Shared Contracts
// ============================================================================

export type BackendRuntimeType =
  | "nodejs"
  | "python"
  | "java"
  | "go"
  | "docker"
  | "unknown";

export interface BackendPortBindingEvidence {
  readonly configuredPort: number | null;
  readonly isDynamic: boolean;
  readonly isLocalhostOnly: boolean;
  readonly isWildcardBinding: boolean;
  readonly evidence: readonly string[];
  readonly warnings: readonly string[];
}

export interface BackendHealthCheckEvidence {
  readonly path: string | null;
  readonly confidence: "exact" | "inferred" | "none";
  readonly evidence: readonly string[];
}

export interface BackendHostingBuildSettings {
  readonly runtime: BackendRuntimeType;
  readonly framework: SupportedComponentFramework | null;
  readonly runtimeVersion: string | null;
  readonly packageManager: string | null;
  readonly installCommand: string | null;
  readonly buildCommand: string | null;
  readonly startCommand: string | null;
  readonly rootDirectory: string | null;
  readonly outputDirectory: string | null;
  readonly dockerfilePath: string | null;
  readonly portConfig: BackendPortBindingEvidence;
  readonly healthCheck: BackendHealthCheckEvidence;
  readonly environmentRequirements: readonly string[];
  readonly isUncertain: boolean;
  readonly warnings: readonly string[];
}

export interface BackendBuildInferenceResult {
  readonly settings: BackendHostingBuildSettings;
  readonly isUncertain: boolean;
  readonly warnings: readonly string[];
  readonly validationError?: string | undefined;
}

// ============================================================================
// Phase 2 Milestone 2.4D — Backend Hosting Intelligence & Setup Integration
// ============================================================================

export type BackendServiceKind = "web-service" | "worker" | "unknown";

export interface DiscoveredBackendService {
  readonly id: string;
  readonly name: string;
  readonly serviceKind: BackendServiceKind;
  readonly rootDirectory: string;
  readonly runtime: BackendRuntimeType;
  readonly framework: SupportedComponentFramework | null;
  readonly runtimeVersion: string | null;
  readonly packageManager: string | null;
  readonly installCommand: string | null;
  readonly buildCommand: string | null;
  readonly startCommand: string | null;
  readonly portConfig: BackendPortBindingEvidence;
  readonly healthCheck: BackendHealthCheckEvidence;
  readonly environmentRequirements: readonly string[];
  readonly dockerfilePath: string | null;
  readonly confidence: ConfidenceLevel;
  readonly warnings: readonly string[];
  readonly unresolvedQuestions: readonly string[];
  readonly isAmbiguous: boolean;
  readonly ambiguityReason?: string | undefined;
}

export type BackendRequirementState =
  | "ready"
  | "missing"
  | "unknown"
  | "warning"
  | "unsupported"
  | "requires-user-input";

export interface BackendRequirementCheck {
  readonly requirement:
    | "runtime"
    | "runtime-version"
    | "root-directory"
    | "install-command"
    | "build-command"
    | "start-command"
    | "port-binding"
    | "public-network-binding"
    | "health-check-route"
    | "required-env-vars"
    | "docker-config"
    | "git-repo"
    | "git-branch"
    | "existing-provider-linkage"
    | "provider-auth-prerequisites"
    | "existing-hosting-config"
    | string;
  readonly state: BackendRequirementState;
  readonly message: string;
  readonly evidence?: readonly string[] | undefined;
  readonly remediation?: string | undefined;
}

export interface BackendServiceReadiness {
  readonly serviceId: string;
  readonly status: "ready" | "action-required" | "blocked" | "unknown";
  readonly summary: string;
  readonly checks: readonly BackendRequirementCheck[];
  readonly missingPrerequisites: readonly string[];
  readonly warnings: readonly string[];
  readonly unresolvedQuestions: readonly string[];
}

export type BackendProviderCompatibilityStatus =
  | "compatible"
  | "incompatible"
  | "conditional"
  | "unsupported";

export interface BackendProviderRecommendation {
  readonly serviceId: string;
  readonly providerId: "railway" | "render" | "vercel" | "netlify" | string;
  readonly displayName: string;
  readonly compatibilityStatus: BackendProviderCompatibilityStatus;
  readonly confidence: ConfidenceLevel;
  readonly recommended: boolean;
  readonly isExistingLinkage: boolean;
  readonly reasons: readonly string[];
  readonly supportingEvidence: readonly string[];
  readonly missingPrerequisites: readonly string[];
  readonly warnings: readonly string[];
  readonly unsupportedRequirements: readonly string[];
}

export type CapabilitySupportStatus =
  | "supported"
  | "unsupported"
  | "unknown"
  | "requires-auth"
  | "requires-manual-action";

export interface ProviderCapabilityDetail {
  readonly capability: string;
  readonly status: CapabilitySupportStatus;
  readonly description: string;
  readonly notes?: string | undefined;
}

export interface BackendProviderCapabilityMatrix {
  readonly providerId: "railway" | "render" | "vercel" | "netlify" | string;
  readonly displayName: string;
  readonly capabilities: readonly ProviderCapabilityDetail[];
  readonly knownLimitations: readonly string[];
}

export interface BackendServiceSetupPlan {
  readonly serviceId: string;
  readonly serviceRoot: string;
  readonly serviceKind: BackendServiceKind;
  readonly selectedProvider: "railway" | "render" | "vercel" | "netlify" | string;
  readonly existingLinkage: {
    readonly hasExistingLinkage: boolean;
    readonly providerId?: string | undefined;
    readonly resourceId?: string | undefined;
  };
  readonly localFileChanges: readonly PlannedFileMutation[];
  readonly remoteMutations: readonly PlannedRemoteMutation[];
  readonly buildConfiguration: {
    readonly buildCommand: string | null;
    readonly startCommand: string | null;
    readonly rootDirectory: string | null;
    readonly healthCheckPath: string | null;
  };
  readonly environmentVariables: readonly string[];
  readonly missingPrerequisites: readonly string[];
  readonly warnings: readonly string[];
  readonly uncertainOperations: readonly string[];
  readonly manualUserActions: readonly string[];
  readonly requiredApprovals: readonly string[];
}

export interface ConsolidatedBackendSetupPlan {
  readonly planId: string;
  readonly createdAt: string;
  readonly projectRoot: string;
  readonly services: readonly BackendServiceSetupPlan[];
  readonly summary: string;
  readonly warnings: readonly string[];
  readonly requiresUserApproval: boolean;
}

export interface BackendIntelligenceReport {
  readonly discoveredServices: readonly DiscoveredBackendService[];
  readonly readiness: readonly BackendServiceReadiness[];
  readonly recommendations: readonly BackendProviderRecommendation[];
  readonly capabilityMatrix: readonly BackendProviderCapabilityMatrix[];
  readonly consolidatedPlan: ConsolidatedBackendSetupPlan | null;
  readonly warnings: readonly string[];
  readonly unresolvedQuestions: readonly string[];
}

// ============================================================================
// Phase 2 Milestone 2.4E — Cross-Provider Orchestration & Multi-Service Types
// ============================================================================

export type OrchestrationServiceType =
  | "frontend"
  | "backend"
  | "worker"
  | "database"
  | "source-control";

export type OrchestrationServiceStatus =
  | "pending"
  | "ready"
  | "blocked"
  | "awaiting-approval"
  | "executing"
  | "completed"
  | "failed"
  | "partially-completed"
  | "uncertain"
  | "requires-user-input";

export type DependencyRelationKind =
  | "env-var-reference"
  | "database-link"
  | "monorepo-workspace"
  | "source-control"
  | "manual";

export interface ServiceDependencyRelation {
  readonly fromServiceId: string;
  readonly toServiceId: string;
  readonly reason: string;
  readonly kind: DependencyRelationKind;
  readonly isKnown: boolean;
}

export interface ServiceDependencyGraph {
  readonly nodes: readonly string[];
  readonly edges: readonly ServiceDependencyRelation[];
  readonly executionOrder: readonly string[];
  readonly hasCycles: boolean;
  readonly cycles: readonly (readonly string[])[];
  readonly missingDependencies: readonly {
    readonly serviceId: string;
    readonly missingTarget: string;
    readonly reason: string;
  }[];
  readonly isResolvable: boolean;
}

export interface OrchestrationService {
  readonly id: string;
  readonly name: string;
  readonly serviceType: OrchestrationServiceType;
  readonly rootDirectory: string;
  readonly framework: string;
  readonly runtime: string;
  readonly buildCommand: string | null;
  readonly startCommand: string | null;
  readonly outputDirectory: string | null;
  readonly port: number | null;
  readonly healthCheckPath: string | null;
  readonly environmentRequirements: readonly string[];
  readonly existingLinkage: {
    readonly hasExistingLinkage: boolean;
    readonly providerId?: string | undefined;
    readonly resourceId?: string | undefined;
    readonly configPath?: string | undefined;
  };
  readonly warnings: readonly string[];
}

export interface ServiceOrchestrationPlan {
  readonly serviceId: string;
  readonly serviceName: string;
  readonly serviceType: OrchestrationServiceType;
  readonly rootDirectory: string;
  readonly selectedProvider: "railway" | "render" | "vercel" | "netlify" | "github" | "none" | string;
  readonly providerCategory: "hosting" | "source-control" | "database";
  readonly existingLinkage: {
    readonly hasExistingLinkage: boolean;
    readonly providerId?: string | undefined;
    readonly resourceId?: string | undefined;
    readonly configPath?: string | undefined;
  };
  readonly localFileChanges: readonly PlannedFileMutation[];
  readonly remoteMutations: readonly PlannedRemoteMutation[];
  readonly buildConfiguration: {
    readonly buildCommand: string | null;
    readonly startCommand: string | null;
    readonly outputDirectory: string | null;
    readonly rootDirectory: string | null;
    readonly healthCheckPath: string | null;
  };
  readonly environmentVariables: readonly string[];
  readonly dependencies: readonly string[];
  readonly requiredApprovals: readonly string[];
  readonly missingPrerequisites: readonly string[];
  readonly warnings: readonly string[];
  readonly status: OrchestrationServiceStatus;
  readonly failureReason?: string | undefined;
}

export interface ConsolidatedProjectOrchestrationPlan {
  readonly planId: string;
  readonly createdAt: string;
  readonly projectRoot: string;
  readonly planHash: string;
  readonly targetEnvironment: "preview" | "development" | "production";
  readonly services: readonly ServiceOrchestrationPlan[];
  readonly dependencyGraph: ServiceDependencyGraph;
  readonly executionOrder: readonly string[];
  readonly summary: string;
  readonly blockers: readonly string[];
  readonly warnings: readonly string[];
  readonly userDecisionsRequired: readonly string[];
  readonly requiresUserApproval: boolean;
}

export interface ServiceExecutionResult {
  readonly serviceId: string;
  readonly status: OrchestrationServiceStatus;
  readonly executedMutations: readonly string[];
  readonly failedMutations: readonly string[];
  readonly uncertainMutations: readonly string[];
  readonly failureReason?: string | undefined;
  readonly dataPlaneVerification?: DatabaseConnectivityResult | undefined;
  readonly persistenceError?: string | undefined;
}

export interface OrchestrationExecutionJournalRecord {
  readonly actionId: string;
  readonly serviceId: string;
  readonly type: "local-file" | "remote-mutation" | "verification";
  readonly status: "completed" | "failed" | "uncertain";
  readonly details?: string | undefined;
}

export interface OrchestrationExecutionResult {
  readonly planId: string;
  readonly status: "completed" | "failed" | "partially-completed" | "blocked" | "uncertain";
  readonly serviceResults: Record<string, ServiceExecutionResult>;
  readonly journal: readonly OrchestrationExecutionJournalRecord[];
  readonly rollbackPerformed: boolean;
  readonly rollbackSummary?: string | undefined;
}

export interface OrchestrationReport {
  readonly analyzedAt: string;
  readonly projectRoot: string;
  readonly services: readonly OrchestrationService[];
  readonly dependencyGraph: ServiceDependencyGraph;
  readonly proposedPlan: ConsolidatedProjectOrchestrationPlan | null;
  readonly blockers: readonly string[];
  readonly warnings: readonly string[];
}

export * from "./database.js";





