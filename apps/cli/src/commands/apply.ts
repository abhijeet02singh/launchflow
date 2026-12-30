import { generateConfigBundleFromPlan } from "@launchflow/config";
import {
  LaunchFlowError,
  type ApplyExecutionReport,
  type CliExecutionContext,
  type CommandExecutionResult,
  type ConsolidatedProjectOrchestrationPlan,
  type DatabaseConnectivityResult,
  type DatabaseConnectivityState,
  type MongoTransportDriver,
  type OrchestrationExecutionJournalRecord,
  type OrchestrationExecutionResult,
  type ServiceExecutionResult,
  type SetupProviderAdapter
} from "@launchflow/core";
import { analyzeProject } from "@launchflow/detector";
import { buildApplyDiffPreview } from "@launchflow/diff-engine";
import type { Logger } from "@launchflow/logger";
import {
  MongoDbAtlasSetupAdapter,
  OfficialMongoTransportDriver
} from "@launchflow/mongodb-atlas-adapter";
import { issueSingleUseApprovalToken } from "@launchflow/permissions";
import {
  ExecutionSession,
  executeOrchestratedPlan,
  generatePlanApprovalToken,
  InquirerPromptAdapter,
  isInteractiveEnvironment,
  synthesizeBackendIntelligence,
  synthesizeOrchestrationIntelligence
} from "@launchflow/setup-engine";
import { applyApprovedChanges } from "@launchflow/snapshot-manager";
import {
  renderDiffPreviewToLogger,
  resolvePlanForPreviewOrApply,
  type PreviewAndApplyFlags
} from "./preview.js";

/**
 * Checks whether an orchestration plan contains any MongoDB Atlas remote mutations
 * requiring data-plane connectivity verification (operationKind === "resolve-database-connection-uri").
 */
export function planRequiresMongoVerification(plan: ConsolidatedProjectOrchestrationPlan): boolean {
  return plan.services.some(
    (s) =>
      s.selectedProvider === "mongodb-atlas" &&
      s.remoteMutations.some((m) => m.operationKind === "resolve-database-connection-uri")
  );
}

/**
 * Creates default CLI provider adapters when none are injected.
 */
export function createDefaultCliAdapters(
  _projectRoot: string,
  overrides?: Record<string, SetupProviderAdapter>
): Record<string, SetupProviderAdapter> {
  const adapters: Record<string, SetupProviderAdapter> = {
    "mongodb-atlas": new MongoDbAtlasSetupAdapter(),
    ...overrides
  };
  return adapters;
}

export const VALID_CONNECTIVITY_STATES = new Set<DatabaseConnectivityState>([
  "UNCHECKED",
  "HOST_UNREACHABLE",
  "TLS_HANDSHAKE_FAILED",
  "AUTH_FAILED",
  "DATABASE_NOT_FOUND",
  "READ_ONLY_PROBE_FAILED",
  "CONNECTIVITY_VERIFIED",
  "VERIFICATION_CANCELLED",
  "VERIFICATION_UNCERTAIN",
  "DRIVER_UNAVAILABLE",
  "UNKNOWN"
]);

const SENSITIVE_KEYWORDS = [
  "password",
  "passwd",
  "secret",
  "token",
  "credential",
  "cred",
  "bearer",
  "apikey",
  "key",
  "admin",
  "user"
];

const RFC1123_HOSTNAME_REGEX =
  /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
const IPV4_REGEX =
  /^(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/;
const ENGINE_VERSION_REGEX = /^[0-9]+(\.[0-9]+)*(-[a-zA-Z0-9.]+)?$/;
const ERROR_CODE_REGEX = /^[a-zA-Z0-9_-]{1,32}$/;

export const SAFE_VERIFICATION_ERROR_MESSAGES: Record<DatabaseConnectivityState, string> = {
  AUTH_FAILED: "Database authentication failed. Verify database user credentials.",
  HOST_UNREACHABLE: "Database host is unreachable. Verify network connectivity, host address, and firewall rules.",
  TLS_HANDSHAKE_FAILED: "Database TLS handshake failed. Verify TLS configuration and certificates.",
  DRIVER_UNAVAILABLE: "MongoDB transport driver is unavailable. Ensure required driver dependencies are present.",
  VERIFICATION_UNCERTAIN: "Database verification timed out. Connectivity status is uncertain.",
  VERIFICATION_CANCELLED: "Database connectivity verification was cancelled.",
  READ_ONLY_PROBE_FAILED: "Database ping probe returned non-success response.",
  DATABASE_NOT_FOUND: "Specified database was not found on server.",
  UNCHECKED: "Database verification was not executed.",
  CONNECTIVITY_VERIFIED: "",
  UNKNOWN: "Database verification encountered an unclassified error."
};

/**
 * Sanitizes arbitrary error text using defense-in-depth regex redaction.
 */
export function sanitizeErrorText(input: string): string {
  return input
    .replace(/mongodb(?:\+srv)?:\/\/[^@\s]+@[^\s/]+/gi, "mongodb://***:***@[REDACTED_HOST]")
    .replace(/password=[^&\s]+/gi, "password=***")
    .replace(/clientSecret=[^&\s]+/gi, "clientSecret=***")
    .replace(/for user ['"]?[^\s'"]+['"]?/gi, "for user [REDACTED_USER]")
    .replace(/user ['"]?[^\s'"]+['"]?/gi, "user [REDACTED_USER]");
}

/**
 * Resolves a safe public explanation for a given verification state.
 * Strictly derives message from approved static mapping; never copies arbitrary runtime messages.
 */
export function resolveSafeVerificationErrorMessage(
  state: DatabaseConnectivityState,
  _rawMessage?: string
): string | undefined {
  if (state === "CONNECTIVITY_VERIFIED") {
    return undefined;
  }
  if (state in SAFE_VERIFICATION_ERROR_MESSAGES) {
    const msg = SAFE_VERIFICATION_ERROR_MESSAGES[state];
    return msg && msg.length > 0 ? msg : undefined;
  }
  return SAFE_VERIFICATION_ERROR_MESSAGES.UNKNOWN;
}

/**
 * Projects a raw DatabaseConnectivityResult to strictly approved public fields.
 * Explicitly strips out any internal, capability, broker, or sensitive runtime properties.
 * Applies strict enum, type, format, and range validation for every projected field.
 */
export function projectSafeVerificationResult(
  raw: DatabaseConnectivityResult | undefined
): DatabaseConnectivityResult | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }

  // 1. Strict state validation against allowlisted enum
  const stateCandidate = typeof raw.state === "string" ? raw.state.trim() : "";
  const validatedState: DatabaseConnectivityState = VALID_CONNECTIVITY_STATES.has(
    stateCandidate as DatabaseConnectivityState
  )
    ? (stateCandidate as DatabaseConnectivityState)
    : "UNKNOWN";

  // 2. Strict safeErrorMessage enforcement: resolved exclusively through approved static mapping
  const safeMsg = resolveSafeVerificationErrorMessage(validatedState);

  // 3. Strict host validation: DNS hostname or IPv4, length <= 255, no credentials/uris/paths
  let safeHost = "unknown";
  if (typeof raw.host === "string") {
    const trimmed = raw.host.trim();
    if (
      trimmed.length > 0 &&
      trimmed.length <= 255 &&
      !/[\s@:\/\\<>"'`]/.test(trimmed) &&
      (RFC1123_HOSTNAME_REGEX.test(trimmed) || IPV4_REGEX.test(trimmed))
    ) {
      safeHost = trimmed;
    }
  }

  // 4. Strict port validation: integer in range 1..65535, fallback to 27017
  const safePort =
    typeof raw.port === "number" &&
    Number.isInteger(raw.port) &&
    raw.port >= 1 &&
    raw.port <= 65535
      ? raw.port
      : 27017;

  // 5. Strict verifiedAt validation: ISO-8601 parsing & normalization
  let safeVerifiedAt: string;
  if (
    typeof raw.verifiedAt === "string" &&
    raw.verifiedAt.trim().length > 0 &&
    !isNaN(Date.parse(raw.verifiedAt))
  ) {
    try {
      safeVerifiedAt = new Date(raw.verifiedAt).toISOString();
    } catch {
      safeVerifiedAt = new Date().toISOString();
    }
  } else {
    safeVerifiedAt = new Date().toISOString();
  }

  // 6. Strict tlsEstablished validation: boolean
  const safeTls = Boolean(raw.tlsEstablished);

  const projected: Record<string, unknown> = {
    state: validatedState,
    verifiedAt: safeVerifiedAt,
    host: safeHost,
    port: safePort,
    tlsEstablished: safeTls
  };

  // 7. Strict roundTripLatencyMs validation: finite non-negative number
  if (
    typeof raw.roundTripLatencyMs === "number" &&
    Number.isFinite(raw.roundTripLatencyMs) &&
    raw.roundTripLatencyMs >= 0
  ) {
    projected.roundTripLatencyMs = raw.roundTripLatencyMs;
  }

  // 8. Strict engineVersion validation: semver/version format check
  if (typeof raw.engineVersion === "string") {
    const trimmedVersion = raw.engineVersion.trim();
    if (ENGINE_VERSION_REGEX.test(trimmedVersion)) {
      projected.engineVersion = trimmedVersion;
    }
  }

  // 9. Strict errorCode validation: alphanumeric identifier without sensitive keywords
  if (typeof raw.errorCode === "string") {
    const trimmedCode = raw.errorCode.trim();
    const lowerCode = trimmedCode.toLowerCase();
    const hasSensitiveKeyword = SENSITIVE_KEYWORDS.some((kw) => lowerCode.includes(kw));
    if (ERROR_CODE_REGEX.test(trimmedCode) && !hasSensitiveKeyword) {
      projected.errorCode = trimmedCode;
    }
  }

  // 10. Safe error message
  if (safeMsg !== undefined) {
    projected.safeErrorMessage = safeMsg;
  }

  return projected as unknown as DatabaseConnectivityResult;
}

const ALLOWED_SERVICE_STATUSES = new Set<string>([
  "pending",
  "in-progress",
  "completed",
  "failed",
  "uncertain",
  "blocked"
]);

const ALLOWED_PLAN_STATUSES = new Set<string>([
  "completed",
  "failed",
  "partially-completed",
  "blocked",
  "uncertain"
]);

const ALLOWED_JOURNAL_TYPES = new Set<string>([
  "local-file",
  "remote-mutation",
  "verification"
]);

const ALLOWED_JOURNAL_STATUSES = new Set<string>([
  "completed",
  "failed",
  "uncertain"
]);

const SENSITIVE_DETAIL_PATTERNS = [
  /mongodb(?:\+srv)?:\/\//i,
  /[a-z0-9_-]+:\/\/[^@\s]+@/i,
  /password/i,
  /passwd/i,
  /secret/i,
  /token/i,
  /credential/i,
  /bearer/i,
  /apikey/i,
  /mongo(?:server|network|topology|serverselection|parse)?error/i,
  /for user ['"]?[^\s'"]+['"]?/i,
  /user ['"]?[^\s'"]+['"]?/i,
  /at\s+(?:async\s+)?[\w.<>]+\s+\(/i
];

/**
 * Resolves a safe explanation for a journal record's details.
 * Prevents arbitrary provider errors, credentials, URIs, and stack traces from leaking.
 * Preserves approved static and legitimate non-sensitive descriptions.
 */
export function projectSafeJournalDetails(
  details: string | undefined,
  recordType: "local-file" | "remote-mutation" | "verification",
  status: "completed" | "failed" | "uncertain"
): string | undefined {
  if (typeof details !== "string" || details.trim().length === 0) {
    return undefined;
  }

  const trimmed = details.trim();
  const containsUnsafeContent = SENSITIVE_DETAIL_PATTERNS.some((pattern) => pattern.test(trimmed));

  if (containsUnsafeContent) {
    // Unsafe or credential-bearing details: replace with approved static descriptions
    if (recordType === "verification") {
      if (status === "completed") return "MongoDB data-plane connectivity verified.";
      if (status === "uncertain") return "MongoDB data-plane connectivity verification timed out or uncertain.";
      return "MongoDB data-plane connectivity verification failed.";
    }
    if (recordType === "remote-mutation") {
      if (status === "completed") return "Remote mutation executed successfully.";
      if (status === "uncertain") return "Remote mutation execution status is uncertain.";
      return "Remote mutation failed during execution.";
    }
    if (recordType === "local-file") {
      if (status === "completed") return "Local file changes applied successfully.";
      if (status === "uncertain") return "Local file mutation status is uncertain.";
      return "Local file mutation failed.";
    }
    return undefined;
  }

  // Legitimate non-sensitive detail: sanitize and return
  return sanitizeErrorText(trimmed);
}

/**
 * Projects the full OrchestrationExecutionResult through explicit field allowlists.
 * Strips unknown runtime properties and scrubs error strings.
 */
export function projectSafeOrchestrationResult(
  result: OrchestrationExecutionResult
): OrchestrationExecutionResult {
  const safeServiceResults: Record<string, ServiceExecutionResult> = {};

  for (const [sId, sResult] of Object.entries(result.serviceResults ?? {})) {
    if (!sResult || typeof sResult !== "object") continue;

    const safeExecuted = Array.isArray(sResult.executedMutations)
      ? sResult.executedMutations.filter((m): m is string => typeof m === "string").map(sanitizeErrorText)
      : [];
    const safeFailed = Array.isArray(sResult.failedMutations)
      ? sResult.failedMutations.filter((m): m is string => typeof m === "string").map(sanitizeErrorText)
      : [];
    const safeUncertain = Array.isArray(sResult.uncertainMutations)
      ? sResult.uncertainMutations.filter((m): m is string => typeof m === "string").map(sanitizeErrorText)
      : [];

    const safeStatus = ALLOWED_SERVICE_STATUSES.has(sResult.status)
      ? sResult.status
      : "failed";

    safeServiceResults[sId] = {
      serviceId: typeof sResult.serviceId === "string" ? sanitizeErrorText(sResult.serviceId) : sId,
      status: safeStatus,
      executedMutations: safeExecuted,
      failedMutations: safeFailed,
      uncertainMutations: safeUncertain,
      ...(typeof sResult.failureReason === "string"
        ? { failureReason: sanitizeErrorText(sResult.failureReason) }
        : {}),
      ...(typeof sResult.persistenceError === "string"
        ? { persistenceError: sanitizeErrorText(sResult.persistenceError) }
        : {}),
      ...(sResult.dataPlaneVerification !== undefined
        ? {
            dataPlaneVerification: projectSafeVerificationResult(
              sResult.dataPlaneVerification
            ) as DatabaseConnectivityResult
          }
        : {})
    };
  }

  const safePlanStatus = ALLOWED_PLAN_STATUSES.has(result.status)
    ? result.status
    : "failed";

  const safeJournal: OrchestrationExecutionJournalRecord[] = [];

  for (const j of result.journal ?? []) {
    if (!j || typeof j !== "object") continue;

    // Unknown journal types are safely omitted rather than misrepresented as remote mutations
    if (!ALLOWED_JOURNAL_TYPES.has(j.type)) {
      continue;
    }

    const validatedType = j.type as "local-file" | "remote-mutation" | "verification";
    const validatedStatus = ALLOWED_JOURNAL_STATUSES.has(j.status)
      ? (j.status as "completed" | "failed" | "uncertain")
      : "uncertain";

    const safeDetails = projectSafeJournalDetails(j.details, validatedType, validatedStatus);

    safeJournal.push({
      actionId: typeof j.actionId === "string" ? sanitizeErrorText(j.actionId) : "unknown-action",
      serviceId: typeof j.serviceId === "string" ? sanitizeErrorText(j.serviceId) : "unknown-service",
      type: validatedType,
      status: validatedStatus,
      ...(safeDetails !== undefined ? { details: safeDetails } : {})
    });
  }

  return {
    planId: typeof result.planId === "string" ? sanitizeErrorText(result.planId) : "unknown-plan",
    status: safePlanStatus,
    serviceResults: safeServiceResults,
    journal: safeJournal,
    rollbackPerformed: Boolean(result.rollbackPerformed),
    ...(typeof result.rollbackSummary === "string"
      ? { rollbackSummary: sanitizeErrorText(result.rollbackSummary) }
      : {})
  };
}

/**
 * Formats multi-service orchestration results to logger with sanitized, actionable output.
 */
export function renderOrchestrationResultToLogger(
  plan: ConsolidatedProjectOrchestrationPlan,
  result: OrchestrationExecutionResult,
  logger: Logger
): void {
  logger.divider();
  logger.info(
    `LaunchFlow Multi-Service Setup Orchestration — Plan: ${plan.planId.slice(0, 8)} (${plan.targetEnvironment})`
  );
  logger.divider();

  for (const service of plan.services) {
    const sResult = result.serviceResults[service.serviceId];
    const statusLabel = sResult ? sResult.status.toUpperCase() : "PENDING";
    logger.info(
      `Service "${service.serviceId}" [${service.serviceType}] -> Provider: ${service.selectedProvider} [Status: ${statusLabel}]`
    );

    if (sResult) {
      if (sResult.executedMutations.length > 0) {
        logger.info(
          `  • Applied remote mutations (${sResult.executedMutations.length}): ${sResult.executedMutations.join(", ")}`
        );
      }
      if (sResult.failedMutations.length > 0) {
        logger.error(
          `  • Failed remote mutations (${sResult.failedMutations.length}): ${sResult.failedMutations.join(", ")}`
        );
      }
      if (sResult.uncertainMutations.length > 0) {
        logger.warn(
          `  • Uncertain remote mutations (${sResult.uncertainMutations.length}): ${sResult.uncertainMutations.join(", ")}`
        );
      }

      // MongoDB Data-Plane Connectivity Verification
      if (sResult.dataPlaneVerification) {
        const v = projectSafeVerificationResult(sResult.dataPlaneVerification) ?? sResult.dataPlaneVerification;
        const safeMsg = resolveSafeVerificationErrorMessage(v.state);
        if (v.state === "CONNECTIVITY_VERIFIED") {
          logger.success("  • MongoDB connectivity: VERIFIED");
          logger.info(
            `    Endpoint: ${v.host}:${v.port} | TLS: ${v.tlsEstablished ? "established" : "none"}${v.roundTripLatencyMs !== undefined ? ` | Latency: ${v.roundTripLatencyMs}ms` : ""}`
          );
        } else if (v.state === "AUTH_FAILED") {
          logger.info("  • MongoDB connectivity: AUTH_FAILED");
          if (safeMsg) {
            logger.info(`    Details: ${safeMsg}`);
          }
          if (sResult.executedMutations.length > 0) {
            logger.info(
              `    Note: Remote Atlas mutation was successfully applied (${sResult.executedMutations.join(", ")}), but data-plane ping verification failed.`
            );
          }
        } else if (v.state === "DRIVER_UNAVAILABLE") {
          logger.info("  • MongoDB connectivity: DRIVER_UNAVAILABLE");
          if (safeMsg) {
            logger.info(`    Details: ${safeMsg}`);
          }
        } else if (v.state === "VERIFICATION_UNCERTAIN") {
          logger.info("  • MongoDB connectivity: VERIFICATION_UNCERTAIN");
          if (safeMsg) {
            logger.info(`    Details: ${safeMsg}`);
          }
          if (sResult.executedMutations.length > 0) {
            logger.info(
              `    Note: Remote Atlas mutation was successfully applied (${sResult.executedMutations.join(", ")}), but data-plane verification timed out.`
            );
          }
        } else {
          logger.info(`  • MongoDB connectivity: ${v.state}`);
          if (safeMsg) {
            logger.info(`    Details: ${safeMsg}`);
          }
        }
      }

      if (sResult.failureReason && !sResult.dataPlaneVerification) {
        logger.info(`  • Failure details: ${sanitizeErrorText(sResult.failureReason)}`);
      }

      if (sResult.persistenceError) {
        logger.warn(`  • Verification persistence warning: ${sanitizeErrorText(sResult.persistenceError)}`);
      }
    }
    logger.divider();
  }

  if (result.status === "completed") {
    logger.success("Orchestration completed successfully for all services.");
  } else {
    logger.info(`Orchestration finished with status: ${result.status.toUpperCase()}.`);
  }
}

/**
 * Executes multi-service cross-provider orchestration plan via CLI:
 * 1. Checks prerequisites and approval token.
 * 2. Conditionally constructs and injects official MongoDB transport driver if verification required.
 * 3. Dispatches dependency-aware execution pipeline.
 * 4. Ensures transport cleanup in finally block across all exit conditions.
 * 5. Emits sanitized human-readable or structured JSON outputs.
 */
export async function executeOrchestratedApplyCommand(
  context: CliExecutionContext,
  logger: Logger,
  flags: PreviewAndApplyFlags = {},
  writeRawJson?: (jsonText: string) => void
): Promise<CommandExecutionResult<OrchestrationExecutionResult>> {
  // 1. Resolve or synthesize plan
  let plan = flags.orchestrationPlan;
  if (!plan) {
    const rawAnalysis = analyzeProject(context.cwd);
    const backendIntel = synthesizeBackendIntelligence(context.cwd, { existingAnalysis: rawAnalysis });
    const orchReport = synthesizeOrchestrationIntelligence(context.cwd, rawAnalysis, backendIntel);
    if (!orchReport.proposedPlan) {
      throw new LaunchFlowError(
        "No multi-service orchestration plan could be generated for this project.",
        "NO_ORCHESTRATION_PLAN",
        "Ensure services or databases are registered in the project before running orchestrated apply."
      );
    }
    plan = orchReport.proposedPlan;
  }

  if (plan.blockers.length > 0) {
    if (context.json && writeRawJson) {
      writeRawJson(JSON.stringify({ error: "PLAN_BLOCKED", blockers: plan.blockers }, null, 2));
    } else {
      logger.error("Cannot apply orchestration plan due to blockers:");
      for (const b of plan.blockers) {
        logger.error(`  • ${b}`);
      }
    }
    throw new LaunchFlowError(
      `Cannot apply orchestration plan due to ${plan.blockers.length} blocker(s).`,
      "ORCHESTRATION_PLAN_BLOCKED"
    );
  }

  if (context.dryRun) {
    if (context.json && writeRawJson) {
      writeRawJson(
        JSON.stringify(
          {
            dryRun: true,
            planId: plan.planId,
            summary: "Dry-run mode enabled: skipping orchestration mutations."
          },
          null,
          2
        )
      );
    } else {
      logger.info("Dry-run mode enabled (`--dry-run`): skipping orchestration mutations.");
    }
    return {
      success: true,
      command: "apply",
      summary: "Dry-run preview completed without executing orchestrated mutations.",
      permissionLevel: "read-only",
      implemented: true,
      phase: "Phase 2.5C"
    };
  }

  // 2. Validate explicit user approval
  let approved = false;
  if (flags.approve === true) {
    approved = true;
  } else if (flags.promptAdapter || (!flags.nonInteractive && isInteractiveEnvironment())) {
    const prompter = flags.promptAdapter ?? new InquirerPromptAdapter();
    approved = await prompter.confirm({
      message: `Approve executing multi-service orchestration plan across ${plan.services.length} service(s) (Plan: ${plan.planId.slice(0, 8)}, Environment: ${plan.targetEnvironment})?`,
      defaultValue: true
    });
  } else {
    throw new LaunchFlowError(
      "Explicit approval is required to execute orchestration in non-interactive mode.",
      "APPROVAL_REQUIRED",
      "Run `launchflow apply` interactively or pass `--approve` after reviewing `launchflow analyze`."
    );
  }

  if (!approved) {
    if (context.json && writeRawJson) {
      writeRawJson(
        JSON.stringify(
          {
            status: "cancelled",
            message: "Apply cancelled by user. Zero mutations executed."
          },
          null,
          2
        )
      );
    } else {
      logger.warn("Apply cancelled by user. Zero mutations executed.");
    }
    return {
      success: true,
      command: "apply",
      summary: "Apply cancelled by user. Zero mutations executed.",
      permissionLevel: "read-only",
      implemented: true,
      phase: "Phase 2.5C"
    };
  }

  // 3. Initialize ExecutionSession if not injected
  let session = flags.session;
  if (!session) {
    const allLocalFiles = plan.services.flatMap((s) => s.localFileChanges);
    const allRemoteMutations = plan.services.flatMap((s) => s.remoteMutations);
    const sessionPlan = {
      planHash: plan.planHash,
      canonicalProjectRoot: plan.projectRoot,
      targetEnvironment: plan.targetEnvironment,
      localFiles: allLocalFiles,
      remoteMutations: allRemoteMutations
    };
    const token = generatePlanApprovalToken({
      planHash: plan.planHash,
      canonicalProjectRoot: plan.projectRoot,
      targetEnvironment: plan.targetEnvironment,
      affectedPaths: allLocalFiles.map((f) => f.relativePath),
      plannedRemoteMutations: allRemoteMutations
    });
    session = ExecutionSession.initialize(sessionPlan, token);
  }

  // 4. Construct MongoDB transport driver at CLI composition boundary ONLY if required
  const needsMongoTransport = planRequiresMongoVerification(plan);
  let transport: MongoTransportDriver | undefined;

  if (needsMongoTransport && !flags.simulateMissingDriver) {
    if (flags.mongoTransportDriver) {
      transport = flags.mongoTransportDriver;
    } else if (flags.mongoTransportDriverFactory) {
      transport = flags.mongoTransportDriverFactory();
    } else {
      transport = new OfficialMongoTransportDriver();
    }
  }

  // 5. Execute orchestrated plan with guaranteed lifecycle teardown
  let executionResult: OrchestrationExecutionResult;
  try {
    executionResult = await executeOrchestratedPlan(plan, {
      adapters: flags.adapters ?? createDefaultCliAdapters(context.cwd),
      session,
      ...(transport ? { mongoTransportDriver: transport } : {}),
      ...(flags.mongoVerificationDeadlineMs !== undefined
        ? { mongoVerificationDeadlineMs: flags.mongoVerificationDeadlineMs }
        : {}),
      ...(flags.signal ? { signal: flags.signal } : {}),
      ...(flags.stateDir ? { stateDir: flags.stateDir } : {})
    });
  } finally {
    if (transport) {
      try {
        await transport.close();
      } catch {
        // Best-effort cleanup: prevent cleanup error from overwriting primary failure
      }
    }
  }

  // 6. Emit sanitized JSON or human-readable output
  const safeProjectedResult = projectSafeOrchestrationResult(executionResult);

  if (context.json) {
    if (writeRawJson) {
      writeRawJson(JSON.stringify(safeProjectedResult, null, 2));
    }
    return {
      success: executionResult.status === "completed",
      command: "apply",
      summary:
        executionResult.status === "completed"
          ? "Orchestration completed successfully."
          : `Orchestration ended with status: ${executionResult.status}.`,
      permissionLevel: "external-actions",
      implemented: true,
      phase: "Phase 2.5C",
      data: safeProjectedResult
    };
  }

  renderOrchestrationResultToLogger(plan, executionResult, logger);

  return {
    success: executionResult.status === "completed",
    command: "apply",
    summary:
      executionResult.status === "completed"
        ? "Orchestration completed successfully."
        : `Orchestration ended with status: ${executionResult.status}.`,
    permissionLevel: "external-actions",
    implemented: true,
    phase: "Phase 2.5C",
    data: safeProjectedResult
  };
}

/**
 * Executes `launchflow apply`:
 * 1. Generates the validated configuration bundle and before/after diff preview.
 * 2. Displays exact file changes and the `local-write` permission scope.
 * 3. Requests explicit single-use approval (`ApprovalToken` bound to `planHash`).
 * 4. Applies changes atomically and saves an immutable snapshot in the user-level state directory.
 * If orchestrated mode is requested (`--orchestrated` or `orchestrationPlan`), coordinates multi-service execution.
 */
export async function executeApplyCommand(
  context: CliExecutionContext,
  logger: Logger,
  flags: PreviewAndApplyFlags = {},
  writeRawJson?: (jsonText: string) => void
): Promise<CommandExecutionResult<ApplyExecutionReport | OrchestrationExecutionResult>> {
  if (flags.orchestrated || flags.orchestrationPlan) {
    return executeOrchestratedApplyCommand(context, logger, flags, writeRawJson);
  }

  const plan = await resolvePlanForPreviewOrApply(context.cwd, flags);
  const bundle = generateConfigBundleFromPlan(plan);
  const preview = buildApplyDiffPreview(bundle);

  if (!context.json) {
    renderDiffPreviewToLogger(preview, logger);
  }

  if (preview.hasConflicts) {
    throw new LaunchFlowError(
      "Cannot apply configuration because one or more file conflicts were detected.",
      "APPLY_CONFLICT_DETECTED",
      "Inspect conflicts with `launchflow preview`."
    );
  }

  if (context.dryRun) {
    logger.info("Dry-run mode enabled (`--dry-run`): skipping approval and file writes.");
    return {
      success: true,
      command: "apply",
      summary: "Dry-run preview completed without applying changes.",
      permissionLevel: "read-only",
      implemented: true,
      phase: "Phase 4"
    };
  }

  // Request explicit user approval scoped to exact preview planHash
  let approved = false;
  if (flags.approve === true) {
    approved = true;
  } else if (flags.promptAdapter || (!flags.nonInteractive && isInteractiveEnvironment())) {
    const prompter = flags.promptAdapter ?? new InquirerPromptAdapter();
    const choice = await prompter.select<"approve" | "cancel">({
      message: `Approve applying ${preview.summaryCounts.create + preview.summaryCounts.update} local file change(s) (Permission: local-write, Plan Hash: ${preview.planHash.slice(0, 12)})?`,
      defaultValue: "approve",
      choices: [
        {
          value: "approve",
          name: "Approve and apply local configuration files",
          description: "Writes approved configuration files and saves a recoverable snapshot."
        },
        {
          value: "cancel",
          name: "Cancel without modifying any files",
          description: "Exit safely with zero changes."
        }
      ]
    });
    approved = choice === "approve";
  } else {
    throw new LaunchFlowError(
      "Explicit approval is required to apply configuration changes in non-interactive mode.",
      "APPROVAL_REQUIRED",
      "Run `launchflow apply` interactively or pass `--approve` after reviewing `launchflow preview`."
    );
  }

  if (!approved) {
    logger.warn("Apply cancelled by user. Zero files were created or modified.");
    return {
      success: true,
      command: "apply",
      summary: "Apply cancelled by user. Zero files modified.",
      permissionLevel: "read-only",
      implemented: true,
      phase: "Phase 4"
    };
  }

  const expectedBeforeHashes: Record<string, string | null> = {};
  for (const file of preview.files) {
    expectedBeforeHashes[file.relativePath] = file.before.sha256;
  }

  const approvalToken = issueSingleUseApprovalToken(preview);
  const report = applyApprovedChanges(bundle, approvalToken, {
    expectedBeforeHashes,
    ...(flags.stateDir !== undefined ? { stateRootDir: flags.stateDir } : {}),
    ...(flags.localState !== undefined ? { useProjectLocalState: flags.localState } : {})
  });

  if (context.json) {
    if (writeRawJson) {
      writeRawJson(JSON.stringify(report, null, 2));
    }
    return {
      success: true,
      command: "apply",
      summary: report.idempotentNoOp
        ? "All configuration files already match the approved plan (idempotent no-op)."
        : `Applied ${report.writtenFiles.length} file(s) (snapshot: ${report.snapshotId}).`,
      permissionLevel: "local-write",
      implemented: true,
      phase: "Phase 4",
      data: report
    };
  }

  if (report.idempotentNoOp) {
    logger.success(
      "All configuration files already match the approved plan (idempotent no-op). No duplicate snapshot needed."
    );
  } else {
    logger.success(
      `Successfully applied ${report.writtenFiles.length} file(s). Snapshot saved: ${report.snapshotId}`
    );
    logger.info(`Recoverable state stored in: ${report.stateDirectory}`);
    logger.info(`To revert these changes at any time, run: launchflow revert ${report.snapshotId}`);
  }

  return {
    success: true,
    command: "apply",
    summary: report.idempotentNoOp
      ? "All configuration files already match the approved plan (idempotent no-op)."
      : `Applied ${report.writtenFiles.length} file(s) (snapshot: ${report.snapshotId}).`,
    permissionLevel: "local-write",
    implemented: true,
    phase: "Phase 4",
    data: report
  };
}
