import fs from "node:fs";
import path from "node:path";

/**
 * Directories that must NEVER be recursively scanned during project analysis.
 */
export const IGNORED_DIRECTORIES: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".astro",
  ".vercel",
  ".netlify",
  ".expo",
  ".turbo",
  ".cache",
  "vendor",
  "target",
  "Pods",
  ".gradle",
  ".idea",
  ".vscode",
  ".launchflow",
  "__pycache__",
  ".pytest_cache",
  ".venv",
  "venv",
  "env",
  ".tox",
  ".mypy_cache",
  ".m2"
]);

/**
 * Sensitive file patterns whose contents must NEVER be read or exposed.
 */
const FORBIDDEN_SECRET_FILE_PATTERNS: readonly RegExp[] = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|jks|keystore|pfx|crt|cer)$/i,
  /^google-services\.json$/i,
  /^GoogleService-Info\.plist$/i,
  /^service-account.*\.json$/i,
  /^credentials.*\.json$/i
];

/**
 * Note: `.env.example` or `.env.template` or `.env.sample` are safe template files,
 * whereas `.env`, `.env.local`, `.env.production`, etc. are forbidden from content reads.
 */
export function isForbiddenSecretFile(filePath: string): boolean {
  const base = path.basename(filePath);
  if (/^\.env\.(example|sample|template)$/i.test(base)) {
    return false;
  }
  return FORBIDDEN_SECRET_FILE_PATTERNS.some((pattern) => pattern.test(base));
}

export const DEFAULT_MAX_FILE_BYTES = 256 * 1024; // 256 KB max read
export const DEFAULT_MAX_SCAN_DEPTH = 3;
export const DEFAULT_MAX_VISITED_ENTRIES = 500;

export interface SafeReadResult {
  readonly ok: boolean;
  readonly content?: string;
  readonly error?: string;
  readonly errorCode?: "FORBIDDEN_FILE" | "PERMISSION_DENIED" | "FILE_TOO_LARGE" | "IO_ERROR";
}

export interface SafeJsonResult<T = unknown> {
  readonly exists: boolean;
  readonly valid: boolean;
  readonly readable: boolean;
  readonly data?: T;
  readonly error?: string;
  readonly errorCode?: "FORBIDDEN_FILE" | "PERMISSION_DENIED" | "FILE_TOO_LARGE" | "IO_ERROR" | "JSON_PARSE_ERROR";
}

export function safeFileExists(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

export function safeDirectoryExists(dirPath: string): boolean {
  try {
    const stat = fs.statSync(dirPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Safely reads a text file with strict size limits and secret-file blocking.
 */
export function safeReadTextFile(
  filePath: string,
  maxBytes = DEFAULT_MAX_FILE_BYTES
): SafeReadResult {
  if (isForbiddenSecretFile(filePath)) {
    return {
      ok: false,
      error: `Refusing to read protected credential/environment file: ${path.basename(filePath)}`,
      errorCode: "FORBIDDEN_FILE"
    };
  }

  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return { ok: false, error: "Not a regular file", errorCode: "IO_ERROR" };
    }
    if (stat.size > maxBytes) {
      return {
        ok: false,
        error: `File size (${stat.size} bytes) exceeds safe scan limit (${maxBytes} bytes)`,
        errorCode: "FILE_TOO_LARGE"
      };
    }
    const content = fs.readFileSync(filePath, "utf8");
    return { ok: true, content };
  } catch (err: unknown) {
    const code =
      err !== null && typeof err === "object" && "code" in err ? String(err.code) : "";
    const message = err instanceof Error ? err.message : String(err);
    const isPermissionError = code === "EACCES" || code === "EPERM";
    return {
      ok: false,
      error: message,
      errorCode: isPermissionError ? "PERMISSION_DENIED" : "IO_ERROR"
    };
  }
}

/**
 * Safely reads and parses a JSON file without throwing on missing, unreadable, or malformed JSON.
 */
export function safeReadJsonFile<T = Record<string, unknown>>(
  filePath: string,
  maxBytes = DEFAULT_MAX_FILE_BYTES
): SafeJsonResult<T> {
  if (!safeFileExists(filePath)) {
    return { exists: false, valid: false, readable: false };
  }

  const readResult = safeReadTextFile(filePath, maxBytes);
  if (!readResult.ok || readResult.content === undefined) {
    return {
      exists: true,
      valid: false,
      readable: false,
      ...(readResult.error ? { error: readResult.error } : {}),
      ...(readResult.errorCode ? { errorCode: readResult.errorCode } : {})
    };
  }

  try {
    const parsed = JSON.parse(readResult.content) as T;
    return { exists: true, valid: true, readable: true, data: parsed };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Invalid JSON syntax";
    return {
      exists: true,
      valid: false,
      readable: true,
      error: message,
      errorCode: "JSON_PARSE_ERROR"
    };
  }
}

export interface WalkScanResult {
  readonly filesRelative: readonly string[];
  readonly extensionsFound: ReadonlySet<string>;
  readonly envFilesDetected: readonly string[];
  readonly truncated: boolean;
}

/**
 * Performs a bounded, read-only directory walk that skips all heavy/build/ignored folders.
 * Never reads file contents — only inspects filenames and extensions.
 */
export function scanWorkspaceFiles(
  rootDir: string,
  maxDepth = DEFAULT_MAX_SCAN_DEPTH,
  maxEntries = DEFAULT_MAX_VISITED_ENTRIES
): WalkScanResult {
  const filesRelative: string[] = [];
  const extensionsFound = new Set<string>();
  const envFilesDetected: string[] = [];
  let visited = 0;
  let truncated = false;

  function walk(currentDir: string, depth: number): void {
    if (depth > maxDepth || visited >= maxEntries) {
      if (visited >= maxEntries) {
        truncated = true;
      }
      return;
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (visited >= maxEntries) {
        truncated = true;
        return;
      }

      const fullPath = path.join(currentDir, entry.name);
      const relPath = path.relative(rootDir, fullPath).split(path.sep).join("/");

      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORIES.has(entry.name)) {
          continue;
        }
        visited += 1;
        walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        visited += 1;
        filesRelative.push(relPath);

        if (/^\.env(\..+)?$/i.test(entry.name)) {
          envFilesDetected.push(relPath);
        }

        const ext = path.extname(entry.name).toLowerCase();
        if (ext) {
          extensionsFound.add(ext);
        }
      }
    }
  }

  walk(rootDir, 0);

  return {
    filesRelative,
    extensionsFound,
    envFilesDetected,
    truncated
  };
}
