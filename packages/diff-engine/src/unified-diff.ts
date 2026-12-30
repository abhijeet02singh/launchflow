import crypto from "node:crypto";
import { redactSecrets } from "@launchflow/logger";

export interface UnifiedDiffResult {
  readonly unifiedDiff: string;
  readonly addedLines: number;
  readonly removedLines: number;
}

export function hashContentSha256(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

function splitLines(text: string | null): string[] {
  if (text === null || text.length === 0) {
    return [];
  }
  const normalized = text.replace(/\r\n/g, "\n").replace(/\n$/, "");
  if (normalized.length === 0) {
    return [];
  }
  return normalized.split("\n");
}

/**
 * Computes a clean, deterministic unified diff (`--- a/...`, `+++ b/...`) between
 * `beforeContent` (or `null` if file did not exist) and `afterContent` (or `null` if deleted on revert).
 * Automatically redacts any secret patterns before returning.
 */
export function createUnifiedDiff(
  relativePath: string,
  beforeContent: string | null,
  afterContent: string | null
): UnifiedDiffResult {
  const normPath = relativePath.replace(/\\/g, "/");
  const beforeLines = splitLines(beforeContent ? redactSecrets(beforeContent) : null);
  const afterLines = splitLines(afterContent ? redactSecrets(afterContent) : null);

  if (beforeContent === afterContent) {
    return {
      unifiedDiff: `--- a/${normPath}\n+++ b/${normPath}\n@@ unchanged @@`,
      addedLines: 0,
      removedLines: 0
    };
  }

  // Case 1: New file creation
  if (beforeContent === null && afterContent !== null) {
    const header = [
      `--- /dev/null`,
      `+++ b/${normPath}`,
      `@@ -0,0 +1,${afterLines.length} @@`
    ];
    const body = afterLines.map((line) => `+${line}`);
    return {
      unifiedDiff: [...header, ...body].join("\n"),
      addedLines: afterLines.length,
      removedLines: 0
    };
  }

  // Case 2: File deletion (e.g., revert of newly created file)
  if (beforeContent !== null && afterContent === null) {
    const header = [
      `--- a/${normPath}`,
      `+++ /dev/null`,
      `@@ -1,${beforeLines.length} +0,0 @@`
    ];
    const body = beforeLines.map((line) => `-${line}`);
    return {
      unifiedDiff: [...header, ...body].join("\n"),
      addedLines: 0,
      removedLines: beforeLines.length
    };
  }

  // Case 3: File update using LCS table
  const m = beforeLines.length;
  const n = afterLines.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (beforeLines[i] === afterLines[j]) {
        dp[i]![j] = 1 + (dp[i + 1]?.[j + 1] ?? 0);
      } else {
        dp[i]![j] = Math.max(dp[i + 1]?.[j] ?? 0, dp[i]?.[j + 1] ?? 0);
      }
    }
  }

  const diffLines: string[] = [
    `--- a/${normPath}`,
    `+++ b/${normPath}`,
    `@@ -1,${m} +1,${n} @@`
  ];
  let addedLines = 0;
  let removedLines = 0;

  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (beforeLines[i] === afterLines[j]) {
      diffLines.push(` ${beforeLines[i]}`);
      i += 1;
      j += 1;
    } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
      diffLines.push(`-${beforeLines[i]}`);
      removedLines += 1;
      i += 1;
    } else {
      diffLines.push(`+${afterLines[j]}`);
      addedLines += 1;
      j += 1;
    }
  }

  while (i < m) {
    diffLines.push(`-${beforeLines[i]}`);
    removedLines += 1;
    i += 1;
  }

  while (j < n) {
    diffLines.push(`+${afterLines[j]}`);
    addedLines += 1;
    j += 1;
  }

  return {
    unifiedDiff: diffLines.join("\n"),
    addedLines,
    removedLines
  };
}

