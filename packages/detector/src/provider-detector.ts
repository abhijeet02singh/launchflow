import fs from "node:fs";
import path from "node:path";
import type {
  ConfidenceLevel,
  DetectionEvidence,
  ProviderCliStatus,
  ProviderIntegrationState,
  ProviderLinkageStatus,
  StaticConfigurationStatus
} from "@launchflow/core";
import { safeDirectoryExists, safeFileExists, safeReadJsonFile, safeReadTextFile } from "./file-scanner.js";
import {
  checkProviderCli,
  type SafeCliVerifierOptions
} from "./safe-cli-verifier.js";

export interface ProviderDetectorOptions extends SafeCliVerifierOptions {
  readonly skipCliCheck?: boolean | undefined;
}

export const SUPPORTED_PROVIDERS = [
  "vercel",
  "netlify",
  "railway",
  "render",
  "github-actions",
  "expo-eas"
] as const;

export type SupportedProviderName = (typeof SUPPORTED_PROVIDERS)[number];

export const PROVIDER_CLI_MAP: Record<SupportedProviderName, readonly string[]> = {
  vercel: ["vercel", "vc"],
  netlify: ["netlify", "ntl"],
  railway: ["railway"],
  render: ["render"],
  "github-actions": ["gh"],
  "expo-eas": ["eas", "expo"]
};

function resolveCliForProvider(
  provider: SupportedProviderName,
  options: ProviderDetectorOptions
): ProviderCliStatus {
  if (options.skipCliCheck) {
    return {
      checked: false,
      installed: false,
      binaryVersion: null,
      authenticated: "unknown",
      accountIdentity: null,
      checkError: null
    };
  }

  const candidateNames = PROVIDER_CLI_MAP[provider] ?? [provider];
  let firstStatus: ProviderCliStatus | null = null;

  for (const name of candidateNames) {
    const status = checkProviderCli(name, provider, options);
    if (status.installed) {
      return status;
    }
    if (!firstStatus) {
      firstStatus = status;
    }
  }

  return (
    firstStatus ?? {
      checked: true,
      installed: false,
      binaryVersion: null,
      authenticated: "unknown",
      accountIdentity: null,
      checkError: null
    }
  );
}

/**
 * Inspects Vercel static configuration, local linkage metadata, and CLI readiness.
 */
export function inspectVercelReadiness(
  rootDir: string,
  options: ProviderDetectorOptions = {}
): ProviderIntegrationState {
  const configFiles: string[] = [];

  const vercelJsonPath = path.join(rootDir, "vercel.json");
  const hasVercelJson = safeFileExists(vercelJsonPath);
  if (hasVercelJson) {
    configFiles.push("vercel.json");
  }

  const projectJsonRel = ".vercel/project.json";
  const projectJsonPath = path.join(rootDir, ".vercel", "project.json");
  const hasProjectJson = safeFileExists(projectJsonPath);
  if (hasProjectJson) {
    configFiles.push(projectJsonRel);
  }

  const vercelignorePath = path.join(rootDir, ".vercelignore");
  if (safeFileExists(vercelignorePath)) {
    configFiles.push(".vercelignore");
  }

  // 1. Static config status
  let configStatus: StaticConfigurationStatus = "missing";
  if (hasVercelJson) {
    configStatus = "configured";
  } else if (hasProjectJson || configFiles.length > 0) {
    configStatus = "detected-unconfigured";
  }

  // 2. Linkage status
  let linkage: ProviderLinkageStatus = {
    linked: "unknown",
    remoteProjectId: null,
    remoteTeamId: null
  };

  if (hasProjectJson) {
    const projectRes = safeReadJsonFile<{
      projectId?: unknown;
      orgId?: unknown;
      unlinked?: unknown;
    }>(projectJsonPath);

    if (projectRes.data) {
      const { projectId, orgId, unlinked } = projectRes.data;
      if (unlinked === true || projectId === null) {
        linkage = {
          linked: false,
          remoteProjectId: null,
          remoteTeamId: null
        };
      } else if (typeof projectId === "string" && projectId.trim().length > 0) {
        const teamId = typeof orgId === "string" && orgId.trim().length > 0 ? orgId.trim() : null;
        linkage = {
          linked: true,
          remoteProjectId: projectId.trim(),
          remoteTeamId: teamId
        };
      }
    }
  }

  // 3. CLI status
  const cli = resolveCliForProvider("vercel", options);

  // 4. Evidence
  let confidence: ConfidenceLevel = "low";
  if (configStatus === "configured" || linkage.linked === true) {
    confidence = "high";
  } else if (configStatus === "detected-unconfigured" || cli.installed) {
    confidence = "medium";
  }

  const rationale =
    configStatus === "configured"
      ? "Vercel deployment configuration detected in vercel.json."
      : configStatus === "detected-unconfigured"
        ? "Vercel project metadata or ignore file detected without root vercel.json."
        : "No Vercel configuration files detected.";

  const evidence: DetectionEvidence = {
    confidence,
    rationale,
    matchedFiles: configFiles
  };

  return {
    provider: "vercel",
    configStatus,
    configFiles,
    cli,
    linkage,
    evidence
  };
}

/**
 * Inspects Netlify static configuration, local linkage metadata, and CLI readiness.
 */
export function inspectNetlifyReadiness(
  rootDir: string,
  options: ProviderDetectorOptions = {}
): ProviderIntegrationState {
  const configFiles: string[] = [];

  const netlifyTomlPath = path.join(rootDir, "netlify.toml");
  const hasNetlifyToml = safeFileExists(netlifyTomlPath);
  if (hasNetlifyToml) {
    configFiles.push("netlify.toml");
  }

  if (safeFileExists(path.join(rootDir, "public", "_redirects"))) {
    configFiles.push("public/_redirects");
  } else if (safeFileExists(path.join(rootDir, "_redirects"))) {
    configFiles.push("_redirects");
  }

  const statePathCandidates = [
    path.join(rootDir, ".netlify", "state.json"),
    path.join(rootDir, "netlify", "state.json")
  ];
  let foundStatePath: string | null = null;
  for (const sp of statePathCandidates) {
    if (safeFileExists(sp)) {
      foundStatePath = sp;
      configFiles.push(path.relative(rootDir, sp).replace(/\\/g, "/"));
      break;
    }
  }

  // 1. Static config status
  let configStatus: StaticConfigurationStatus = "missing";
  if (hasNetlifyToml) {
    configStatus = "configured";
  } else if (configFiles.length > 0) {
    configStatus = "detected-unconfigured";
  }

  // 2. Linkage status
  let linkage: ProviderLinkageStatus = {
    linked: "unknown",
    remoteProjectId: null,
    remoteTeamId: null
  };

  if (foundStatePath) {
    const stateRes = safeReadJsonFile<{
      siteId?: unknown;
      unlinked?: unknown;
    }>(foundStatePath);

    if (stateRes.data) {
      const { siteId, unlinked } = stateRes.data;
      if (unlinked === true || siteId === null) {
        linkage = {
          linked: false,
          remoteProjectId: null,
          remoteTeamId: null
        };
      } else if (typeof siteId === "string" && siteId.trim().length > 0) {
        linkage = {
          linked: true,
          remoteProjectId: siteId.trim(),
          remoteTeamId: null
        };
      }
    }
  }

  // 3. CLI status
  const cli = resolveCliForProvider("netlify", options);

  // 4. Evidence
  let confidence: ConfidenceLevel = "low";
  if (configStatus === "configured" || linkage.linked === true) {
    confidence = "high";
  } else if (configStatus === "detected-unconfigured" || cli.installed) {
    confidence = "medium";
  }

  const rationale =
    configStatus === "configured"
      ? "Netlify deployment configuration detected in netlify.toml."
      : configStatus === "detected-unconfigured"
        ? "Netlify redirects or state metadata detected without netlify.toml."
        : "No Netlify configuration files detected.";

  const evidence: DetectionEvidence = {
    confidence,
    rationale,
    matchedFiles: configFiles
  };

  return {
    provider: "netlify",
    configStatus,
    configFiles,
    cli,
    linkage,
    evidence
  };
}

/**
 * Inspects Railway static configuration, local linkage metadata, and CLI readiness.
 */
export function inspectRailwayReadiness(
  rootDir: string,
  options: ProviderDetectorOptions = {}
): ProviderIntegrationState {
  const configFiles: string[] = [];

  const hasJson = safeFileExists(path.join(rootDir, "railway.json"));
  const hasToml = safeFileExists(path.join(rootDir, "railway.toml"));
  if (hasJson) configFiles.push("railway.json");
  if (hasToml) configFiles.push("railway.toml");

  const railwayConfigRel = ".railway/config.json";
  const railwayConfigPath = path.join(rootDir, ".railway", "config.json");
  const hasRailwayConfig = safeFileExists(railwayConfigPath);
  if (hasRailwayConfig) {
    configFiles.push(railwayConfigRel);
  }

  // 1. Static config status
  let configStatus: StaticConfigurationStatus = "missing";
  if (hasJson || hasToml) {
    configStatus = "configured";
  } else if (hasRailwayConfig) {
    configStatus = "detected-unconfigured";
  }

  // 2. Linkage status
  let linkage: ProviderLinkageStatus = {
    linked: "unknown",
    remoteProjectId: null,
    remoteTeamId: null
  };

  if (hasRailwayConfig) {
    const configRes = safeReadJsonFile<{
      project?: unknown;
      projectId?: unknown;
      teamId?: unknown;
      unlinked?: unknown;
    }>(railwayConfigPath);

    if (configRes.data) {
      const { project, projectId, teamId, unlinked } = configRes.data;
      const targetId = typeof projectId === "string" ? projectId : typeof project === "string" ? project : null;
      if (unlinked === true || (projectId === null && project === null)) {
        linkage = {
          linked: false,
          remoteProjectId: null,
          remoteTeamId: null
        };
      } else if (targetId && targetId.trim().length > 0) {
        linkage = {
          linked: true,
          remoteProjectId: targetId.trim(),
          remoteTeamId: typeof teamId === "string" && teamId.trim().length > 0 ? teamId.trim() : null
        };
      }
    }
  }

  // 3. CLI status
  const cli = resolveCliForProvider("railway", options);

  // 4. Evidence
  let confidence: ConfidenceLevel = "low";
  if (configStatus === "configured" || linkage.linked === true) {
    confidence = "high";
  } else if (configStatus === "detected-unconfigured" || cli.installed) {
    confidence = "medium";
  }

  const rationale =
    hasJson && hasToml
      ? "Both railway.json and railway.toml detected."
      : configStatus === "configured"
        ? `Railway deployment configuration detected in ${configFiles.join(", ")}.`
        : configStatus === "detected-unconfigured"
          ? "Railway local configuration detected without railway.json or railway.toml."
          : "No Railway configuration files detected.";

  const evidence: DetectionEvidence = {
    confidence,
    rationale,
    matchedFiles: configFiles
  };

  return {
    provider: "railway",
    configStatus,
    configFiles,
    cli,
    linkage,
    evidence
  };
}

/**
 * Inspects Render static configuration, blueprint manifests, and CLI readiness.
 */
export function inspectRenderReadiness(
  rootDir: string,
  options: ProviderDetectorOptions = {}
): ProviderIntegrationState {
  const configFiles: string[] = [];

  const hasYaml = safeFileExists(path.join(rootDir, "render.yaml"));
  const hasYml = safeFileExists(path.join(rootDir, "render.yml"));
  if (hasYaml) configFiles.push("render.yaml");
  if (hasYml) configFiles.push("render.yml");

  // 1. Static config status
  let configStatus: StaticConfigurationStatus = "missing";
  if (hasYaml || hasYml) {
    configStatus = "configured";
  }

  // 2. Linkage status (Render does not maintain local linkage files; linkage managed via remote repo webhook)
  const linkage: ProviderLinkageStatus = {
    linked: "unknown",
    remoteProjectId: null,
    remoteTeamId: null
  };

  // 3. CLI status
  const cli = resolveCliForProvider("render", options);

  // 4. Evidence
  let confidence: ConfidenceLevel = "low";
  if (configStatus === "configured") {
    confidence = "high";
  } else if (cli.installed) {
    confidence = "medium";
  }

  const rationale =
    hasYaml && hasYml
      ? "Both render.yaml and render.yml detected."
      : configStatus === "configured"
        ? `Render blueprint configuration detected in ${configFiles.join(", ")}.`
        : "No Render blueprint configuration files detected.";

  const evidence: DetectionEvidence = {
    confidence,
    rationale,
    matchedFiles: configFiles
  };

  return {
    provider: "render",
    configStatus,
    configFiles,
    cli,
    linkage,
    evidence
  };
}

/**
 * Statically parses .git/config to determine if a GitHub remote repository is configured.
 */
function inspectGitHubOriginLinkage(rootDir: string): {
  readonly linked: boolean | "unknown";
  readonly remoteProjectId: string | null;
  readonly remoteTeamId: string | null;
} {
  const gitConfigPath = path.join(rootDir, ".git", "config");
  if (!safeFileExists(gitConfigPath)) {
    return { linked: "unknown", remoteProjectId: null, remoteTeamId: null };
  }

  const res = safeReadTextFile(gitConfigPath);
  if (!res.ok || !res.content) {
    return { linked: "unknown", remoteProjectId: null, remoteTeamId: null };
  }

  const content = res.content;

  // Look for origin remote URL
  const originMatch = /\[remote\s+"origin"\][^\[]*?url\s*=\s*([^\r\n]+)/is.exec(content);
  if (!originMatch || !originMatch[1]) {
    return { linked: "unknown", remoteProjectId: null, remoteTeamId: null };
  }

  const rawUrl = originMatch[1].trim();
  const ghMatch = /(?:github\.com[:/]|git@github\.com:)([^/\s]+)\/([^/\s.]+?)(?:\.git)?$/i.exec(rawUrl);
  if (ghMatch && ghMatch[1] && ghMatch[2]) {
    const owner = ghMatch[1];
    const repo = ghMatch[2];
    return {
      linked: true,
      remoteProjectId: `${owner}/${repo}`,
      remoteTeamId: owner
    };
  }

  return { linked: "unknown", remoteProjectId: null, remoteTeamId: null };
}

/**
 * Inspects GitHub Actions workflow configurations, git origin linkage, and gh CLI readiness.
 */
export function inspectGitHubActionsReadiness(
  rootDir: string,
  options: ProviderDetectorOptions = {}
): ProviderIntegrationState {
  const configFiles: string[] = [];

  const workflowsDir = path.join(rootDir, ".github", "workflows");
  const hasWorkflowsDir = safeDirectoryExists(workflowsDir);

  if (hasWorkflowsDir) {
    try {
      const entries = fs.readdirSync(workflowsDir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.isFile() && /\.(yml|yaml)$/i.test(entry.name)) {
          configFiles.push(`.github/workflows/${entry.name}`);
        }
      }
    } catch {
      // Inaccessible directory
    }
  }

  // 1. Static config status
  let configStatus: StaticConfigurationStatus = "missing";
  if (configFiles.length > 0) {
    configStatus = "configured";
  } else if (hasWorkflowsDir) {
    configStatus = "detected-unconfigured";
  }

  // 2. Linkage status via git remote
  const gitLinkage = inspectGitHubOriginLinkage(rootDir);
  const linkage: ProviderLinkageStatus = {
    linked: gitLinkage.linked,
    remoteProjectId: gitLinkage.remoteProjectId,
    remoteTeamId: gitLinkage.remoteTeamId
  };

  // 3. CLI status
  const cli = resolveCliForProvider("github-actions", options);

  // 4. Evidence
  let confidence: ConfidenceLevel = "low";
  if (configStatus === "configured" || linkage.linked === true) {
    confidence = "high";
  } else if (configStatus === "detected-unconfigured" || cli.installed) {
    confidence = "medium";
  }

  const rationale =
    configStatus === "configured"
      ? `GitHub Actions workflow configuration detected (${configFiles.length} workflow file${configFiles.length === 1 ? "" : "s"}).`
      : configStatus === "detected-unconfigured"
        ? ".github/workflows directory detected without workflow manifests."
        : "No GitHub Actions workflow configuration detected.";

  const evidence: DetectionEvidence = {
    confidence,
    rationale,
    matchedFiles: configFiles
  };

  return {
    provider: "github-actions",
    configStatus,
    configFiles,
    cli,
    linkage,
    evidence
  };
}

/**
 * Inspects Expo & EAS static configuration, app.json / eas.json metadata, and EAS CLI readiness.
 */
export function inspectExpoEasReadiness(
  rootDir: string,
  options: ProviderDetectorOptions = {}
): ProviderIntegrationState {
  const configFiles: string[] = [];

  const easJsonPath = path.join(rootDir, "eas.json");
  const hasEasJson = safeFileExists(easJsonPath);
  if (hasEasJson) {
    configFiles.push("eas.json");
  }

  const appJsonPath = path.join(rootDir, "app.json");
  const hasAppJson = safeFileExists(appJsonPath);
  if (hasAppJson) {
    configFiles.push("app.json");
  }

  let hasAltConfig = false;
  for (const alt of ["app.config.ts", "app.config.js", "app.config.mjs"]) {
    if (safeFileExists(path.join(rootDir, alt))) {
      configFiles.push(alt);
      hasAltConfig = true;
    }
  }

  const hasAppConfig = hasAppJson || hasAltConfig;

  // 1. Static config status
  let configStatus: StaticConfigurationStatus = "missing";
  if (hasEasJson && hasAppConfig) {
    configStatus = "configured";
  } else if (hasEasJson || hasAppConfig) {
    configStatus = "detected-unconfigured";
  }

  // 2. Linkage status
  let linkage: ProviderLinkageStatus = {
    linked: "unknown",
    remoteProjectId: null,
    remoteTeamId: null
  };

  if (hasAppJson) {
    const appRes = safeReadJsonFile<{
      expo?: {
        name?: unknown;
        owner?: unknown;
        projectId?: unknown;
        extra?: {
          eas?: {
            projectId?: unknown;
          };
        };
      };
    }>(appJsonPath);

    if (appRes.data && appRes.data.expo && typeof appRes.data.expo === "object") {
      const expo = appRes.data.expo;
      const easProjectId =
        expo.extra?.eas?.projectId && typeof expo.extra.eas.projectId === "string"
          ? expo.extra.eas.projectId
          : typeof expo.projectId === "string"
            ? expo.projectId
            : null;

      const owner = typeof expo.owner === "string" && expo.owner.trim().length > 0 ? expo.owner.trim() : null;

      if (easProjectId && easProjectId.trim().length > 0) {
        linkage = {
          linked: true,
          remoteProjectId: easProjectId.trim(),
          remoteTeamId: owner
        };
      }
    }
  }

  // 3. CLI status
  const cli = resolveCliForProvider("expo-eas", options);

  // 4. Evidence
  let confidence: ConfidenceLevel = "low";
  if (configStatus === "configured" || linkage.linked === true) {
    confidence = "high";
  } else if (configStatus === "detected-unconfigured" || cli.installed) {
    confidence = "medium";
  }

  const rationale =
    configStatus === "configured"
      ? "Expo application and EAS build configurations detected."
      : configStatus === "detected-unconfigured"
        ? `Partial Expo or EAS configuration detected (${configFiles.join(", ")}).`
        : "No Expo or EAS configuration files detected.";

  const evidence: DetectionEvidence = {
    confidence,
    rationale,
    matchedFiles: configFiles
  };

  return {
    provider: "expo-eas",
    configStatus,
    configFiles,
    cli,
    linkage,
    evidence
  };
}

/**
 * Discovers the integration and readiness states of all supported hosting and mobile providers.
 */
export function discoverProviderIntegrations(
  rootDir: string,
  options: ProviderDetectorOptions = {}
): readonly ProviderIntegrationState[] {
  return [
    inspectVercelReadiness(rootDir, options),
    inspectNetlifyReadiness(rootDir, options),
    inspectRailwayReadiness(rootDir, options),
    inspectRenderReadiness(rootDir, options),
    inspectGitHubActionsReadiness(rootDir, options),
    inspectExpoEasReadiness(rootDir, options)
  ];
}
