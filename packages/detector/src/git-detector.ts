import { execSync } from "node:child_process";
import type { GitRepositoryInfo } from "@launchflow/core";
import { redactSecrets } from "@launchflow/logger";

/**
 * Strips any embedded username, password, or access token from a Git remote URL.
 * Example: `https://x-access-token:ghp_secret123@github.com/owner/repo.git`
 *       -> `https://github.com/owner/repo.git`
 */
export function sanitizeGitRemoteUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return trimmed;
  }

  // Handle HTTP(S) or SSH URLs with userinfo@... before host
  // Keep standard `git@github.com:owner/repo.git` intact, but strip tokens/credentials in https://... or ssh://...
  try {
    if (/^https?:\/\//i.test(trimmed) || /^ssh:\/\//i.test(trimmed) || /^git:\/\//i.test(trimmed)) {
      const parsed = new URL(trimmed);
      parsed.username = "";
      parsed.password = "";
      return redactSecrets(parsed.toString());
    }
  } catch {
    // Fall back to regex replacement below
  }

  // Strip `protocol://credentials@host` pattern via regex fallback
  const stripped = trimmed.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@\s]+@/g, "$1");
  return redactSecrets(stripped);
}

/**
 * Extracts GitHub `{ owner, repo }` from HTTPS or SSH remote URLs.
 */
export function parseGitHubOwnerRepo(
  remoteUrl: string | null
): { readonly owner: string; readonly repo: string } | null {
  if (!remoteUrl) {
    return null;
  }

  const sanitized = sanitizeGitRemoteUrl(remoteUrl);

  // Match https://github.com/owner/repo(.git) or git@github.com:owner/repo(.git)
  const match =
    /(?:github\.com[:/])([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/)?$/i.exec(sanitized);

  if (!match || !match[1] || !match[2]) {
    return null;
  }

  return {
    owner: match[1],
    repo: match[2]
  };
}

function runGitCommand(cwd: string, args: string): string | null {
  try {
    return execSync(`git ${args}`, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 3000
    }).trim();
  } catch {
    return null;
  }
}

/**
 * Inspects Git status, branch, and remote origin safely in read-only mode.
 * Never fails if Git is not installed or the directory is not a Git repository.
 */
export function detectGitRepository(cwd: string): GitRepositoryInfo {
  const versionOutput = runGitCommand(cwd, "--version");
  if (!versionOutput) {
    return {
      gitAvailable: false,
      isGitRepo: false,
      currentBranch: null,
      isClean: null,
      uncommittedChangesCount: 0,
      remoteOriginUrl: null,
      githubRepo: null
    };
  }

  const insideWorkTree = runGitCommand(cwd, "rev-parse --is-inside-work-tree");
  if (insideWorkTree !== "true") {
    return {
      gitAvailable: true,
      isGitRepo: false,
      currentBranch: null,
      isClean: null,
      uncommittedChangesCount: 0,
      remoteOriginUrl: null,
      githubRepo: null
    };
  }

  let currentBranch = runGitCommand(cwd, "symbolic-ref --short HEAD");
  if (!currentBranch) {
    currentBranch = runGitCommand(cwd, "rev-parse --abbrev-ref HEAD");
  }

  const porcelain = runGitCommand(cwd, "status --porcelain");
  const statusLines =
    porcelain && porcelain.length > 0
      ? porcelain.split(/\r?\n/).filter((line) => line.trim().length > 0)
      : [];

  const rawRemote = runGitCommand(cwd, "config --get remote.origin.url");
  const sanitizedRemote = rawRemote ? sanitizeGitRemoteUrl(rawRemote) : null;
  const githubRepo = parseGitHubOwnerRepo(sanitizedRemote);

  return {
    gitAvailable: true,
    isGitRepo: true,
    currentBranch: currentBranch || null,
    isClean: statusLines.length === 0,
    uncommittedChangesCount: statusLines.length,
    remoteOriginUrl: sanitizedRemote,
    githubRepo
  };
}

