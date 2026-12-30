import type {
  WorkflowExecutionReport,
  WorkflowExecutionStatus,
  WorkspaceExecutionPlanBundle,
  WorkspaceExecutionReport
} from "@launchflow/core";
import {
  executePipelinePlan,
  type PipelineExecutionContext
} from "./pipeline-runner.js";

export interface WorkspaceExecutionContext extends PipelineExecutionContext {
  readonly webWorkingDirectory?: string;
  readonly androidWorkingDirectory?: string;
}

/**
 * Executes a WorkspaceExecutionPlanBundle containing Web and/or Android execution plans.
 *
 * Enforces strict Web and Android pipeline isolation:
 * - Each pipeline executes against its own plan and configured working directory.
 * - One pipeline's failure or cancellation does not mutate the other pipeline's context.
 */
export async function executeWorkspacePlans(
  bundle: WorkspaceExecutionPlanBundle,
  context: WorkspaceExecutionContext
): Promise<WorkspaceExecutionReport> {
  const startedAt = new Date().toISOString();
  const startTimeMs = Date.now();

  let webReport: WorkflowExecutionReport | null = null;
  let androidReport: WorkflowExecutionReport | null = null;

  // Execute Web pipeline if requested
  if (bundle.selectedTarget === "web" || bundle.selectedTarget === "both") {
    if (bundle.webPlan) {
      const webContext: PipelineExecutionContext = {
        ...context,
        workingDirectory: context.webWorkingDirectory ?? context.workingDirectory
      };
      webReport = await executePipelinePlan(bundle.webPlan, webContext);
    }
  }

  // Execute Android pipeline if requested
  if (bundle.selectedTarget === "android" || bundle.selectedTarget === "both") {
    if (bundle.androidPlan) {
      const androidContext: PipelineExecutionContext = {
        ...context,
        workingDirectory: context.androidWorkingDirectory ?? context.workingDirectory
      };
      androidReport = await executePipelinePlan(bundle.androidPlan, androidContext);
    }
  }

  const completedAt = new Date().toISOString();
  const durationMs = Date.now() - startTimeMs;

  const activeReports = [webReport, androidReport].filter(
    (r): r is WorkflowExecutionReport => r !== null
  );

  let status: WorkflowExecutionStatus;
  if (activeReports.some((r) => r.status === "cancelled")) {
    status = "cancelled";
  } else if (activeReports.some((r) => r.status === "failure")) {
    status = "failure";
  } else if (context.dryRun) {
    status = "dry-run";
  } else {
    status = "success";
  }

  return {
    schemaVersion: "1.0",
    selectedTarget: bundle.selectedTarget,
    bundleHash: bundle.bundleHash,
    status,
    dryRun: context.dryRun,
    startedAt,
    completedAt,
    durationMs,
    webReport,
    androidReport
  };
}
