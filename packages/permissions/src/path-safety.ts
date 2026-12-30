import fs from "node:fs";
import path from "node:path";
import { LaunchFlowError } from "@launchflow/core";

const WINDOWS_RESERVED_NAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9"
]);

const PROTECTED_SECRET_PATTERNS: readonly RegExp[] = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|jks|keystore|pfx|crt|cer)$/i,
  /^google-services\.json$/i,
  /^GoogleService-Info\.plist$/i,
  /^service-account.*\.json$/i,
  /^credentials.*\.json$/i
];

export interface SafeResolvedPath {
  readonly canonicalProjectRoot: string;
  readonly normalizedRelativePath: string;
  readonly absoluteTargetPath: string;
}

/**
 * Resolves the canonical realpath of a project root directory safely.
 */
export function resolveCanonicalProjectRoot(rootDir: string): string {
  try {
    const stat = fs.lstatSync(rootDir);
    if (!stat.isDirectory()) {
      throw new LaunchFlowError(
        `Project root is not a directory: ${rootDir}`,
        "INVALID_PROJECT_ROOT"
      );
    }
    return fs.realpathSync.native(rootDir);
  } catch (err: unknown) {
    if (err instanceof LaunchFlowError) {
      throw err;
    }
    throw new LaunchFlowError(
      `Cannot resolve project root directory: ${rootDir}`,
      "INVALID_PROJECT_ROOT"
    );
  }
}

/**
 * Validates and resolves a relative path inside `rootDir` with strict cross-platform protections:
 * - Blocks null bytes, control chars, UNC paths (`\\server\share`), Windows drive letters (`C:\...`), and absolute paths
 * - Blocks `..` traversal segments and `.git` internal directory writes
 * - Blocks Windows reserved device names (`CON`, `NUL`, `COM1`, etc.)
 * - Blocks protected credential/secret files (`.env`, `.keystore`, `.pem`, etc.)
 * - Walks every existing ancestor and target with `fs.lstatSync` to block symlink/junction escapes and file/directory conflicts
 */
export function validateAndResolveSafeTargetPath(
  rootDir: string,
  rawRelativePath: string
): SafeResolvedPath {
  if (!rawRelativePath || typeof rawRelativePath !== "string") {
    throw new LaunchFlowError("Target file path cannot be empty.", "UNSAFE_PATH_BLOCKED");
  }

  // 1. Reject control characters, null bytes, UNC paths, Windows drive letters, or leading slashes
  if (/[\x00-\x1f]/.test(rawRelativePath)) {
    throw new LaunchFlowError(
      `Target path contains control characters or null bytes: ${rawRelativePath}`,
      "UNSAFE_PATH_BLOCKED"
    );
  }

  const trimmed = rawRelativePath.trim();
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[A-Za-z]:/.test(trimmed) ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("\\\\")
  ) {
    throw new LaunchFlowError(
      `Absolute, drive-qualified, or UNC paths are forbidden: "${rawRelativePath}"`,
      "UNSAFE_PATH_BLOCKED"
    );
  }

  if (rawRelativePath !== trimmed || rawRelativePath.endsWith("/") || rawRelativePath.endsWith("\\")) {
    throw new LaunchFlowError(
      `Target path contains ambiguous leading/trailing whitespace or trailing slashes: "${rawRelativePath}"`,
      "UNSAFE_PATH_BLOCKED"
    );
  }

  if (rawRelativePath.includes(":")) {
    throw new LaunchFlowError(
      `Colon characters and NTFS Alternate Data Streams are forbidden in target paths: "${rawRelativePath}"`,
      "UNSAFE_PATH_BLOCKED"
    );
  }

  // 2. Split and inspect path segments without trimming segment whitespace
  const rawSegments = rawRelativePath.split(/[\\/]+/);
  for (const seg of rawSegments) {
    if (!seg || seg === "." || seg === "..") {
      throw new LaunchFlowError(
        `Path traversal or empty segment detected in "${rawRelativePath}".`,
        "PATH_TRAVERSAL_BLOCKED"
      );
    }
    if (seg !== seg.trim() || seg.endsWith(".")) {
      throw new LaunchFlowError(
        `Ambiguous Windows path segment with trailing dot or leading/trailing space is forbidden: "${seg}" in "${rawRelativePath}".`,
        "UNSAFE_PATH_BLOCKED"
      );
    }
    if (/[<>:"|?*]/.test(seg) || /~\d+/.test(seg)) {
      throw new LaunchFlowError(
        `Path segment "${seg}" contains forbidden Windows filename characters or short-name alias in "${rawRelativePath}".`,
        "UNSAFE_PATH_BLOCKED"
      );
    }
    if (seg.toLowerCase() === ".git") {
      throw new LaunchFlowError(
        `Modifying internal .git repository files is forbidden: "${rawRelativePath}".`,
        "PROTECTED_PATH_BLOCKED"
      );
    }
    const baseWithoutExt = (seg.split(".")[0] ?? "").trim().toUpperCase();
    if (WINDOWS_RESERVED_NAMES.has(baseWithoutExt)) {
      throw new LaunchFlowError(
        `Path segment "${seg}" is a reserved Windows device name.`,
        "UNSAFE_PATH_BLOCKED"
      );
    }
  }

  const fileName = rawSegments[rawSegments.length - 1]!;
  if (PROTECTED_SECRET_PATTERNS.some((pattern) => pattern.test(fileName))) {
    throw new LaunchFlowError(
      `Protected secret or credential file cannot be written or reverted by LaunchFlow: "${rawRelativePath}"`,
      "PROTECTED_SECRET_FILE_BLOCKED"
    );
  }

  const normalizedRelativePath = rawSegments.join("/");
  const canonicalProjectRoot = resolveCanonicalProjectRoot(rootDir);
  const absoluteTargetPath = path.resolve(canonicalProjectRoot, ...rawSegments);

  // Verify relative relationship
  const relCheck = path.relative(canonicalProjectRoot, absoluteTargetPath);
  if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
    throw new LaunchFlowError(
      `Resolved path "${absoluteTargetPath}" escapes project root "${canonicalProjectRoot}".`,
      "PATH_TRAVERSAL_BLOCKED"
    );
  }

  // 3. Walk ancestor chain from canonicalProjectRoot downward to detect symlinks/junctions,
  // file/directory conflicts, and case-insensitive collisions on existing directories
  let currentPath = canonicalProjectRoot;
  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i]!;
    const isFinalSegment = i === rawSegments.length - 1;

    // Check case-insensitive collision in existing parent directory
    if (fs.existsSync(currentPath)) {
      try {
        const entries = fs.readdirSync(currentPath);
        const caseMismatch = entries.find(
          (entry) => entry.toLowerCase() === seg.toLowerCase() && entry !== seg
        );
        if (caseMismatch) {
          throw new LaunchFlowError(
            `Case-insensitive path collision detected in "${currentPath}": existing "${caseMismatch}" vs requested "${seg}".`,
            "CASE_COLLISION_BLOCKED"
          );
        }
      } catch (err: unknown) {
        if (err instanceof LaunchFlowError) {
          throw err;
        }
      }
    }

    const nextPath = path.join(currentPath, seg);
    let lstat: fs.Stats | null = null;
    try {
      lstat = fs.lstatSync(nextPath);
    } catch {
      lstat = null;
    }

    if (lstat !== null) {
      if (lstat.isSymbolicLink()) {
        throw new LaunchFlowError(
          `Symlink or junction escape blocked at "${nextPath}". LaunchFlow refuses to write through symbolic links.`,
          "SYMLINK_ESCAPE_BLOCKED"
        );
      }

      if (!isFinalSegment && !lstat.isDirectory()) {
        throw new LaunchFlowError(
          `File/directory conflict: ancestor "${nextPath}" is an existing file, not a directory.`,
          "FILE_DIRECTORY_CONFLICT"
        );
      }

      if (isFinalSegment && lstat.isDirectory()) {
        throw new LaunchFlowError(
          `File/directory conflict: target path "${nextPath}" is an existing directory, not a regular file.`,
          "FILE_DIRECTORY_CONFLICT"
        );
      }

      // Verify canonical realpath of existing node remains inside canonicalProjectRoot
      const realNode = fs.realpathSync.native(nextPath);
      const nodeRel = path.relative(canonicalProjectRoot, realNode);
      if (nodeRel.startsWith("..") || path.isAbsolute(nodeRel)) {
        throw new LaunchFlowError(
          `Canonical path "${realNode}" escapes project root "${canonicalProjectRoot}".`,
          "SYMLINK_ESCAPE_BLOCKED"
        );
      }
    }

    currentPath = nextPath;
  }

  return {
    canonicalProjectRoot,
    normalizedRelativePath,
    absoluteTargetPath
  };
}

/**
 * Ensures a set of relative paths has no case-insensitive duplicates within the same bundle.
 */
export function assertNoCaseCollisionsInBundle(relativePaths: readonly string[]): void {
  const seenLower = new Map<string, string>();
  for (const rel of relativePaths) {
    const normalized = rel.replace(/\\/g, "/");
    const lower = normalized.toLowerCase();
    const existing = seenLower.get(lower);
    if (existing && existing !== normalized) {
      throw new LaunchFlowError(
        `Bundle contains case-colliding file paths: "${existing}" and "${normalized}".`,
        "CASE_COLLISION_BLOCKED"
      );
    }
    seenLower.set(lower, normalized);
  }
}

