import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  CheckpointGeneration,
  PipelineId,
  RunIndexEntry,
  StepExecutionRecord,
  StepExecutionResult,
  WorkflowExecutionStatus
} from "@launchflow/core";
import { atomicReplaceExistingTarget } from "../locks/windows-adapter.js";

export function resolveCheckpointsBaseDir(canonicalProjectRoot: string): string {
  return path.join(canonicalProjectRoot, ".launchflow", "checkpoints");
}

export function resolvePipelineCheckpointsDir(
  canonicalProjectRoot: string,
  pipelineId: PipelineId
): string {
  return path.join(resolveCheckpointsBaseDir(canonicalProjectRoot), pipelineId);
}

export function resolveRunCheckpointsDir(
  canonicalProjectRoot: string,
  pipelineId: PipelineId,
  runId: string
): string {
  return path.join(resolvePipelineCheckpointsDir(canonicalProjectRoot, pipelineId), runId);
}

export function resolveRunIndexFilePath(
  canonicalProjectRoot: string,
  pipelineId: PipelineId
): string {
  return path.join(resolvePipelineCheckpointsDir(canonicalProjectRoot, pipelineId), "run-index.jsonl");
}

export function resolveAdvisoryLatestPath(
  canonicalProjectRoot: string,
  pipelineId: PipelineId
): string {
  return path.join(resolvePipelineCheckpointsDir(canonicalProjectRoot, pipelineId), "latest.json");
}

export function computeCheckpointIntegrityHash(payload: Record<string, unknown>): string {
  // Deterministic JSON stringification
  const keys = Object.keys(payload).sort();
  const sortedObj: Record<string, unknown> = {};
  for (const k of keys) {
    sortedObj[k] = payload[k];
  }
  const text = JSON.stringify(sortedObj);
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export interface SaveCheckpointOptions {
  readonly canonicalProjectRoot: string;
  readonly pipelineId: PipelineId;
  readonly runId: string;
  readonly generation: number;
  readonly lastAppliedJournalSequence: number;
  readonly status: WorkflowExecutionStatus | "in-progress";
  readonly planHash: string;
  readonly stepRecords: readonly StepExecutionRecord[];
  readonly stepResults: Readonly<Record<string, StepExecutionResult>>;
  readonly timestamp?: string | undefined;
}

export class CheckpointStore {
  /**
   * Appends an entry to the append-only run index for durable run discovery.
   */
  public static appendRunIndex(
    canonicalProjectRoot: string,
    entry: Omit<RunIndexEntry, "schemaVersion">
  ): void {
    const indexPath = resolveRunIndexFilePath(canonicalProjectRoot, entry.pipelineId);
    const dir = path.dirname(indexPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const fullEntry: RunIndexEntry = {
      schemaVersion: "1.0",
      ...entry
    };

    const line = JSON.stringify(fullEntry) + "\n";
    const fd = fs.openSync(indexPath, "a", 0o600);
    try {
      fs.writeSync(fd, line, undefined, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * Reads the durable run index for a pipeline, reconciling entries by runId
   * to provide the latest status for each discovered run in insertion order.
   */
  public static listIndexedRuns(
    canonicalProjectRoot: string,
    pipelineId: PipelineId
  ): readonly RunIndexEntry[] {
    const indexPath = resolveRunIndexFilePath(canonicalProjectRoot, pipelineId);
    if (!fs.existsSync(indexPath)) {
      return [];
    }

    const raw = fs.readFileSync(indexPath, "utf8");
    const lines = raw.split("\n");
    const byRunId = new Map<string, RunIndexEntry>();

    for (const line of lines) {
      if (!line.trim()) {
        continue;
      }
      try {
        const parsed = JSON.parse(line) as RunIndexEntry;
        if (parsed && parsed.runId && parsed.pipelineId === pipelineId) {
          byRunId.set(parsed.runId, parsed);
        }
      } catch {
        // tolerate truncated final line
      }
    }

    return Array.from(byRunId.values());
  }

  /**
   * Saves an immutable checkpoint generation file.
   * Never overwrites existing generations.
   */
  public static saveGeneration(options: SaveCheckpointOptions): CheckpointGeneration {
    const {
      canonicalProjectRoot,
      pipelineId,
      runId,
      generation,
      lastAppliedJournalSequence,
      status,
      planHash,
      stepRecords,
      stepResults,
      timestamp = new Date().toISOString()
    } = options;

    const runDir = resolveRunCheckpointsDir(canonicalProjectRoot, pipelineId, runId);
    if (!fs.existsSync(runDir)) {
      fs.mkdirSync(runDir, { recursive: true });
    }

    const payloadForHash: Record<string, unknown> = {
      pipelineId,
      runId,
      generation,
      lastAppliedJournalSequence,
      status,
      planHash,
      stepRecords,
      stepResults,
      timestamp
    };

    const integrityHash = computeCheckpointIntegrityHash(payloadForHash);
    const hashPrefix = integrityHash.slice(0, 8);

    const fullCheckpoint: CheckpointGeneration = {
      schemaVersion: "1.0",
      pipelineId,
      runId,
      generation,
      lastAppliedJournalSequence,
      timestamp,
      status,
      planHash,
      stepRecords,
      stepResults,
      integrityHash
    };

    const genFilename = `gen-${String(generation).padStart(6, "0")}-${hashPrefix}.json`;
    const genPath = path.join(runDir, genFilename);

    // Write to uniquely named temp file in the same directory, fsync, then rename
    const tempPath = path.join(runDir, `.tmp-${crypto.randomUUID()}.json`);
    const serialized = JSON.stringify(fullCheckpoint, null, 2);

    const fd = fs.openSync(tempPath, "w", 0o600);
    try {
      fs.writeFileSync(fd, serialized, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    // Since genPath is guaranteed unique and does not exist, rename is atomic across all platforms
    fs.renameSync(tempPath, genPath);

    // Update advisory latest pointer (best effort — never fatal if fails)
    this.updateAdvisoryLatest(canonicalProjectRoot, pipelineId, {
      runId,
      generation,
      lastAppliedJournalSequence,
      status,
      timestamp,
      genFilename
    });

    return fullCheckpoint;
  }

  /**
   * Updates the advisory latest.json pointer using atomic replacement.
   * Advisory pointer updates are non-fatal for checkpoint generation saves, but failures are
   * cleaned up and logged rather than silently swallowed.
   */
  private static updateAdvisoryLatest(
    canonicalProjectRoot: string,
    pipelineId: PipelineId,
    advisoryData: Record<string, unknown>
  ): void {
    const latestPath = resolveAdvisoryLatestPath(canonicalProjectRoot, pipelineId);
    const dir = path.dirname(latestPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const tempPath = path.join(dir, `.tmp-latest-${crypto.randomUUID()}.json`);
    try {
      const fd = fs.openSync(tempPath, "w", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(advisoryData, null, 2), "utf8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }

      atomicReplaceExistingTarget(latestPath, tempPath);
    } catch (err: unknown) {
      if (fs.existsSync(tempPath)) {
        try {
          fs.unlinkSync(tempPath);
        } catch {
          // Best-effort temp cleanup
        }
      }
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[CheckpointStore] Advisory latest.json update failed (non-fatal): ${msg}`);
    }
  }

  /**
   * Discovers and loads the latest valid generation file for a run.
   * Inspects all generation files, verifies integrity, and returns the highest valid generation.
   */
  public static getLatestGeneration(
    canonicalProjectRoot: string,
    pipelineId: PipelineId,
    runId: string
  ): CheckpointGeneration | null {
    const runDir = resolveRunCheckpointsDir(canonicalProjectRoot, pipelineId, runId);
    if (!fs.existsSync(runDir)) {
      return null;
    }

    const files = fs.readdirSync(runDir);
    const genFiles = files.filter((f) => f.startsWith("gen-") && f.endsWith(".json"));

    const validGenerations: CheckpointGeneration[] = [];

    for (const f of genFiles) {
      const fullPath = path.join(runDir, f);
      try {
        const raw = fs.readFileSync(fullPath, "utf8");
        const parsed = JSON.parse(raw) as CheckpointGeneration;
        if (
          parsed &&
          parsed.schemaVersion === "1.0" &&
          parsed.pipelineId === pipelineId &&
          parsed.runId === runId &&
          typeof parsed.generation === "number" &&
          typeof parsed.lastAppliedJournalSequence === "number" &&
          parsed.integrityHash
        ) {
          // Verify hash
          const payloadForHash: Record<string, unknown> = {
            pipelineId: parsed.pipelineId,
            runId: parsed.runId,
            generation: parsed.generation,
            lastAppliedJournalSequence: parsed.lastAppliedJournalSequence,
            status: parsed.status,
            planHash: parsed.planHash,
            stepRecords: parsed.stepRecords,
            stepResults: parsed.stepResults,
            timestamp: parsed.timestamp
          };
          const expectedHash = computeCheckpointIntegrityHash(payloadForHash);
          if (expectedHash === parsed.integrityHash) {
            validGenerations.push(parsed);
          }
        }
      } catch {
        // Discard unreadable or corrupt generation
      }
    }

    if (validGenerations.length === 0) {
      return null;
    }

    // Sort descending by generation number
    validGenerations.sort((a, b) => b.generation - a.generation);
    return validGenerations[0]!;
  }

  /**
   * Reads advisory latest.json if available and valid.
   */
  public static readAdvisoryLatest(
    canonicalProjectRoot: string,
    pipelineId: PipelineId
  ): { runId: string; generation: number } | null {
    const latestPath = resolveAdvisoryLatestPath(canonicalProjectRoot, pipelineId);
    if (!fs.existsSync(latestPath)) {
      return null;
    }

    try {
      const content = fs.readFileSync(latestPath, "utf8");
      const parsed = JSON.parse(content) as { runId?: string; generation?: number };
      if (parsed && typeof parsed.runId === "string" && typeof parsed.generation === "number") {
        return { runId: parsed.runId, generation: parsed.generation };
      }
      return null;
    } catch {
      return null;
    }
  }
}
