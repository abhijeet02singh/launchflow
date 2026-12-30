import type {
  CliExecutionContext,
  CommandExecutionResult,
  SetupPlan
} from "@launchflow/core";
import type { Logger } from "@launchflow/logger";
import {
  runSetupWizard,
  type PromptAdapter
} from "@launchflow/setup-engine";

export interface InitCommandFlags {
  readonly nonInteractive?: boolean;
  readonly webProvider?: string;
  readonly androidProvider?: string;
  readonly branch?: string;
  readonly promptAdapter?: PromptAdapter;
}

export async function executeInitCommand(
  target: string | undefined,
  context: CliExecutionContext,
  logger: Logger,
  flags: InitCommandFlags = {},
  writeRawJson?: (jsonText: string) => void
): Promise<CommandExecutionResult<SetupPlan>> {
  const plan = await runSetupWizard({
    cwd: context.cwd,
    ...(target !== undefined ? { targetArg: target } : {}),
    ...(flags.nonInteractive !== undefined ? { nonInteractive: flags.nonInteractive } : {}),
    ...(flags.webProvider !== undefined ? { webProvider: flags.webProvider } : {}),
    ...(flags.androidProvider !== undefined ? { androidProvider: flags.androidProvider } : {}),
    ...(flags.branch !== undefined ? { deploymentBranch: flags.branch } : {}),
    ...(flags.promptAdapter !== undefined ? { promptAdapter: flags.promptAdapter } : {})
  });

  const commandName = target ? `init ${target}` : "init";

  if (context.json) {
    const serialized = JSON.stringify(plan, null, 2);
    if (writeRawJson) {
      writeRawJson(serialized);
    }
    return {
      success: plan.status !== "unsupported",
      command: commandName,
      summary: `Setup plan status: ${plan.status} (target: ${plan.selectedTarget ?? "none"}).`,
      permissionLevel: "read-only",
      implemented: true,
      phase: "Phase 3",
      data: plan
    };
  }

  logger.info(
    `LaunchFlow Interactive Setup Engine — ${plan.projectSummary.name} (${plan.projectSummary.primaryFramework})`
  );
  logger.divider();

  if (plan.status === "cancelled") {
    logger.warn("Setup was cancelled by the user. No configuration plan was finalized and no files were touched.");
    return {
      success: true,
      command: commandName,
      summary: "Setup cancelled safely by user.",
      permissionLevel: "read-only",
      implemented: true,
      phase: "Phase 3",
      data: plan
    };
  }

  if (plan.status === "unsupported") {
    logger.error(
      `Selected setup configuration is not supported for "${plan.projectSummary.name}":`
    );
    for (const reason of plan.unsupportedCapabilities) {
      logger.error(`  • ${reason}`);
    }
    logger.info("No files were created or modified.");
    return {
      success: false,
      command: commandName,
      summary: `Unsupported setup configuration: ${plan.unsupportedCapabilities.join("; ")}`,
      permissionLevel: "read-only",
      implemented: true,
      phase: "Phase 3",
      errors: plan.unsupportedCapabilities,
      data: plan
    };
  }

  logger.info(`Selected Target    : ${plan.selectedTarget}`);
  logger.info(`Setup Mode         : ${plan.mode}`);
  logger.info(`Plan Status        : ${plan.status.toUpperCase()}`);

  if (plan.webPipeline) {
    logger.divider();
    logger.info("Pipeline A — Website / Web Application Deployment (Independent Workflow):");
    logger.info(`  Provider          : ${plan.webPipeline.providerDisplayName} (${plan.webPipeline.provider})`);
    logger.info(`  Target Directory  : ${plan.webPipeline.targetDirectory}`);
    logger.info(`  Trigger Branch    : ${plan.webPipeline.deploymentBranch} (Never triggers Android builds)`);
    logger.info(`  Build Command     : ${plan.webPipeline.buildCommand ?? "static (no build step)"}`);
    logger.info(`  Output Directory  : ${plan.webPipeline.outputDirectory ?? "."}`);
    logger.info(`  Workflow File     : ${plan.webPipeline.workflowFile}`);
  }

  if (plan.androidPipeline) {
    logger.divider();
    logger.info("Pipeline B — Android Production APK Release (Independent Workflow):");
    logger.info(`  Provider          : ${plan.androidPipeline.providerDisplayName} (${plan.androidPipeline.provider})`);
    logger.info(`  Target Directory  : ${plan.androidPipeline.targetDirectory}`);
    logger.info(`  Trigger Mode      : Explicit Release Only (\`launchflow release\`)`);
    logger.info(`  EAS Profile       : ${plan.androidPipeline.buildProfile} (Artifact: ${plan.androidPipeline.artifactType.toUpperCase()})`);
    logger.info(`  Application ID    : ${plan.androidPipeline.applicationId ?? "missing (action required)"}`);
    logger.info(`  Version           : ${plan.androidPipeline.versionName ?? "missing"} (versionCode: ${plan.androidPipeline.versionCode ?? "auto/missing"})`);
    logger.info(`  Workflow File     : ${plan.androidPipeline.workflowFile}`);
  }

  logger.divider();
  logger.info(`Planned Configuration & Workflow Files (${plan.plannedFiles.length}):`);
  for (const file of plan.plannedFiles) {
    const badge = file.action === "keep-existing" ? "KEEP EXISTING" : "CREATE IN PHASE 4";
    logger.info(`  [${badge}] ${file.path} (${file.pipeline}) — ${file.purpose}`);
  }

  if (plan.prerequisites.length > 0) {
    logger.divider();
    logger.info("Prerequisites Checklist:");
    for (const prereq of plan.prerequisites) {
      if (prereq.status === "satisfied") {
        logger.success(`  [SATISFIED]       ${prereq.description}`);
      } else {
        logger.warn(`  [ACTION REQUIRED] ${prereq.description}`);
        if (prereq.remediation) {
          logger.info(`                    Remediation: ${prereq.remediation}`);
        }
      }
    }
  }

  if (plan.secretsChecklist.length > 0) {
    logger.divider();
    logger.info("Required Environment Variables & Secrets Checklist (Names Only — Never Enter Secrets Here):");
    for (const secret of plan.secretsChecklist) {
      logger.info(`  • ${secret.name} (${secret.pipeline} / ${secret.provider}): ${secret.description}`);
      logger.info(`    Where to set: ${secret.whereToConfigure}`);
    }
  }

  if (plan.warnings.length > 0) {
    logger.divider();
    logger.warn("Warnings:");
    for (const warning of plan.warnings) {
      logger.warn(`  • ${warning}`);
    }
  }

  logger.divider();
  logger.success(
    "Setup plan generated in read-only mode (Phase 3). Zero files were created, modified, or deleted."
  );

  return {
    success: true,
    command: commandName,
    summary: `Setup plan ready for target "${plan.selectedTarget}" (${plan.status}).`,
    permissionLevel: "read-only",
    implemented: true,
    phase: "Phase 3",
    data: plan
  };
}

