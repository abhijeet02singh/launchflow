import crypto from "node:crypto";
import {
  LaunchFlowError,
  type ProcessApprovalToken,
  type ProcessCommandFingerprint,
  type WorkflowStepDefinition
} from "@launchflow/core";
import { compareCodePoints } from "./step-contracts.js";
import { resolveExecutablePath } from "./executable-resolver.js";

const consumedProcessTokenIds = new Set<string>();

/**
 * Computes deterministic SHA-256 fingerprint for child-process execution.
 */
export function computeProcessCommandFingerprint(
  fingerprint: ProcessCommandFingerprint
): string {
  const canonical = JSON.stringify({
    schemaVersion: "1.0",
    stepId: fingerprint.stepId,
    pipelineId: fingerprint.pipelineId,
    resolvedExecutable: fingerprint.resolvedExecutable.replace(/\\/g, "/"),
    args: fingerprint.args,
    canonicalWorkingDirectory: fingerprint.canonicalWorkingDirectory.replace(/\\/g, "/"),
    requiredEnvVarNames: [...fingerprint.requiredEnvVarNames].sort(compareCodePoints),
    inspectedScriptDefinition: fingerprint.inspectedScriptDefinition ?? null
  });
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Issues a single-use ProcessApprovalToken scoped to a specific process command fingerprint.
 */
export function issueProcessApprovalToken(
  fingerprint: ProcessCommandFingerprint,
  canonicalProjectRoot: string
): ProcessApprovalToken {
  const processFingerprintHash = computeProcessCommandFingerprint(fingerprint);
  return {
    schemaVersion: "1.0",
    tokenId: crypto.randomUUID(),
    permissionLevel: "local-process",
    canonicalProjectRoot,
    processFingerprintHash,
    issuedAt: new Date().toISOString()
  };
}

/**
 * Validates a ProcessApprovalToken against the current process fingerprint and project root.
 */
export function verifyProcessApprovalToken(
  token: ProcessApprovalToken | undefined | null,
  fingerprint: ProcessCommandFingerprint,
  canonicalProjectRoot: string
): asserts token is ProcessApprovalToken {
  if (!token) {
    throw new LaunchFlowError(
      `Explicit approval is required before spawning child process for step "${fingerprint.stepId}".`,
      "PROCESS_EXECUTION_APPROVAL_REQUIRED",
      "Pass --approve-process or grant interactive process execution approval."
    );
  }

  if (token.schemaVersion !== "1.0" || !token.tokenId) {
    throw new LaunchFlowError(
      "Malformed process approval token schemaVersion or tokenId.",
      "PROCESS_APPROVAL_INVALIDATED"
    );
  }

  if (consumedProcessTokenIds.has(token.tokenId)) {
    throw new LaunchFlowError(
      `Process approval token "${token.tokenId}" has already been consumed. Process approval tokens are strictly single-use.`,
      "PROCESS_APPROVAL_ALREADY_CONSUMED",
      "Request a fresh approval token."
    );
  }

  if (token.permissionLevel !== "local-process") {
    throw new LaunchFlowError(
      `Invalid permission level "${token.permissionLevel}" on process approval token.`,
      "PROCESS_APPROVAL_INVALIDATED"
    );
  }

  if (token.canonicalProjectRoot !== canonicalProjectRoot) {
    throw new LaunchFlowError(
      `Process approval token project root ("${token.canonicalProjectRoot}") does not match target root ("${canonicalProjectRoot}").`,
      "PROCESS_APPROVAL_INVALIDATED"
    );
  }

  const expectedHash = computeProcessCommandFingerprint(fingerprint);
  if (token.processFingerprintHash !== expectedHash) {
    throw new LaunchFlowError(
      `Process approval token fingerprint mismatch for step "${fingerprint.stepId}". The command executable, arguments, directory, or environment changed after approval was granted.`,
      "PROCESS_APPROVAL_INVALIDATED",
      "Review the updated command and approve process execution again."
    );
  }
}

/**
 * Enforces that a process execution is authorized via explicit approval token,
 * CLI flag allowProcessExecution, or dry-run.
 */
export function assertProcessExecutionApproved(
  step: WorkflowStepDefinition,
  fingerprint: ProcessCommandFingerprint,
  context: {
    readonly dryRun: boolean;
    readonly allowProcessExecution?: boolean;
    readonly processApprovalToken?: ProcessApprovalToken | null;
    readonly canonicalProjectRoot: string;
  }
): void {
  if (context.dryRun) {
    return; // Dry run is authorized to simulate
  }

  if (context.allowProcessExecution) {
    // --approve-process does not grant blanket approval to arbitrary binaries.
    // The executable must be in the approved whitelist and bound to the project root.
    if (step.commandSpec) {
      resolveExecutablePath(step.commandSpec.executable, {
        canonicalProjectRoot: context.canonicalProjectRoot
      });
    }
    return; // Authorized via explicit CLI flag (--approve-process) for this validated step
  }

  if (context.processApprovalToken) {
    verifyProcessApprovalToken(
      context.processApprovalToken,
      fingerprint,
      context.canonicalProjectRoot
    );
    consumedProcessTokenIds.add(context.processApprovalToken.tokenId);
    return;
  }

  throw new LaunchFlowError(
    `Child process execution blocked for step "${step.stepId}" (${fingerprint.resolvedExecutable} ${fingerprint.args.join(" ")}). Existing local-write permission does not authorize process execution.`,
    "PROCESS_EXECUTION_APPROVAL_REQUIRED",
    "Approve process execution interactively or pass `--approve-process`."
  );
}

