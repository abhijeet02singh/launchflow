#!/usr/bin/env node
import { Command } from "commander";
import {
  LAUNCHFLOW_VERSION,
  LaunchFlowError,
  type CliExecutionContext,
  type CommandExecutionResult,
  type ConsolidatedProjectOrchestrationPlan,
  type MongoTransportDriver,
  type SetupProviderAdapter
} from "@launchflow/core";
import { createLogger, type LoggerOptions } from "@launchflow/logger";
import type { ExecutionSession, PromptAdapter } from "@launchflow/setup-engine";
import { executeAnalyzeCommand } from "./commands/analyze.js";
import {
  executeApplyCommand,
  executeOrchestratedApplyCommand,
  planRequiresMongoVerification,
  renderOrchestrationResultToLogger,
  createDefaultCliAdapters,
  projectSafeVerificationResult,
  projectSafeOrchestrationResult,
  projectSafeJournalDetails,
  resolveSafeVerificationErrorMessage,
  sanitizeErrorText,
  SAFE_VERIFICATION_ERROR_MESSAGES,
  VALID_CONNECTIVITY_STATES
} from "./commands/apply.js";
import { executeDoctorCommand } from "./commands/doctor.js";
import { executeHistoryCommand } from "./commands/history.js";
import { executeInitCommand } from "./commands/init.js";
import {
  executePlanCommand,
  executeReleaseCommand,
  executeRunCommand,
  executeStatusCommand,
  executeUnlockCommand
} from "./commands/lifecycle-commands.js";
import { executePreviewCommand } from "./commands/preview.js";
import { executeRevertCommand } from "./commands/revert.js";
import { executeRollbackCommand } from "./commands/rollback.js";
import {
  executeVerifyCommand,
  type VerifyCommandOptions,
  type VerifyDatabaseCommandResult
} from "./commands/verify.js";

export {
  executeOrchestratedApplyCommand,
  planRequiresMongoVerification,
  renderOrchestrationResultToLogger,
  createDefaultCliAdapters,
  projectSafeVerificationResult,
  projectSafeOrchestrationResult,
  projectSafeJournalDetails,
  resolveSafeVerificationErrorMessage,
  sanitizeErrorText,
  SAFE_VERIFICATION_ERROR_MESSAGES,
  VALID_CONNECTIVITY_STATES,
  executeVerifyCommand,
  type VerifyCommandOptions,
  type VerifyDatabaseCommandResult
};

export interface CliRunOptions {
  readonly cwd?: string;
  readonly stateDir?: string;
  readonly writer?: LoggerOptions["writer"];
  readonly promptAdapter?: PromptAdapter;
  readonly orchestrationPlan?: ConsolidatedProjectOrchestrationPlan;
  readonly adapters?: Record<string, SetupProviderAdapter>;
  readonly session?: ExecutionSession;
  readonly mongoTransportDriver?: MongoTransportDriver;
  readonly mongoTransportDriverFactory?: () => MongoTransportDriver;
  readonly simulateMissingDriver?: boolean;
  readonly mongoVerificationDeadlineMs?: number;
  readonly signal?: AbortSignal;
}

export interface CliRunOutcome {
  readonly exitCode: number;
  readonly result?: CommandExecutionResult;
  readonly stdout: string;
  readonly stderr: string;
}

interface GlobalCliFlags {
  cwd?: string;
  stateDir?: string;
  localState?: boolean;
  dryRun?: boolean;
  verbose?: boolean;
  json?: boolean;
}

interface InitAndPreviewCliFlags {
  target?: string;
  nonInteractive?: boolean;
  webProvider?: string;
  androidProvider?: string;
  branch?: string;
  approve?: boolean;
  orchestrated?: boolean;
}

export function createCliProgram(options: CliRunOptions = {}): {
  program: Command;
  getLastResult: () => CommandExecutionResult | undefined;
} {
  let lastResult: CommandExecutionResult | undefined;

  const defaultWriter: NonNullable<LoggerOptions["writer"]> = options.writer ?? {
    stdout: (text: string) => process.stdout.write(`${text}\n`),
    stderr: (text: string) => process.stderr.write(`${text}\n`)
  };

  const program = new Command();

  program
    .name("launchflow")
    .description(
      "LaunchFlow — Modular automation, zero-to-one deployment setup, and release management engine"
    )
    .version(LAUNCHFLOW_VERSION, "-v, --version", "Display LaunchFlow CLI version")
    .option("--cwd <path>", "Working directory for LaunchFlow execution")
    .option("--state-dir <path>", "Custom user-level state directory for snapshots and audit history")
    .option("--local-state", "Explicitly store state in <project>/.launchflow instead of user-level state directory", false)
    .option("--dry-run", "Simulate execution and preview plans without modifying anything", false)
    .option("--verbose", "Enable verbose diagnostic logging", false)
    .option("--json", "Format command output as structured JSON", false)
    .option("--no-color", "Disable colored terminal output", false);

  const resolveContextAndLogger = () => {
    const opts = program.opts<GlobalCliFlags & { noColor?: boolean }>();
    const context: CliExecutionContext = {
      cwd: opts.cwd ?? options.cwd ?? process.cwd(),
      dryRun: Boolean(opts.dryRun),
      verbose: Boolean(opts.verbose),
      json: Boolean(opts.json)
    };
    const logger = createLogger({
      verbose: context.verbose,
      json: context.json,
      writer: defaultWriter
    });
    const resolvedStateDir = opts.stateDir ?? options.stateDir;
    const localState = Boolean(opts.localState);
    return { context, logger, resolvedStateDir, localState };
  };

  program
    .command("analyze [dir]")
    .description("Perform a read-only analysis of the project structure, frameworks, Git status, and deployment readiness")
    .option("--no-color", "Disable colored terminal output", false)
    .option("--verbose", "Show detailed detection evidence and rationale", false)
    .action((dir: string | undefined, cmdFlags: { noColor?: boolean; verbose?: boolean }) => {
      const { context, logger } = resolveContextAndLogger();
      lastResult = executeAnalyzeCommand(
        context,
        logger,
        (jsonText) => {
          defaultWriter.stdout(jsonText);
        },
        {
          targetDir: dir,
          noColor: Boolean(cmdFlags.noColor),
          verbose: Boolean(cmdFlags.verbose || context.verbose)
        }
      );
    });

  program
    .command("report [dir]")
    .description("Display the project's canonical infrastructure and readiness report")
    .option("--no-color", "Disable colored terminal output", false)
    .option("--verbose", "Show detailed detection evidence and rationale", false)
    .action((dir: string | undefined, cmdFlags: { noColor?: boolean; verbose?: boolean }) => {
      const { context, logger } = resolveContextAndLogger();
      lastResult = executeAnalyzeCommand(
        context,
        logger,
        (jsonText) => {
          defaultWriter.stdout(jsonText);
        },
        {
          targetDir: dir,
          noColor: Boolean(cmdFlags.noColor),
          verbose: Boolean(cmdFlags.verbose || context.verbose)
        }
      );
    });

  program
    .command("init")
    .description("Analyze current project and generate a read-only setup plan interactively")
    .argument("[target]", "Optional target workflow to initialize: 'web', 'android', or 'both'")
    .option("--non-interactive", "Run without interactive terminal prompts (fails if required options are ambiguous)")
    .option("--web-provider <provider>", "Explicit web deployment provider (vercel, netlify, railway, render, custom-github-actions)")
    .option("--android-provider <provider>", "Explicit Android release provider (eas)")
    .option("--branch <branch>", "Explicit deployment branch for Web pipeline")
    .action(async (target: string | undefined, cmdFlags: InitAndPreviewCliFlags) => {
      const { context, logger } = resolveContextAndLogger();
      lastResult = await executeInitCommand(
        target,
        context,
        logger,
        {
          ...(cmdFlags.nonInteractive !== undefined ? { nonInteractive: cmdFlags.nonInteractive } : {}),
          ...(cmdFlags.webProvider !== undefined ? { webProvider: cmdFlags.webProvider } : {}),
          ...(cmdFlags.androidProvider !== undefined ? { androidProvider: cmdFlags.androidProvider } : {}),
          ...(cmdFlags.branch !== undefined ? { branch: cmdFlags.branch } : {}),
          ...(options.promptAdapter !== undefined ? { promptAdapter: options.promptAdapter } : {})
        },
        (jsonText) => {
          defaultWriter.stdout(jsonText);
        }
      );
    });

  program
    .command("plan")
    .description("Generate and display a read-only, deterministic DAG execution plan (no steps are executed)")
    .argument("[target]", "Optional pipeline target: 'web', 'android', or 'both'")
    .action((target: string | undefined) => {
      const { context, logger } = resolveContextAndLogger();
      lastResult = executePlanCommand(target, context, logger, (jsonText) => {
        defaultWriter.stdout(jsonText);
      });
    });

  program
    .command("run")
    .description("Execute configured validation, build, and deployment workflows")
    .argument("[target]", "Optional pipeline target: 'web', 'android', or 'both'")
    .option("--approve-process", "Grant explicit local-process approval to spawn child processes")
    .option("--resume [runId]", "Resume an interrupted workflow run from its latest durable checkpoint")
    .option("--allow-conditional", "Explicitly approve rerunning conditionally-idempotent steps during recovery")
    .option("--target-env <env>", "Target deployment environment: 'preview' or 'production' (default: 'preview')")
    .option("--production, --prod", "Shortcut to target production deployment environment")
    .option("--approval-token <token>", "Explicit deployment approval token (JSON string or file path)")
    .option("--approve-deploy", "Grant explicit approval for web deployment")
    .option("--reconcile-attach <deploymentId>", "Reconcile active deployment intent by attaching verified remote Vercel deployment ID")
    .option("--reconcile-abort", "Abort active deployment intent after verifying remote absence on Vercel")
    .option("--force-abandon-intent", "Force abandon unresolved deployment intent (requires --confirm-dangerous-abandon)")
    .option("--confirm-dangerous-abandon", "Confirm dangerous abandon of unresolved deployment intent")
    .action(
      async (
        target: string | undefined,
        cmdFlags: {
          approveProcess?: boolean;
          resume?: boolean | string;
          allowConditional?: boolean;
          targetEnv?: string;
          production?: boolean;
          prod?: boolean;
          approvalToken?: string;
          approveDeploy?: boolean;
          reconcileAttach?: string;
          reconcileAbort?: boolean;
          forceAbandonIntent?: boolean;
          confirmDangerousAbandon?: boolean;
        }
      ) => {
        const { context, logger, resolvedStateDir, localState } = resolveContextAndLogger();
        const effectiveTargetEnv =
          cmdFlags.production || cmdFlags.prod ? "production" : (cmdFlags.targetEnv ?? "preview");

        lastResult = await executeRunCommand(
          target,
          context,
          logger,
          {
            ...(cmdFlags.approveProcess !== undefined
              ? { approveProcess: cmdFlags.approveProcess }
              : {}),
            ...(cmdFlags.resume !== undefined ? { resume: cmdFlags.resume } : {}),
            ...(cmdFlags.allowConditional !== undefined
              ? { allowConditional: cmdFlags.allowConditional }
              : {}),
            targetEnv: effectiveTargetEnv,
            ...(cmdFlags.approvalToken !== undefined
              ? { approvalToken: cmdFlags.approvalToken }
              : {}),
            ...(cmdFlags.approveDeploy !== undefined
              ? { approveDeploy: cmdFlags.approveDeploy }
              : {}),
            ...(cmdFlags.reconcileAttach !== undefined
              ? { reconcileAttach: cmdFlags.reconcileAttach }
              : {}),
            ...(cmdFlags.reconcileAbort !== undefined
              ? { reconcileAbort: cmdFlags.reconcileAbort }
              : {}),
            ...(cmdFlags.forceAbandonIntent !== undefined
              ? { forceAbandonIntent: cmdFlags.forceAbandonIntent }
              : {}),
            ...(cmdFlags.confirmDangerousAbandon !== undefined
              ? { confirmDangerousAbandon: cmdFlags.confirmDangerousAbandon }
              : {}),
            ...(resolvedStateDir !== undefined ? { stateRootDir: resolvedStateDir } : {}),
            useProjectLocalState: localState
          },
          (jsonText) => {
            defaultWriter.stdout(jsonText);
          }
        );
      }
    );

  program
    .command("rollback")
    .description("Roll back a web deployment by restoring an alias to a previous deployment")
    .argument("[target]", "Target pipeline to roll back (default: 'web')")
    .option("--target-deployment <deploymentId>", "Target Vercel deployment ID to restore")
    .option("--approval-token <token>", "Rollback approval token (JSON string or file path)")
    .option("--approve", "Grant explicit single-use approval for rollback")
    .action(
      async (
        target: string | undefined,
        cmdFlags: {
          targetDeployment?: string;
          approvalToken?: string;
          approve?: boolean;
        }
      ) => {
        const { context, logger, resolvedStateDir, localState } = resolveContextAndLogger();
        lastResult = await executeRollbackCommand(
          target,
          context,
          logger,
          {
            ...(cmdFlags.targetDeployment !== undefined
              ? { targetDeployment: cmdFlags.targetDeployment }
              : {}),
            ...(cmdFlags.approvalToken !== undefined
              ? { approvalToken: cmdFlags.approvalToken }
              : {}),
            ...(cmdFlags.approve !== undefined ? { approve: cmdFlags.approve } : {}),
            ...(resolvedStateDir !== undefined ? { stateRootDir: resolvedStateDir } : {}),
            useProjectLocalState: localState
          },
          (jsonText) => {
            defaultWriter.stdout(jsonText);
          }
        );
      }
    );

  program
    .command("verify [target]")
    .description("Inspect persisted database verification records in read-only mode")
    .option("--service <serviceId>", "Filter records by service ID")
    .option("--env <targetEnvironment>", "Filter records by target environment")
    .action(
      (
        target: string | undefined,
        cmdFlags: { service?: string; env?: string }
      ) => {
        const { context, logger, resolvedStateDir } = resolveContextAndLogger();
        lastResult = executeVerifyCommand(
          target,
          context,
          logger,
          {
            ...(cmdFlags.service !== undefined ? { service: cmdFlags.service } : {}),
            ...(cmdFlags.env !== undefined ? { env: cmdFlags.env } : {}),
            ...(resolvedStateDir !== undefined ? { stateDir: resolvedStateDir } : {})
          },
          (jsonText) => {
            defaultWriter.stdout(jsonText);
          }
        );
      }
    );

  program
    .command("unlock")
    .description("Safely inspect or release a pipeline or database lock")
    .argument("<target>", "Target to inspect or unlock: 'web', 'android', or 'database'")
    .option(
      "--force-incomplete",
      "Force removal of an incomplete/corrupted lock directory after confirming no processes are active"
    )
    .option("-y, --yes", "Confirm unlock in non-interactive CI environments without a TTY prompt")
    .action((target: string, cmdFlags: { forceIncomplete?: boolean; yes?: boolean }) => {
      const { context, logger, resolvedStateDir } = resolveContextAndLogger();
      lastResult = executeUnlockCommand(
        target,
        context,
        logger,
        {
          ...(cmdFlags.forceIncomplete !== undefined
            ? { forceIncomplete: cmdFlags.forceIncomplete }
            : {}),
          ...(cmdFlags.yes !== undefined ? { yes: cmdFlags.yes } : {}),
          ...(resolvedStateDir !== undefined ? { stateDir: resolvedStateDir } : {})
        },
        (jsonText) => {
          defaultWriter.stdout(jsonText);
        }
      );
    });

  program
    .command("release [target]")
    .description("Execute an explicit semantic versioned release and Android production APK workflow")
    .option("--bump <type>", "SemVer bump type: patch, minor, or major")
    .option("--profile <profile>", "EAS build profile override")
    .option("--approve", "Issue and authorize a ReleaseApprovalToken for this release plan", false)
    .option("--reconcile", "Reconcile an interrupted active Android release intent", false)
    .action(
      async (
        target: string | undefined,
        cmdOpts: { bump?: string; profile?: string; approve?: boolean; reconcile?: boolean }
      ) => {
        const { context, logger, resolvedStateDir, localState } = resolveContextAndLogger();
        lastResult = await executeReleaseCommand(
          target,
          cmdOpts,
          context,
          logger,
          {
            ...(resolvedStateDir !== undefined ? { stateRootDir: resolvedStateDir } : {}),
            useProjectLocalState: localState
          },
          (jsonText) => {
            defaultWriter.stdout(jsonText);
          }
        );
      }
    );

  program
    .command("preview")
    .description("Preview proposed file changes and unified diffs in 100% read-only mode")
    .option("--target <target>", "Target pipeline to preview: 'web', 'android', or 'both'")
    .option("--web-provider <provider>", "Explicit web deployment provider")
    .option("--android-provider <provider>", "Explicit Android release provider (eas)")
    .option("--branch <branch>", "Explicit deployment branch for Web pipeline")
    .option("--non-interactive", "Run without interactive prompts")
    .action(async (cmdFlags: InitAndPreviewCliFlags) => {
      const { context, logger } = resolveContextAndLogger();
      lastResult = await executePreviewCommand(
        context,
        logger,
        {
          ...(cmdFlags.target !== undefined ? { target: cmdFlags.target } : {}),
          ...(cmdFlags.webProvider !== undefined ? { webProvider: cmdFlags.webProvider } : {}),
          ...(cmdFlags.androidProvider !== undefined ? { androidProvider: cmdFlags.androidProvider } : {}),
          ...(cmdFlags.branch !== undefined ? { branch: cmdFlags.branch } : {}),
          ...(cmdFlags.nonInteractive !== undefined ? { nonInteractive: cmdFlags.nonInteractive } : {}),
          ...(options.promptAdapter !== undefined ? { promptAdapter: options.promptAdapter } : {})
        },
        (jsonText) => {
          defaultWriter.stdout(jsonText);
        }
      );
    });

  program
    .command("apply")
    .description("Preview diffs, request explicit local-write approval, and atomically apply configuration changes")
    .option("--target <target>", "Target pipeline to apply: 'web', 'android', or 'both'")
    .option("--web-provider <provider>", "Explicit web deployment provider")
    .option("--android-provider <provider>", "Explicit Android release provider (eas)")
    .option("--branch <branch>", "Explicit deployment branch for Web pipeline")
    .option("--non-interactive", "Run without interactive prompts (requires --approve)")
    .option("--approve", "Grant explicit single-use local-write approval for the previewed plan")
    .option("--orchestrated", "Apply multi-service cross-provider orchestration plan", false)
    .action(async (cmdFlags: InitAndPreviewCliFlags) => {
      const { context, logger, resolvedStateDir, localState } = resolveContextAndLogger();
      lastResult = await executeApplyCommand(
        context,
        logger,
        {
          ...(cmdFlags.target !== undefined ? { target: cmdFlags.target } : {}),
          ...(cmdFlags.webProvider !== undefined ? { webProvider: cmdFlags.webProvider } : {}),
          ...(cmdFlags.androidProvider !== undefined ? { androidProvider: cmdFlags.androidProvider } : {}),
          ...(cmdFlags.branch !== undefined ? { branch: cmdFlags.branch } : {}),
          ...(cmdFlags.nonInteractive !== undefined ? { nonInteractive: cmdFlags.nonInteractive } : {}),
          ...(cmdFlags.approve !== undefined ? { approve: cmdFlags.approve } : {}),
          orchestrated: Boolean(cmdFlags.orchestrated),
          ...(options.orchestrationPlan !== undefined ? { orchestrationPlan: options.orchestrationPlan } : {}),
          ...(options.adapters !== undefined ? { adapters: options.adapters } : {}),
          ...(options.session !== undefined ? { session: options.session } : {}),
          ...(options.mongoTransportDriver !== undefined ? { mongoTransportDriver: options.mongoTransportDriver } : {}),
          ...(options.mongoTransportDriverFactory !== undefined ? { mongoTransportDriverFactory: options.mongoTransportDriverFactory } : {}),
          ...(options.simulateMissingDriver !== undefined ? { simulateMissingDriver: options.simulateMissingDriver } : {}),
          ...(options.mongoVerificationDeadlineMs !== undefined ? { mongoVerificationDeadlineMs: options.mongoVerificationDeadlineMs } : {}),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
          ...(resolvedStateDir !== undefined ? { stateDir: resolvedStateDir } : {}),
          localState,
          ...(options.promptAdapter !== undefined ? { promptAdapter: options.promptAdapter } : {})
        },
        (jsonText) => {
          defaultWriter.stdout(jsonText);
        }
      );
    });

  program
    .command("revert")
    .description("Safely revert configuration changes to a verified immutable snapshot after conflict checks")
    .argument("[snapshotId]", "Optional snapshot ID to revert (defaults to latest snapshot)")
    .option("--non-interactive", "Run without interactive prompts (requires --approve)")
    .option("--approve", "Grant explicit single-use local-write approval for reverting the snapshot")
    .action(async (snapshotId: string | undefined, cmdFlags: { nonInteractive?: boolean; approve?: boolean }) => {
      const { context, logger, resolvedStateDir, localState } = resolveContextAndLogger();
      lastResult = await executeRevertCommand(
        snapshotId,
        context,
        logger,
        {
          ...(cmdFlags.nonInteractive !== undefined ? { nonInteractive: cmdFlags.nonInteractive } : {}),
          ...(cmdFlags.approve !== undefined ? { approve: cmdFlags.approve } : {}),
          ...(resolvedStateDir !== undefined ? { stateDir: resolvedStateDir } : {}),
          localState,
          ...(options.promptAdapter !== undefined ? { promptAdapter: options.promptAdapter } : {})
        },
        (jsonText) => {
          defaultWriter.stdout(jsonText);
        }
      );
    });

  program
    .command("status")
    .description("Show current project configuration, active workflows, and snapshot status")
    .action(() => {
      const { context, logger, resolvedStateDir, localState } = resolveContextAndLogger();
      lastResult = executeStatusCommand(
        context,
        logger,
        {
          ...(resolvedStateDir !== undefined ? { stateRootDir: resolvedStateDir } : {}),
          useProjectLocalState: localState
        },
        (jsonText) => {
          defaultWriter.stdout(jsonText);
        }
      );
    });

  program
    .command("history")
    .description("Display append-only audit history of applied and reverted configuration snapshots")
    .action(() => {
      const { context, logger, resolvedStateDir, localState } = resolveContextAndLogger();
      lastResult = executeHistoryCommand(
        context,
        logger,
        {
          ...(resolvedStateDir !== undefined ? { stateRootDir: resolvedStateDir } : {}),
          useProjectLocalState: localState
        },
        (jsonText) => {
          defaultWriter.stdout(jsonText);
        }
      );
    });

  program
    .command("doctor")
    .description("Run environment, Git, filesystem, and project readiness diagnostics")
    .action(() => {
      const { context, logger } = resolveContextAndLogger();
      lastResult = executeDoctorCommand(context.cwd, logger);
    });

  return {
    program,
    getLastResult: () => lastResult
  };
}

/**
 * Programmatic runner for executing CLI commands in tests or subprocesses.
 */
export async function runCli(
  argv: readonly string[],
  options: CliRunOptions = {}
): Promise<CliRunOutcome> {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];

  const writer = options.writer ?? {
    stdout: (text: string) => stdoutChunks.push(text),
    stderr: (text: string) => stderrChunks.push(text)
  };

  const { program, getLastResult } = createCliProgram({
    ...options,
    writer
  });

  program.exitOverride();
  program.configureOutput({
    writeOut: (str) => writer.stdout(str.replace(/\n$/, "")),
    writeErr: (str) => writer.stderr(str.replace(/\n$/, ""))
  });

  try {
    await program.parseAsync(["node", "launchflow", ...argv]);
    const result = getLastResult();
    const exitCode = result && !result.success ? 1 : 0;
    return {
      exitCode,
      ...(result ? { result } : {}),
      stdout: stdoutChunks.join("\n"),
      stderr: stderrChunks.join("\n")
    };
  } catch (err: unknown) {
    if (
      err !== null &&
      typeof err === "object" &&
      "code" in err &&
      (err.code === "commander.helpDisplayed" || err.code === "commander.version")
    ) {
      return {
        exitCode: 0,
        stdout: stdoutChunks.join("\n"),
        stderr: stderrChunks.join("\n")
      };
    }

    if (err instanceof LaunchFlowError) {
      writer.stderr(`[ERROR] (${err.code}) ${err.message}`);
      if (err.actionableHint) {
        writer.stderr(`[HINT]  ${err.actionableHint}`);
      }
      return {
        exitCode: 1,
        stdout: stdoutChunks.join("\n"),
        stderr: stderrChunks.join("\n")
      };
    }

    const message = err instanceof Error ? err.message : String(err);
    writer.stderr(`[ERROR] ${message}`);
    return {
      exitCode: 1,
      stdout: stdoutChunks.join("\n"),
      stderr: stderrChunks.join("\n")
    };
  }
}

const isDirectExecution =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith("index.js") || process.argv[1].endsWith("index.ts"));

if (isDirectExecution) {
  runCli(process.argv.slice(2), {
    writer: {
      stdout: (text: string) => process.stdout.write(`${text}\n`),
      stderr: (text: string) => process.stderr.write(`${text}\n`)
    }
  }).then((outcome) => {
    process.exitCode = outcome.exitCode;
  });
}
