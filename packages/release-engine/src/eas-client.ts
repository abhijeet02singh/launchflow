import { LaunchFlowError } from "@launchflow/core";
import type { PreTriggerReleaseIntent } from "./release-store.js";

export type EasBuildStatus = "finished" | "errored" | "canceled" | "in-progress" | "in-queue";

export interface EasBuildResult {
  readonly buildId: string;
  readonly projectId?: string | undefined;
  readonly status: EasBuildStatus;
  readonly platform: "android";
  readonly profile: string;
  readonly artifactUrl?: string | undefined;
  readonly appVersion?: string | undefined;
  readonly appBuildVersion?: string | undefined;
  readonly createdAt: string;
  readonly completedAt?: string | undefined;
}

export interface EasRunnerTransport {
  runEasJson(args: readonly string[], env?: NodeJS.ProcessEnv): Promise<string>;
}

/**
 * Parses JSON output from `eas build --json`, `eas build:view --json`, or `eas build:list --json`.
 */
export function parseEasBuildJsonOutput(stdout: string): EasBuildResult[] {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new LaunchFlowError("EAS CLI returned empty JSON output.", "EAS_OUTPUT_INVALID");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err: unknown) {
    throw new LaunchFlowError(
      `Failed to parse EAS JSON output: ${err instanceof Error ? err.message : String(err)}`,
      "EAS_OUTPUT_INVALID"
    );
  }

  const items = Array.isArray(parsed) ? parsed : [parsed];
  return items.map((raw) => {
    const obj = raw as Record<string, unknown>;
    const id = String(obj["id"] ?? "");
    const statusRaw = String(obj["status"] ?? "").toLowerCase();
    const platformRaw = String(obj["platform"] ?? "android").toLowerCase();
    if (!id || platformRaw !== "android") {
      throw new LaunchFlowError(
        `Invalid EAS build record (id="${id}", platform="${platformRaw}").`,
        "EAS_OUTPUT_INVALID"
      );
    }

    const validStatuses: ReadonlySet<string> = new Set([
      "finished",
      "errored",
      "canceled",
      "in-progress",
      "in-queue"
    ]);
    const status: EasBuildStatus = validStatuses.has(statusRaw)
      ? (statusRaw as EasBuildStatus)
      : "errored";

    const artifacts = obj["artifacts"] as Record<string, unknown> | undefined;
    const artifactUrl =
      typeof artifacts?.["buildUrl"] === "string"
        ? artifacts["buildUrl"]
        : typeof artifacts?.["applicationArchiveUrl"] === "string"
          ? artifacts["applicationArchiveUrl"]
          : undefined;

    const project = obj["project"] as Record<string, unknown> | undefined;
    const projectId =
      typeof obj["projectId"] === "string"
        ? obj["projectId"]
        : typeof project?.["id"] === "string"
          ? project["id"]
          : undefined;

    return {
      buildId: id,
      projectId,
      status,
      platform: "android",
      profile: String(obj["buildProfile"] ?? obj["profile"] ?? ""),
      artifactUrl,
      appVersion: typeof obj["appVersion"] === "string" ? obj["appVersion"] : undefined,
      appBuildVersion:
        obj["appBuildVersion"] !== undefined ? String(obj["appBuildVersion"]) : undefined,
      createdAt: String(obj["createdAt"] ?? new Date().toISOString()),
      completedAt: typeof obj["completedAt"] === "string" ? obj["completedAt"] : undefined
    };
  });
}

export type EasReconciliationOutcome =
  | { readonly status: "matched"; readonly build: EasBuildResult }
  | {
      readonly status: "RECONCILIATION_REQUIRED";
      readonly reason: string;
      readonly candidates: readonly EasBuildResult[];
    };

/**
 * Reconciles an ambiguous or interrupted EAS build dispatch without ever auto-dispatching a second build.
 * Matches against: easProjectId, platform=android, buildProfile, versionName, versionCode,
 * intent timestamp, and existingBuildId (when available).
 */
export async function reconcileEasBuildDispatch(
  intent: PreTriggerReleaseIntent,
  transport: EasRunnerTransport,
  env?: NodeJS.ProcessEnv
): Promise<EasReconciliationOutcome> {
  if (intent.easBuildId) {
    const viewOut = await transport.runEasJson(["build:view", intent.easBuildId, "--json"], env);
    const parsed = parseEasBuildJsonOutput(viewOut);
    if (parsed.length === 1 && parsed[0]!.buildId === intent.easBuildId) {
      return { status: "matched", build: parsed[0]! };
    }
    return {
      status: "RECONCILIATION_REQUIRED",
      reason: `eas build:view ${intent.easBuildId} did not return a unique matching build.`,
      candidates: parsed
    };
  }

  const listOut = await transport.runEasJson(
    ["build:list", "--platform", "android", "--profile", intent.buildProfile, "--limit", "10", "--json"],
    env
  );
  const candidates = parseEasBuildJsonOutput(listOut);
  const intentMs = Date.parse(intent.createdAt);

  const matching = candidates.filter((b) => {
    if (b.platform !== "android") return false;
    if (b.profile && b.profile !== intent.buildProfile) return false;
    if (intent.easProjectId && b.projectId && b.projectId !== intent.easProjectId) return false;
    if (b.appVersion && b.appVersion !== intent.versionName) return false;
    if (b.appBuildVersion && b.appBuildVersion !== String(intent.versionCode)) return false;
    const createdMs = Date.parse(b.createdAt);
    if (!Number.isNaN(intentMs) && !Number.isNaN(createdMs) && createdMs < intentMs - 60_000) {
      return false;
    }
    return true;
  });

  if (matching.length === 1) {
    return { status: "matched", build: matching[0]! };
  }

  return {
    status: "RECONCILIATION_REQUIRED",
    reason:
      matching.length === 0
        ? "Zero matching EAS Android builds found after ambiguous dispatch; manual operator reconciliation required."
        : `Ambiguous EAS build reconciliation: ${matching.length} matching builds found.`,
    candidates: matching
  };
}

