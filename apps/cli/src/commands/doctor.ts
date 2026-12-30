import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import {
  ALTERNATE_CONFIG_FILENAMES,
  DEFAULT_CONFIG_FILENAME,
  type CommandExecutionResult,
  type DoctorCheckItem,
  type DoctorReport
} from "@launchflow/core";
import type { Logger } from "@launchflow/logger";

function checkNodeVersion(): DoctorCheckItem {
  const rawVersion = process.version; // e.g. v24.13.0
  const majorStr = rawVersion.replace(/^v/, "").split(".")[0] ?? "0";
  const major = Number.parseInt(majorStr, 10);

  if (Number.isNaN(major) || major < 20) {
    return {
      id: "node-version",
      name: "Node.js Runtime",
      status: "fail",
      message: `Detected Node.js ${rawVersion} (minimum required: >= 20.0.0)`,
      remediation: "Upgrade Node.js to LTS v20 or newer."
    };
  }

  return {
    id: "node-version",
    name: "Node.js Runtime",
    status: "pass",
    message: `Node.js ${rawVersion} satisfies engine requirement (>= 20.0.0)`
  };
}

function checkGitAvailable(): DoctorCheckItem {
  try {
    const output = execSync("git --version", {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 5000
    }).trim();

    return {
      id: "git-binary",
      name: "Git CLI",
      status: "pass",
      message: output
    };
  } catch {
    return {
      id: "git-binary",
      name: "Git CLI",
      status: "fail",
      message: "Git executable was not found in PATH.",
      remediation: "Install Git (https://git-scm.com) and ensure it is available on your system PATH."
    };
  }
}

function checkGitRepository(cwd: string): DoctorCheckItem {
  const gitDir = path.join(cwd, ".git");
  if (fs.existsSync(gitDir)) {
    return {
      id: "git-repository",
      name: "Git Repository",
      status: "pass",
      message: `Git repository detected in ${cwd}`
    };
  }

  try {
    const insideWorkTree = execSync("git rev-parse --is-inside-work-tree", {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 5000
    }).trim();

    if (insideWorkTree === "true") {
      return {
        id: "git-repository",
        name: "Git Repository",
        status: "pass",
        message: `Workspace is inside a Git work tree (${cwd})`
      };
    }
  } catch {
    // Not a git repository
  }

  return {
    id: "git-repository",
    name: "Git Repository",
    status: "warn",
    message: "Current directory is not initialized as a Git repository.",
    remediation: "Run `git init` before configuring GitHub Actions or release automation."
  };
}

function checkWorkspaceAccess(cwd: string): DoctorCheckItem {
  try {
    fs.accessSync(cwd, fs.constants.R_OK | fs.constants.W_OK);
    return {
      id: "workspace-permissions",
      name: "Workspace Read/Write Access",
      status: "pass",
      message: `Read and write permissions verified for ${cwd}`
    };
  } catch {
    return {
      id: "workspace-permissions",
      name: "Workspace Read/Write Access",
      status: "fail",
      message: `Insufficient filesystem permissions for ${cwd}`,
      remediation: "Ensure the current user has read and write access to the project directory."
    };
  }
}

function checkPackageJson(cwd: string): DoctorCheckItem {
  const pkgPath = path.join(cwd, "package.json");
  if (!fs.existsSync(pkgPath)) {
    return {
      id: "package-json",
      name: "Project Manifest (package.json)",
      status: "warn",
      message: "No package.json found in current directory.",
      remediation: "Run `launchflow` from your project root directory."
    };
  }

  try {
    const raw = fs.readFileSync(pkgPath, "utf8");
    const parsed = JSON.parse(raw) as { name?: string; version?: string };
    const label = parsed.name ? `${parsed.name}@${parsed.version ?? "0.0.0"}` : "package.json";
    return {
      id: "package-json",
      name: "Project Manifest (package.json)",
      status: "pass",
      message: `Valid manifest found (${label})`
    };
  } catch {
    return {
      id: "package-json",
      name: "Project Manifest (package.json)",
      status: "fail",
      message: "Found package.json, but it contains invalid JSON.",
      remediation: "Fix syntax errors in package.json."
    };
  }
}

function checkLaunchFlowConfig(cwd: string): DoctorCheckItem {
  const candidates = [DEFAULT_CONFIG_FILENAME, ...ALTERNATE_CONFIG_FILENAMES];
  for (const filename of candidates) {
    const fullPath = path.join(cwd, filename);
    if (fs.existsSync(fullPath)) {
      return {
        id: "launchflow-config",
        name: "LaunchFlow Configuration",
        status: "pass",
        message: `Configuration file found: ${filename}`
      };
    }
  }

  return {
    id: "launchflow-config",
    name: "LaunchFlow Configuration",
    status: "warn",
    message: `No ${DEFAULT_CONFIG_FILENAME} found in workspace yet.`,
    remediation: "Run `launchflow init` to analyze your project and generate a configuration."
  };
}

export function runDoctorChecks(cwd: string): DoctorReport {
  const checks: DoctorCheckItem[] = [
    checkNodeVersion(),
    checkGitAvailable(),
    checkWorkspaceAccess(cwd),
    checkPackageJson(cwd),
    checkGitRepository(cwd),
    checkLaunchFlowConfig(cwd)
  ];

  const hasFailure = checks.some((check) => check.status === "fail");

  return {
    healthy: !hasFailure,
    workspacePath: cwd,
    timestamp: new Date().toISOString(),
    checks
  };
}

export function executeDoctorCommand(
  cwd: string,
  logger: Logger
): CommandExecutionResult<DoctorReport> {
  logger.info("Running LaunchFlow environment and workspace diagnostics...");
  logger.divider();

  const report = runDoctorChecks(cwd);

  for (const check of report.checks) {
    const statusBadge =
      check.status === "pass" ? "PASS" : check.status === "warn" ? "WARN" : "FAIL";
    const line = `[${statusBadge}] ${check.name}: ${check.message}`;

    if (check.status === "pass") {
      logger.success(line);
    } else if (check.status === "warn") {
      logger.warn(line);
      if (check.remediation) {
        logger.info(`       Suggestion: ${check.remediation}`);
      }
    } else {
      logger.error(line);
      if (check.remediation) {
        logger.info(`       Remediation: ${check.remediation}`);
      }
    }
  }

  logger.divider();

  const summary = report.healthy
    ? "Environment is healthy and ready for LaunchFlow."
    : "One or more critical environment checks failed.";

  if (report.healthy) {
    logger.success(summary);
  } else {
    logger.error(summary);
  }

  return {
    success: report.healthy,
    command: "doctor",
    summary,
    permissionLevel: "read-only",
    implemented: true,
    phase: "Phase 1",
    data: report
  };
}

