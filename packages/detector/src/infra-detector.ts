import fs from "node:fs";
import path from "node:path";
import type {
  DetectionEvidence,
  InfrastructureIntelligence
} from "@launchflow/core";
import { normalizeRelativePath } from "./component-scanner.js";
import {
  IGNORED_DIRECTORIES,
  isForbiddenSecretFile,
  safeDirectoryExists,
  safeFileExists,
  safeReadJsonFile,
  safeReadTextFile
} from "./file-scanner.js";

export interface ComposeServiceSummary {
  readonly name: string;
  readonly image: string | null;
  readonly buildContext: string | null;
  readonly dependsOn: readonly string[];
  readonly environmentKeys: readonly string[];
}

export interface ComposeFileSummary {
  readonly filePath: string;
  readonly services: readonly ComposeServiceSummary[];
}

export interface KubernetesResourceSummary {
  readonly kind: string;
  readonly apiVersion: string;
  readonly name: string | null;
  readonly namespace: string | null;
  readonly filePath: string;
  readonly isSecret: boolean; // Flag indicating sensitive resource whose values are redacted
}

export interface HelmChartSummary {
  readonly name: string;
  readonly version: string | null;
  readonly appVersion: string | null;
  readonly description: string | null;
  readonly chartFilePath: string;
  readonly hasValuesYaml: boolean;
  readonly hasTemplatesDir: boolean;
}

export interface DetailedInfrastructureReport {
  readonly intelligence: InfrastructureIntelligence;
  readonly composeDetails: readonly ComposeFileSummary[];
  readonly kubernetesResources: readonly KubernetesResourceSummary[];
  readonly helmCharts: readonly HelmChartSummary[];
  readonly processTypes: readonly string[];
}

const RESERVED_COMPOSE_PROPERTIES = new Set([
  "build",
  "image",
  "command",
  "container_name",
  "depends_on",
  "deploy",
  "entrypoint",
  "env_file",
  "environment",
  "expose",
  "healthcheck",
  "hostname",
  "init",
  "labels",
  "logging",
  "network_mode",
  "networks",
  "pid",
  "ports",
  "profiles",
  "pull_policy",
  "restart",
  "secrets",
  "shm_size",
  "stdin_open",
  "stop_grace_period",
  "stop_signal",
  "sysctls",
  "tmpfs",
  "tty",
  "ulimits",
  "user",
  "userns_mode",
  "volumes",
  "working_dir"
]);

/**
 * Safely parses a Docker Compose file to extract services and dependencies without evaluating templates.
 */
export function parseDockerComposeContent(
  content: string,
  relPath: string
): ComposeFileSummary {
  const services: ComposeServiceSummary[] = [];
  const lines = content.split(/\r?\n/);

  let inServices = false;
  let currentService: {
    name: string;
    image: string | null;
    buildContext: string | null;
    dependsOn: string[];
    envKeys: string[];
  } | null = null;
  let inDependsOn = false;
  let inEnvironment = false;
  let baseIndent = 0;

  for (const rawLine of lines) {
    // Strip trailing comment
    let line = rawLine;
    const commentIdx = line.indexOf("#");
    if (commentIdx >= 0) {
      line = line.substring(0, commentIdx);
    }
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Detect root `services:` key
    if (/^services:\s*$/i.test(trimmed)) {
      inServices = true;
      inDependsOn = false;
      inEnvironment = false;
      continue;
    }

    // If another top-level key is encountered, leave `services:`
    if (inServices && /^[a-zA-Z0-9_-]+:\s*$/i.test(trimmed) && !rawLine.startsWith(" ") && !rawLine.startsWith("\t")) {
      inServices = false;
      if (currentService) {
        services.push({
          name: currentService.name,
          image: currentService.image,
          buildContext: currentService.buildContext,
          dependsOn: currentService.dependsOn,
          environmentKeys: currentService.envKeys
        });
        currentService = null;
      }
      continue;
    }

    if (inServices) {
      // Check for service name (indented by 2 or 4 spaces, not a reserved property name, and matching baseIndent)
      const serviceHeaderMatch = /^(\s{2,4})([a-zA-Z0-9_-]+):\s*$/.exec(line);
      const isReserved =
        serviceHeaderMatch && serviceHeaderMatch[2]
          ? RESERVED_COMPOSE_PROPERTIES.has(serviceHeaderMatch[2])
          : false;
      const indentLen =
        serviceHeaderMatch && serviceHeaderMatch[1] ? serviceHeaderMatch[1].length : 0;
      const isSubIndent = currentService !== null && indentLen > baseIndent;

      if (serviceHeaderMatch && serviceHeaderMatch[2] && !isReserved && !isSubIndent) {
        if (currentService) {
          services.push({
            name: currentService.name,
            image: currentService.image,
            buildContext: currentService.buildContext,
            dependsOn: currentService.dependsOn,
            environmentKeys: currentService.envKeys
          });
        }
        baseIndent = indentLen;
        currentService = {
          name: serviceHeaderMatch[2],
          image: null,
          buildContext: null,
          dependsOn: [],
          envKeys: []
        };
        inDependsOn = false;
        inEnvironment = false;
        continue;
      }

      if (currentService) {
        // Build context: build: . or build: context: ...
        const buildMatch = /^build:\s*(?:context:\s*)?["']?([^"'\s]+)["']?/.exec(trimmed);
        if (buildMatch && buildMatch[1]) {
          currentService.buildContext = buildMatch[1];
          inDependsOn = false;
          inEnvironment = false;
          continue;
        }

        // Image: image: redis:alpine
        const imageMatch = /^image:\s*["']?([^"'\s]+)["']?/.exec(trimmed);
        if (imageMatch && imageMatch[1]) {
          currentService.image = imageMatch[1];
          inDependsOn = false;
          inEnvironment = false;
          continue;
        }

        // depends_on:
        if (/^depends_on:\s*$/.test(trimmed)) {
          inDependsOn = true;
          inEnvironment = false;
          continue;
        }

        // environment:
        if (/^environment:\s*$/.test(trimmed)) {
          inEnvironment = true;
          inDependsOn = false;
          continue;
        }

        // Inside depends_on list: - redis or redis: ...
        if (inDependsOn) {
          const depItemMatch = /^\s*-\s*["']?([a-zA-Z0-9_-]+)["']?/.exec(trimmed);
          if (depItemMatch && depItemMatch[1]) {
            currentService.dependsOn.push(depItemMatch[1]);
            continue;
          } else if (/^\s*([a-zA-Z0-9_-]+):\s*$/.exec(trimmed)) {
            const mapMatch = /^\s*([a-zA-Z0-9_-]+):/.exec(trimmed);
            if (mapMatch && mapMatch[1] && mapMatch[1] !== "condition") {
              currentService.dependsOn.push(mapMatch[1]);
              continue;
            }
          } else {
            inDependsOn = false;
          }
        }

        // Inside environment list: - PORT=3000 or - PORT
        if (inEnvironment) {
          const envItemMatch = /^\s*-\s*([A-Za-z0-9_]+)(?:=.*)?$/.exec(trimmed);
          if (envItemMatch && envItemMatch[1]) {
            currentService.envKeys.push(envItemMatch[1]);
            continue;
          } else if (/^\s*([A-Za-z0-9_]+):\s*(?:.*)?$/.exec(trimmed)) {
            const mapEnv = /^\s*([A-Za-z0-9_]+):/.exec(trimmed);
            if (mapEnv && mapEnv[1]) {
              currentService.envKeys.push(mapEnv[1]);
              continue;
            }
          } else {
            inEnvironment = false;
          }
        }
      }
    }
  }

  if (currentService) {
    services.push({
      name: currentService.name,
      image: currentService.image,
      buildContext: currentService.buildContext,
      dependsOn: currentService.dependsOn,
      environmentKeys: currentService.envKeys
    });
  }

  return { filePath: relPath, services };
}

/**
 * Safely inspects a YAML file to see if it is a valid Kubernetes manifest.
 * Strictly avoids reading or exposing Secret values.
 */
export function inspectKubernetesYamlContent(
  content: string,
  relPath: string
): readonly KubernetesResourceSummary[] {
  const recognizedKinds = new Set([
    "Deployment",
    "StatefulSet",
    "DaemonSet",
    "Job",
    "CronJob",
    "Pod",
    "Service",
    "Ingress",
    "ConfigMap",
    "Secret",
    "Namespace",
    "PersistentVolumeClaim",
    "HorizontalPodAutoscaler"
  ]);

  const docs = content.split(/^---/m);
  const resources: KubernetesResourceSummary[] = [];

  for (const doc of docs) {
    const trimmed = doc.trim();
    if (!trimmed) continue;

    const apiVersionMatch = /^apiVersion:\s*["']?([^"'\s#]+)["']?/m.exec(trimmed);
    const kindMatch = /^kind:\s*["']?([^"'\s#]+)["']?/m.exec(trimmed);

    if (apiVersionMatch && kindMatch && kindMatch[1]) {
      const kind = kindMatch[1];
      if (recognizedKinds.has(kind)) {
        // Extract metadata name
        let resourceName: string | null = null;
        let namespace: string | null = null;

        const nameMatch = /^\s+name:\s*["']?([^"'\s#]+)["']?/m.exec(trimmed);
        if (nameMatch && nameMatch[1]) {
          resourceName = nameMatch[1];
        }

        const nsMatch = /^\s+namespace:\s*["']?([^"'\s#]+)["']?/m.exec(trimmed);
        if (nsMatch && nsMatch[1]) {
          namespace = nsMatch[1];
        }

        resources.push({
          kind,
          apiVersion: apiVersionMatch[1] ?? "v1",
          name: resourceName,
          namespace,
          filePath: relPath,
          isSecret: kind.toLowerCase() === "secret"
        });
      }
    }
  }

  return resources;
}

/**
 * Safely parses a Helm Chart.yaml file.
 */
export function parseHelmChartYaml(
  content: string,
  chartFilePath: string,
  dirPath: string
): HelmChartSummary | null {
  const nameMatch = /^name:\s*["']?([^"'\s#]+)["']?/m.exec(content);
  if (!nameMatch || !nameMatch[1]) {
    return null;
  }

  const verMatch = /^version:\s*["']?([^"'\s#]+)["']?/m.exec(content);
  const appVerMatch = /^appVersion:\s*["']?([^"'\s#]+)["']?/m.exec(content);
  const descMatch = /^description:\s*["']?([^"'\n#]+)["']?/m.exec(content);

  const chartDir = path.dirname(chartFilePath);
  const hasValuesYaml = safeFileExists(path.join(dirPath, chartDir, "values.yaml"));
  const hasTemplatesDir = safeDirectoryExists(path.join(dirPath, chartDir, "templates"));

  return {
    name: nameMatch[1],
    version: verMatch && verMatch[1] ? verMatch[1] : null,
    appVersion: appVerMatch && appVerMatch[1] ? appVerMatch[1] : null,
    description: descMatch && descMatch[1] ? descMatch[1].trim() : null,
    chartFilePath,
    hasValuesYaml,
    hasTemplatesDir
  };
}

/**
 * Extracts declared variable names from environment template files (.env.example, .env.template, .env.sample).
 * Strictly forbids opening or reading actual .env files.
 */
export function extractEnvironmentTemplateKeys(rootDir: string): {
  readonly envFilesPresent: readonly string[];
  readonly templateFilesPresent: readonly string[];
  readonly declaredVariableKeys: readonly string[];
} {
  const envFilesPresent: string[] = [];
  const templateFilesPresent: string[] = [];
  const declaredVariableKeys = new Set<string>();

  try {
    const entries = fs.readdirSync(rootDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile()) {
        const name = entry.name;
        if (/^\.env(\..+)?$/i.test(name)) {
          if (/^\.env\.(example|sample|template)$/i.test(name)) {
            templateFilesPresent.push(name);
            const readRes = safeReadTextFile(path.join(rootDir, name));
            if (readRes.ok && readRes.content) {
              const lines = readRes.content.split(/\r?\n/);
              for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed || trimmed.startsWith("#")) continue;
                const keyMatch = /^([A-Za-z0-9_]+)\s*=/.exec(trimmed);
                if (keyMatch && keyMatch[1]) {
                  declaredVariableKeys.add(keyMatch[1]);
                }
              }
            }
          } else {
            // Real env file: record filename presence only; NEVER read contents
            envFilesPresent.push(name);
          }
        }
      }
    }
  } catch {
    // Fail-closed
  }

  return {
    envFilesPresent: envFilesPresent.sort(),
    templateFilesPresent: templateFilesPresent.sort(),
    declaredVariableKeys: Array.from(declaredVariableKeys).sort()
  };
}

/**
 * Discovers and inspects all infrastructure assets in the repository:
 * Dockerfiles, Docker Compose, Kubernetes manifests, Helm charts, Procfile, and Nginx.
 */
export function discoverInfrastructure(rootDir: string): DetailedInfrastructureReport {
  const resolvedRoot = path.resolve(rootDir);
  const dockerfiles: string[] = [];
  const composeFiles: string[] = [];
  const composeDetails: ComposeFileSummary[] = [];
  const kubernetesResources: KubernetesResourceSummary[] = [];
  const kubernetesPaths: string[] = [];
  const helmCharts: HelmChartSummary[] = [];
  const processTypes: string[] = [];
  let hasProcfile = false;
  let hasNginxConfig = false;

  const candidateDirs: string[] = [resolvedRoot];

  // Include standard infrastructure and app subdirectories
  const searchSubdirs = [
    "apps",
    "services",
    "packages",
    "workers",
    "k8s",
    "kubernetes",
    "deploy",
    "deployments",
    "manifests",
    "helm",
    "charts",
    "chart",
    "docker",
    "nginx",
    "conf.d"
  ];

  for (const sub of searchSubdirs) {
    const subAbs = path.join(resolvedRoot, sub);
    if (safeDirectoryExists(subAbs)) {
      candidateDirs.push(subAbs);
      try {
        const nested = fs.readdirSync(subAbs, { withFileTypes: true });
        for (const n of nested) {
          if (n.isDirectory() && !IGNORED_DIRECTORIES.has(n.name) && !n.name.startsWith(".")) {
            candidateDirs.push(path.join(subAbs, n.name));
          }
        }
      } catch {
        // Skip inaccessible folder
      }
    }
  }

  for (const dir of candidateDirs) {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isFile()) continue;

      const fullPath = path.join(dir, entry.name);
      const relPath = normalizeRelativePath(path.relative(resolvedRoot, fullPath));
      const lowerName = entry.name.toLowerCase();

      // 1. Dockerfile & Variants
      if (
        lowerName === "dockerfile" ||
        lowerName.startsWith("dockerfile.") ||
        lowerName.endsWith(".dockerfile")
      ) {
        dockerfiles.push(relPath);
      }

      // 2. Docker Compose
      if (
        lowerName === "docker-compose.yml" ||
        lowerName === "docker-compose.yaml" ||
        lowerName === "compose.yml" ||
        lowerName === "compose.yaml" ||
        lowerName.startsWith("docker-compose.") ||
        lowerName.startsWith("compose.")
      ) {
        composeFiles.push(relPath);
        const readRes = safeReadTextFile(fullPath);
        if (readRes.ok && readRes.content) {
          composeDetails.push(parseDockerComposeContent(readRes.content, relPath));
        }
      }

      // 3. Helm Chart.yaml
      if (lowerName === "chart.yaml" || lowerName === "chart.yml") {
        const readRes = safeReadTextFile(fullPath);
        if (readRes.ok && readRes.content) {
          const chart = parseHelmChartYaml(readRes.content, relPath, resolvedRoot);
          if (chart) helmCharts.push(chart);
        }
      }

      // 4. Kubernetes Manifests (YAML files that contain apiVersion and recognized kind)
      if (
        (lowerName.endsWith(".yaml") || lowerName.endsWith(".yml")) &&
        lowerName !== "docker-compose.yml" &&
        lowerName !== "docker-compose.yaml" &&
        lowerName !== "compose.yml" &&
        lowerName !== "compose.yaml" &&
        lowerName !== "chart.yaml" &&
        lowerName !== "chart.yml" &&
        lowerName !== "values.yaml" &&
        lowerName !== "values.yml" &&
        lowerName !== "pnpm-workspace.yaml"
      ) {
        const readRes = safeReadTextFile(fullPath);
        if (readRes.ok && readRes.content) {
          const k8sSummaries = inspectKubernetesYamlContent(readRes.content, relPath);
          if (k8sSummaries.length > 0) {
            kubernetesResources.push(...k8sSummaries);
            if (!kubernetesPaths.includes(relPath)) {
              kubernetesPaths.push(relPath);
            }
          }
        }
      }

      // 5. Procfile
      if (entry.name === "Procfile" || entry.name.startsWith("Procfile.")) {
        hasProcfile = true;
        const readRes = safeReadTextFile(fullPath);
        if (readRes.ok && readRes.content) {
          const lines = readRes.content.split(/\r?\n/);
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith("#")) continue;
            const pMatch = /^([A-Za-z0-9_-]+):/.exec(trimmed);
            if (pMatch && pMatch[1]) {
              processTypes.push(pMatch[1]);
            }
          }
        }
      }

      // 6. Nginx Config
      if (
        lowerName === "nginx.conf" ||
        lowerName.endsWith(".nginx.conf") ||
        (dir.includes("nginx") && lowerName.endsWith(".conf"))
      ) {
        hasNginxConfig = true;
      }
    }
  }

  // 7. Extract Environment Templates
  const envConfig = extractEnvironmentTemplateKeys(resolvedRoot);

  // Evidence synthesis
  const matchedFiles: string[] = [];
  const rationaleParts: string[] = [];

  if (dockerfiles.length > 0) {
    matchedFiles.push(...dockerfiles);
    rationaleParts.push(`Dockerfile(s): ${dockerfiles.join(", ")}`);
  }
  if (composeFiles.length > 0) {
    matchedFiles.push(...composeFiles);
    rationaleParts.push(`Docker Compose: ${composeFiles.join(", ")}`);
  }
  if (kubernetesPaths.length > 0) {
    matchedFiles.push(...kubernetesPaths);
    rationaleParts.push(`Kubernetes manifests (${kubernetesResources.length} resources)`);
  }
  if (helmCharts.length > 0) {
    matchedFiles.push(...helmCharts.map((h) => h.chartFilePath));
    rationaleParts.push(`Helm chart: ${helmCharts.map((h) => h.name).join(", ")}`);
  }
  if (hasProcfile) {
    matchedFiles.push("Procfile");
    rationaleParts.push("Procfile");
  }
  if (hasNginxConfig) {
    matchedFiles.push("nginx.conf");
    rationaleParts.push("Nginx configuration");
  }

  const evidence: DetectionEvidence = {
    confidence: matchedFiles.length > 0 ? "high" : "low",
    rationale:
      rationaleParts.length > 0
        ? `Detected infrastructure: ${rationaleParts.join("; ")}`
        : "No containerization or deployment infrastructure detected",
    matchedFiles
  };

  const intelligence: InfrastructureIntelligence = {
    docker: {
      hasDockerfile: dockerfiles.length > 0,
      dockerfiles: dockerfiles.sort(),
      hasDockerCompose: composeFiles.length > 0,
      composeFiles: composeFiles.sort()
    },
    kubernetes: {
      detected: kubernetesResources.length > 0,
      manifestPaths: kubernetesPaths.sort(),
      hasHelmChart: helmCharts.length > 0
    },
    process: {
      hasProcfile,
      hasNginxConfig
    },
    envConfiguration: envConfig,
    evidence
  };

  return {
    intelligence,
    composeDetails,
    kubernetesResources,
    helmCharts,
    processTypes
  };
}
