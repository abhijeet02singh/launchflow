import path from "node:path";
import type {
  ConfidenceLevel,
  DetectedBaaSComponent,
  DetectedDatabaseComponent,
  DetectedProjectComponent,
  InfrastructureIntelligence,
  MonorepoWorkspaceIntelligence,
  ProjectIntelligenceReport,
  ProviderIntegrationState,
  SupportedBaaSType,
  SupportedComponentFramework,
  SupportedDatabaseType,
  WorkspaceSubprojectInfo
} from "@launchflow/core";
import { discoverComponents, type DiscoverComponentsOptions } from "./component-scanner.js";
import { discoverDatabases } from "./database-detector.js";
import { discoverInfrastructure } from "./infra-detector.js";
import { discoverMonorepoIntelligence } from "./monorepo-detector.js";
import {
  discoverProviderIntegrations,
  type ProviderDetectorOptions
} from "./provider-detector.js";

export interface SynthesizeProjectIntelligenceOptions {
  readonly componentOptions?: DiscoverComponentsOptions | undefined;
  readonly providerOptions?: ProviderDetectorOptions | undefined;
  readonly subprojects?: readonly WorkspaceSubprojectInfo[] | undefined;
}

/**
 * Normalizes relative paths to forward slashes deterministically.
 */
function normalizePath(rawPath: string): string {
  if (!rawPath || rawPath === "." || rawPath === "./") return ".";
  return rawPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "") || ".";
}

/**
 * Deduplicates and sorts components deterministically.
 */
function deduplicateComponents(
  components: readonly DetectedProjectComponent[]
): readonly DetectedProjectComponent[] {
  const byPath = new Map<string, DetectedProjectComponent>();

  for (const comp of components) {
    const key = `${normalizePath(comp.relativePath)}:${comp.role}:${comp.framework}`;
    const existing = byPath.get(key);
    if (!existing) {
      byPath.set(key, {
        ...comp,
        relativePath: normalizePath(comp.relativePath)
      });
    } else {
      const confidenceRank: Record<ConfidenceLevel, number> = { high: 3, medium: 2, low: 1 };
      if (confidenceRank[comp.evidence.confidence] > confidenceRank[existing.evidence.confidence]) {
        byPath.set(key, {
          ...comp,
          relativePath: normalizePath(comp.relativePath)
        });
      }
    }
  }

  return Array.from(byPath.values()).sort((a, b) => {
    const aRoot = a.relativePath === "." || a.id === "root";
    const bRoot = b.relativePath === "." || b.id === "root";
    if (aRoot !== bRoot) return aRoot ? -1 : 1;
    return a.relativePath.localeCompare(b.relativePath) || a.id.localeCompare(b.id);
  });
}

/**
 * Deduplicates and sorts database detections deterministically.
 */
function deduplicateDatabases(
  databases: readonly DetectedDatabaseComponent[]
): readonly DetectedDatabaseComponent[] {
  const byKey = new Map<string, DetectedDatabaseComponent>();

  for (const db of databases) {
    const key = `${db.databaseType}:${normalizePath(db.relativePath)}:${db.ormOrClients.join(",")}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        ...db,
        relativePath: normalizePath(db.relativePath)
      });
    } else {
      const confidenceRank: Record<ConfidenceLevel, number> = { high: 3, medium: 2, low: 1 };
      if (confidenceRank[db.evidence.confidence] > confidenceRank[existing.evidence.confidence]) {
        byKey.set(key, {
          ...db,
          relativePath: normalizePath(db.relativePath)
        });
      }
    }
  }

  return Array.from(byKey.values()).sort(
    (a, b) => a.databaseType.localeCompare(b.databaseType) || a.relativePath.localeCompare(b.relativePath)
  );
}

/**
 * Deduplicates BaaS detections deterministically.
 */
function deduplicateBaaS(baas: readonly DetectedBaaSComponent[]): readonly DetectedBaaSComponent[] {
  const byProvider = new Map<SupportedBaaSType, DetectedBaaSComponent>();
  for (const b of baas) {
    const existing = byProvider.get(b.provider);
    if (!existing) {
      byProvider.set(b.provider, b);
    } else {
      const confidenceRank: Record<ConfidenceLevel, number> = { high: 3, medium: 2, low: 1 };
      if (confidenceRank[b.evidence.confidence] > confidenceRank[existing.evidence.confidence]) {
        byProvider.set(b.provider, b);
      }
    }
  }
  return Array.from(byProvider.values()).sort((a, b) => a.provider.localeCompare(b.provider));
}

/**
 * Formulates actionable infrastructure and architecture gaps based on synthesized findings.
 */
function evaluateIntelligenceGaps(
  components: readonly DetectedProjectComponent[],
  databases: readonly DetectedDatabaseComponent[],
  baas: readonly DetectedBaaSComponent[],
  infra: InfrastructureIntelligence,
  providers: readonly ProviderIntegrationState[]
): ProjectIntelligenceReport["gaps"] {
  const gaps: Array<{
    readonly domain: "frontend" | "backend" | "database" | "cicd" | "infrastructure" | "mobile";
    readonly severity: "info" | "warning" | "blocking";
    readonly description: string;
    readonly suggestion: string;
  }> = [];

  // 1. CI/CD & Hosting Gaps
  const hasConfiguredProvider = providers.some((p) => p.configStatus === "configured");
  if (!hasConfiguredProvider) {
    gaps.push({
      domain: "cicd",
      severity: "info",
      description: "No CI/CD or hosting provider configuration detected.",
      suggestion: "Run `launchflow init` to generate automated deployment workflows."
    });
  }

  const ghActions = providers.find((p) => p.provider === "github-actions");
  if (ghActions?.configStatus === "detected-unconfigured") {
    gaps.push({
      domain: "cicd",
      severity: "warning",
      description: ".github/workflows directory exists but contains no workflow manifests.",
      suggestion: "Add GitHub Actions workflow files to automate project CI/CD."
    });
  }

  // 2. Database Gaps
  for (const db of databases) {
    if (db.configStatus === "missing" || db.configStatus === "detected-unconfigured") {
      gaps.push({
        domain: "database",
        severity: "warning",
        description: `Database '${db.databaseType}' has ${db.configStatus} configuration status.`,
        suggestion: `Ensure schema, migrations, or client initialization for ${db.databaseType} are properly configured.`
      });
    }

    if (db.envKeyReferences.length > 0 && infra.envConfiguration.declaredVariableKeys.length > 0) {
      for (const envKey of db.envKeyReferences) {
        if (!infra.envConfiguration.declaredVariableKeys.includes(envKey)) {
          gaps.push({
            domain: "database",
            severity: "info",
            description: `Database '${db.databaseType}' references environment variable '${envKey}', but it is not declared in template files.`,
            suggestion: `Add ${envKey} to .env.example or .env.template for documentation.`
          });
        }
      }
    }
  }

  // 3. Infrastructure & Containerization Gaps
  const backendComponents = components.filter((c) => c.role === "backend");
  if (backendComponents.length > 0 && !infra.docker.hasDockerfile && !infra.docker.hasDockerCompose) {
    gaps.push({
      domain: "infrastructure",
      severity: "info",
      description: "Backend service detected without Dockerfile or Docker Compose configuration.",
      suggestion: "Add a Dockerfile or compose.yaml to enable containerized packaging."
    });
  }

  // 4. Mobile Gaps
  const mobileComponents = components.filter((c) => c.role === "mobile");
  const easProvider = providers.find((p) => p.provider === "expo-eas");
  if (mobileComponents.length > 0 && easProvider?.configStatus !== "configured") {
    gaps.push({
      domain: "mobile",
      severity: "warning",
      description: "Mobile application detected without EAS build configuration (eas.json).",
      suggestion: "Run `eas init` or configure eas.json to enable automated Android/iOS builds."
    });
  }

  return gaps;
}

/**
 * Canonical Evidence Synthesizer for LaunchFlow.
 * Consolidates component, database, BaaS, infrastructure, monorepo, and provider discoveries
 * into a unified, deterministic `ProjectIntelligenceReport`.
 */
export function synthesizeProjectIntelligence(
  rootDir: string,
  options: SynthesizeProjectIntelligenceOptions = {}
): ProjectIntelligenceReport {
  const targetDir = path.resolve(rootDir);

  // 1. Discover Project Components
  const rawComponents = discoverComponents(targetDir, options.componentOptions);
  const components = deduplicateComponents(rawComponents);

  // 2. Discover Databases and BaaS
  const dbDiscovery = discoverDatabases(targetDir);
  const databases = deduplicateDatabases(dbDiscovery.databases);
  const baas = deduplicateBaaS(dbDiscovery.baas);

  // 3. Discover Infrastructure
  const infraDiscovery = discoverInfrastructure(targetDir);
  const infrastructure = infraDiscovery.intelligence;

  // 4. Discover Monorepo Intelligence
  const monorepo = discoverMonorepoIntelligence(targetDir);

  // 5. Discover Provider Integrations
  const providers = discoverProviderIntegrations(targetDir, options.providerOptions);

  // 6. Compute High-Level Summary
  let primaryFrontend: SupportedComponentFramework | "none" = "none";
  let primaryBackend: SupportedComponentFramework | "none" = "none";

  const frontendComponents = components.filter((c) => c.role === "frontend");
  const specializedFrontend = frontendComponents.find(
    (c) => c.framework !== "static-web" && c.framework !== "unknown"
  );
  const rootFrontend =
    frontendComponents.find((c) => c.relativePath === "." || c.id === "root") ?? frontendComponents[0];
  const chosenFrontend = specializedFrontend ?? rootFrontend;
  if (chosenFrontend && chosenFrontend.framework !== "unknown") {
    primaryFrontend = chosenFrontend.framework;
  }

  const backendComponents = components.filter((c) => c.role === "backend");
  const specializedBackend = backendComponents.find(
    (c) => c.framework !== "nodejs" && c.framework !== "unknown"
  );
  const rootBackend =
    backendComponents.find((c) => c.relativePath === "." || c.id === "root") ?? backendComponents[0];
  const chosenBackend = specializedBackend ?? rootBackend;
  if (chosenBackend && chosenBackend.framework !== "unknown") {
    primaryBackend = chosenBackend.framework;
  }

  const detectedDatabases: SupportedDatabaseType[] = Array.from(
    new Set(databases.map((db) => db.databaseType))
  ).sort();

  // 7. Gap Analysis
  const gaps = evaluateIntelligenceGaps(components, databases, baas, infrastructure, providers);

  return {
    schemaVersion: "1.0.0",
    analyzedAt: new Date().toISOString(),
    summary: {
      primaryFrontend,
      primaryBackend,
      totalComponents: components.length,
      detectedDatabases
    },
    components,
    databases,
    baas,
    infrastructure,
    monorepo,
    providers,
    gaps
  };
}
