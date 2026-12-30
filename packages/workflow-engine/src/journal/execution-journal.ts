import fs from "node:fs";
import path from "node:path";
import {
  CrashRecoveryError,
  type CheckpointSavedJournalEvent,
  type JournalEvent,
  type JournalRecoveryReport,
  type PipelineId,
  type RunCompletedJournalEvent,
  type RunStartedJournalEvent,
  type StepCompletedJournalEvent,
  type StepStartedJournalEvent
} from "@launchflow/core";
import { StreamingSecretRedactor } from "@launchflow/executor";

export function resolveJournalsBaseDir(canonicalProjectRoot: string): string {
  return path.join(canonicalProjectRoot, ".launchflow", "journals");
}

export function resolvePipelineJournalDir(
  canonicalProjectRoot: string,
  pipelineId: PipelineId
): string {
  return path.join(resolveJournalsBaseDir(canonicalProjectRoot), pipelineId);
}

export function resolveJournalPath(
  canonicalProjectRoot: string,
  pipelineId: PipelineId,
  runId: string
): string {
  return path.join(resolvePipelineJournalDir(canonicalProjectRoot, pipelineId), `${runId}.jsonl`);
}

export interface ExecutionJournalOptions {
  readonly canonicalProjectRoot: string;
  readonly pipelineId: PipelineId;
  readonly runId: string;
  readonly customSecrets?: readonly string[] | undefined;
  readonly startingSequence?: number | undefined;
}

/**
 * Append-only, durable execution journal for workflow runs.
 * Every write is flushed and fsynced to disk immediately.
 * Text fields are passed through the StreamingSecretRedactor before persisting.
 */
export class ExecutionJournal {
  private readonly journalPath: string;
  private readonly customSecrets: readonly string[];
  private fd: number | null = null;
  private currentSeq: number;
  private isClosed = false;

  constructor(options: ExecutionJournalOptions) {
    this.journalPath = resolveJournalPath(
      options.canonicalProjectRoot,
      options.pipelineId,
      options.runId
    );
    this.customSecrets = options.customSecrets ?? [];
    this.currentSeq = (options.startingSequence ?? 1) - 1;

    const dir = path.dirname(this.journalPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    // Open in append mode
    this.fd = fs.openSync(this.journalPath, "a", 0o600);
  }

  private redactString(input: string | undefined): string | undefined {
    if (input === undefined) {
      return undefined;
    }
    const redactor = new StreamingSecretRedactor(this.customSecrets);
    return redactor.push(input) + redactor.flush();
  }

  private appendEvent<T extends JournalEvent>(eventData: Omit<T, "seq" | "timestamp">): T {
    if (this.isClosed || this.fd === null) {
      throw new Error(`Execution journal '${this.journalPath}' is closed.`);
    }

    this.currentSeq += 1;
    const nowIso = new Date().toISOString();

    const fullEvent = {
      seq: this.currentSeq,
      ...eventData,
      timestamp: nowIso
    } as unknown as T;

    const serializedLine = JSON.stringify(fullEvent) + "\n";
    fs.writeSync(this.fd, serializedLine, undefined, "utf8");
    fs.fsyncSync(this.fd);

    return fullEvent;
  }

  public get currentSequence(): number {
    return this.currentSeq;
  }

  public recordRunStarted(
    payload: Omit<RunStartedJournalEvent, "seq" | "type" | "timestamp">
  ): RunStartedJournalEvent {
    return this.appendEvent<RunStartedJournalEvent>({
      type: "run_started",
      ...payload
    });
  }

  public recordStepStarted(
    payload: Omit<StepStartedJournalEvent, "seq" | "type" | "timestamp">
  ): StepStartedJournalEvent {
    return this.appendEvent<StepStartedJournalEvent>({
      type: "step_started",
      ...payload
    });
  }

  public recordStepCompleted(
    payload: Omit<StepCompletedJournalEvent, "seq" | "type" | "timestamp">
  ): StepCompletedJournalEvent {
    const redactedPayload: Omit<StepCompletedJournalEvent, "seq" | "type" | "timestamp"> = {
      stepId: payload.stepId,
      status: payload.status,
      durationMs: payload.durationMs,
      attempts: payload.attempts,
      exitCode: payload.exitCode,
      ...(payload.stdoutSummary !== undefined
        ? { stdoutSummary: this.redactString(payload.stdoutSummary) }
        : {}),
      ...(payload.stderrSummary !== undefined
        ? { stderrSummary: this.redactString(payload.stderrSummary) }
        : {}),
      ...(payload.error !== undefined ? { error: this.redactString(payload.error) } : {})
    };

    return this.appendEvent<StepCompletedJournalEvent>({
      type: "step_completed",
      ...redactedPayload
    });
  }

  public recordCheckpointSaved(
    payload: Omit<CheckpointSavedJournalEvent, "seq" | "type" | "timestamp">
  ): CheckpointSavedJournalEvent {
    return this.appendEvent<CheckpointSavedJournalEvent>({
      type: "checkpoint_saved",
      ...payload
    });
  }

  public recordRunCompleted(
    payload: Omit<RunCompletedJournalEvent, "seq" | "type" | "timestamp">
  ): RunCompletedJournalEvent {
    return this.appendEvent<RunCompletedJournalEvent>({
      type: "run_completed",
      ...payload
    });
  }

  public close(): void {
    if (this.isClosed) {
      return;
    }
    this.isClosed = true;
    if (this.fd !== null) {
      try {
        fs.fsyncSync(this.fd);
      } catch {
        // ignore
      }
      try {
        fs.closeSync(this.fd);
      } catch {
        // ignore
      }
      this.fd = null;
    }
  }
}

/**
 * Reads and recovers an execution journal from disk.
 *
 * Handles crash consistency:
 * - Tolerates truncated or partial final lines (e.g. mid-write crash).
 * - Enforces monotonic sequence ordering without gaps.
 * - Discards malformed EOF record and reports whether truncation occurred.
 */
export function readExecutionJournal(journalFilePath: string): JournalRecoveryReport {
  if (!fs.existsSync(journalFilePath)) {
    return {
      totalRecords: 0,
      validEvents: [],
      highestSequence: 0,
      truncatedLineDiscarded: false,
      isClean: true
    };
  }

  const raw = fs.readFileSync(journalFilePath, "utf8");
  if (!raw.trim()) {
    return {
      totalRecords: 0,
      validEvents: [],
      highestSequence: 0,
      truncatedLineDiscarded: false,
      isClean: true
    };
  }

  const lines = raw.split("\n");
  const validEvents: JournalEvent[] = [];
  let truncatedLineDiscarded = false;
  let expectedSeq = 1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim().length === 0) {
      continue;
    }

    try {
      const parsed = JSON.parse(line) as JournalEvent;
      if (typeof parsed !== "object" || parsed === null) {
        throw new Error("Invalid event record format.");
      }

      if (parsed.seq !== expectedSeq) {
        throw new CrashRecoveryError(
          "JOURNAL_CORRUPTED",
          `Journal sequence mismatch at line ${i + 1}: expected seq ${expectedSeq}, got ${parsed.seq}.`,
          { expectedSeq, actualSeq: parsed.seq, lineIndex: i }
        );
      }

      validEvents.push(parsed);
      expectedSeq += 1;
    } catch (err: unknown) {
      // If this is the final line and it failed to parse, it's a partial / truncated write
      const isLastNonEmptyLine = i === lines.length - 1 || lines.slice(i + 1).every((l) => !l.trim());
      if (isLastNonEmptyLine) {
        truncatedLineDiscarded = true;
        break;
      }

      throw new CrashRecoveryError(
        "JOURNAL_CORRUPTED",
        `Fatal journal corruption at line ${i + 1}: ${String(err)}`,
        { lineIndex: i, rawLine: line.slice(0, 100) }
      );
    }
  }

  const highestSequence = validEvents.length > 0 ? validEvents[validEvents.length - 1]!.seq : 0;

  return {
    totalRecords: validEvents.length,
    validEvents,
    highestSequence,
    truncatedLineDiscarded,
    isClean: !truncatedLineDiscarded
  };
}
