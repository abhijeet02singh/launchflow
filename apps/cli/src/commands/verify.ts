import {
  LaunchFlowError,
  type CliExecutionContext,
  type CommandExecutionResult,
  type PersistedDatabaseVerificationDocument,
  type PersistedDatabaseVerificationEntry
} from "@launchflow/core";
import type { Logger } from "@launchflow/logger";
import {
  loadPersistedDatabaseVerification,
  resolveDatabaseStateDir
} from "@launchflow/setup-engine";

export interface VerifyCommandOptions {
  readonly service?: string;
  readonly env?: string;
  readonly stateDir?: string;
}

export interface VerifyDatabaseCommandResult {
  readonly status: "verified" | "no_record" | "error";
  readonly schemaVersion?: number;
  readonly generation?: number;
  readonly updatedAt?: string;
  readonly records: Record<string, PersistedDatabaseVerificationEntry>;
  readonly recoveredFrom?: string;
  readonly message?: string;
}

/**
 * Executes `launchflow verify database`:
 * Standalone read-only inspection of persisted database verification records.
 *
 * Strict read-only guarantee:
 * - MUST NOT connect to MongoDB or any remote database.
 * - MUST NOT ping or invoke MongoTransportDriver.
 * - MUST NOT read .env files or process environment secrets.
 * - MUST NOT create an ExecutionSession or issue verification capabilities.
 * - MUST NOT modify or delete any file.
 */
export function executeVerifyCommand(
  target: string | undefined,
  context: CliExecutionContext,
  logger: Logger,
  options: VerifyCommandOptions = {},
  writeRawJson?: (jsonText: string) => void
): CommandExecutionResult<VerifyDatabaseCommandResult> {
  const normalizedTarget = (target ?? "database").trim().toLowerCase();
  if (normalizedTarget !== "database") {
    throw new LaunchFlowError(
      `Invalid verify target '${target}'. Allowed targets: 'database'.`,
      "INVALID_VERIFY_TARGET",
      "Use `launchflow verify database`."
    );
  }

  const stateDir = resolveDatabaseStateDir({
    stateDir: options.stateDir,
    cwd: context.cwd
  });

  let loaded: {
    document: PersistedDatabaseVerificationDocument | null;
    recoveredFrom: string;
  };

  try {
    loaded = loadPersistedDatabaseVerification(stateDir);
  } catch (err: any) {
    if (err instanceof LaunchFlowError && err.code === "PERSISTENCE_CORRUPTION_DETECTED") {
      const errorMsg = "All database verification persistence files are corrupt or unreadable.";
      if (context.json && writeRawJson) {
        writeRawJson(
          JSON.stringify(
            {
              status: "error",
              code: "PERSISTENCE_CORRUPTION_DETECTED",
              message: errorMsg,
              records: {}
            },
            null,
            2
          )
        );
      } else {
        logger.error(`Database verification error: ${errorMsg}`);
      }
      return {
        success: false,
        command: "verify database",
        summary: errorMsg,
        permissionLevel: "read-only",
        implemented: true,
        phase: "Phase 2.5C",
        data: {
          status: "error",
          message: errorMsg,
          records: {}
        }
      };
    }
    throw err;
  }

  const { document, recoveredFrom } = loaded;

  if (!document || Object.keys(document.records).length === 0) {
    const summary =
      "No database verification record found for project. Run 'launchflow apply' to provision and verify.";
    if (context.json && writeRawJson) {
      writeRawJson(
        JSON.stringify(
          {
            status: "no_record",
            records: {}
          },
          null,
          2
        )
      );
    } else {
      logger.info(summary);
    }

    return {
      success: true,
      command: "verify database",
      summary,
      permissionLevel: "read-only",
      implemented: true,
      phase: "Phase 2.5C",
      data: {
        status: "no_record",
        records: {}
      }
    };
  }

  // Filter records by service and env if requested
  const filteredRecords: Record<string, PersistedDatabaseVerificationEntry> = {};
  for (const [key, entry] of Object.entries(document.records)) {
    if (options.service && entry.serviceId !== options.service) {
      continue;
    }
    if (options.env && entry.targetEnvironment !== options.env) {
      continue;
    }
    filteredRecords[key] = entry;
  }

  const matchingCount = Object.keys(filteredRecords).length;

  if (matchingCount === 0) {
    const summary = `No database verification record found matching filter (service: ${options.service ?? "any"}, env: ${options.env ?? "any"}).`;
    if (context.json && writeRawJson) {
      writeRawJson(
        JSON.stringify(
          {
            status: "no_record",
            schemaVersion: document.schemaVersion,
            generation: document.generation,
            records: {}
          },
          null,
          2
        )
      );
    } else {
      logger.info(summary);
    }

    return {
      success: true,
      command: "verify database",
      summary,
      permissionLevel: "read-only",
      implemented: true,
      phase: "Phase 2.5C",
      data: {
        status: "no_record",
        schemaVersion: document.schemaVersion,
        generation: document.generation,
        records: {}
      }
    };
  }

  const resultData: VerifyDatabaseCommandResult = {
    status: "verified",
    schemaVersion: document.schemaVersion,
    generation: document.generation,
    updatedAt: document.updatedAt,
    records: filteredRecords,
    recoveredFrom
  };

  if (context.json && writeRawJson) {
    writeRawJson(JSON.stringify(resultData, null, 2));
  } else {
    logger.divider();
    logger.info("LaunchFlow Persisted Database Verification Status (Historical)");
    logger.info(
      "Note: Displaying previously recorded verification state. No live database connection was made."
    );
    logger.divider();

    for (const entry of Object.values(filteredRecords)) {
      const v = entry.verification;
      logger.info(
        `Service "${entry.serviceId}" [${entry.targetEnvironment}]`
      );
      if (v.state === "CONNECTIVITY_VERIFIED") {
        logger.success(`  • Status: CONNECTIVITY_VERIFIED`);
        logger.info(`    Endpoint : ${v.host}:${v.port}`);
        logger.info(`    TLS      : ${v.tlsEstablished ? "established" : "none"}`);
        if (v.roundTripLatencyMs !== undefined) {
          logger.info(`    Latency  : ${v.roundTripLatencyMs}ms`);
        }
        if (v.engineVersion) {
          logger.info(`    Version  : ${v.engineVersion}`);
        }
      } else {
        logger.info(`  • Status: ${v.state}`);
        if (v.host && v.port) {
          logger.info(`    Endpoint : ${v.host}:${v.port}`);
        }
        if (v.safeErrorMessage) {
          logger.info(`    Message  : ${v.safeErrorMessage}`);
        }
        if (v.errorCode) {
          logger.info(`    Code     : ${v.errorCode}`);
        }
      }
      logger.info(`    Verified : ${v.verifiedAt}`);
      logger.divider();
    }
  }

  return {
    success: true,
    command: "verify database",
    summary: `Found ${matchingCount} database verification record(s).`,
    permissionLevel: "read-only",
    implemented: true,
    phase: "Phase 2.5C",
    data: resultData
  };
}

