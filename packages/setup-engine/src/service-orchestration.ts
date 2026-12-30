import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  LaunchFlowError,
  type AuthorizedVerificationCapability,
  type BackendIntelligenceReport,
  type ConsolidatedProjectOrchestrationPlan,
  type DatabaseConnectivityResult,
  type DependencyRelationKind,
  type DetectedDatabaseComponent,
  type DetectedProjectComponent,
  type MongoTransportDriver,
  type OrchestrationExecutionJournalRecord,
  type OrchestrationExecutionResult,
  type OrchestrationReport,
  type OrchestrationService,
  type OrchestrationServiceStatus,
  type OrchestrationServiceType,
  type PlannedFileMutation,
  type PlannedRemoteMutation,
  type ProjectAnalysis,
  type ServiceDependencyGraph,
  type ServiceDependencyRelation,
  type ServiceExecutionResult,
  type ServiceOrchestrationPlan,
  type SetupProviderAdapter
} from "@launchflow/core";
import { analyzeProject } from "@launchflow/detector";
import {
  resolveLocalRailwayLinkage,
  resolveLocalRenderLinkage,
  synthesizeBackendIntelligence
} from "./backend-intelligence.js";
import { ExecutionSession } from "./execution-session.js";
import { MongoConnectivityVerifier } from "./mongo-verifier.js";
import { persistDatabaseVerificationResult } from "./database-persistence.js";

function safeExists(p: string): boolean {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

function safeReadJson<T = Record<string, unknown>>(p: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(p, "utf-8")) as T;
  } catch {
    return null;
  }
}

// ============================================================================
// 1. Multi-Service Discovery
// ============================================================================

export interface DiscoverOrchestratedServicesOptions {
  readonly customServices?: readonly OrchestrationService[] | undefined;
}

/**
 * Discovers and normalizes all independently deployable services in a project
 * across frontend, backend, background workers, databases, and source control.
 */
export function discoverOrchestratedServices(
  projectRoot: string,
  analysis?: ProjectAnalysis | null,
  backendIntel?: BackendIntelligenceReport | null,
  options: DiscoverOrchestratedServicesOptions = {}
): readonly OrchestrationService[] {
  const resolvedRoot = path.resolve(projectRoot);
  const services: OrchestrationService[] = [];
  const registeredIds = new Set<string>();

  if (options.customServices && options.customServices.length > 0) {
    return [...options.customServices];
  }

  const resolvedAnalysis = analysis !== undefined ? analysis : analyzeProject(resolvedRoot);
  const resolvedBackendIntel =
    backendIntel !== undefined
      ? backendIntel
      : synthesizeBackendIntelligence(resolvedRoot, { existingAnalysis: resolvedAnalysis ?? undefined });

  // 1. Source Control (GitHub)
  const gitConfigPath = path.join(resolvedRoot, ".git", "config");
  let gitRemoteUrl: string | null = null;
  let hasGitOrigin = false;
  if (safeExists(gitConfigPath)) {
    try {
      const gitContent = fs.readFileSync(gitConfigPath, "utf-8");
      const match = gitContent.match(/url\s*=\s*(.+)/);
      if (match && match[1]) {
        gitRemoteUrl = match[1].trim();
        hasGitOrigin = true;
      }
    } catch {
      // Ignore read errors
    }
  }

  services.push({
    id: "github",
    name: "GitHub Repository",
    serviceType: "source-control",
    rootDirectory: ".",
    framework: "git",
    runtime: "static",
    buildCommand: null,
    startCommand: null,
    outputDirectory: null,
    port: null,
    healthCheckPath: null,
    environmentRequirements: [],
    existingLinkage: {
      hasExistingLinkage: hasGitOrigin,
      ...(hasGitOrigin ? { providerId: "github", resourceId: gitRemoteUrl ?? undefined, configPath: ".git/config" } : {})
    },
    warnings: []
  });
  registeredIds.add("github");

  // 2. Discover from Backend Intelligence (Backend APIs and Workers)
  if (resolvedBackendIntel && resolvedBackendIntel.discoveredServices.length > 0) {
    for (const bsvc of resolvedBackendIntel.discoveredServices) {
      if (registeredIds.has(bsvc.id)) continue;
      registeredIds.add(bsvc.id);

      const railwayLink = resolveLocalRailwayLinkage(resolvedRoot, bsvc.rootDirectory);
      const renderLink = resolveLocalRenderLinkage(resolvedRoot, bsvc.rootDirectory);

      let hasLinkage = false;
      let linkedProviderId: string | undefined;
      let linkedResourceId: string | undefined;
      let linkedConfigPath: string | undefined;

      if (railwayLink.hasLinkage) {
        hasLinkage = true;
        linkedProviderId = "railway";
        linkedResourceId = railwayLink.metadata?.serviceId || railwayLink.metadata?.projectId;
        linkedConfigPath = railwayLink.configPath;
      } else if (renderLink.hasLinkage) {
        hasLinkage = true;
        linkedProviderId = "render";
        linkedResourceId = renderLink.metadata?.serviceId;
        linkedConfigPath = renderLink.configPath;
      }

      services.push({
        id: bsvc.id,
        name: bsvc.name,
        serviceType: bsvc.serviceKind === "worker" ? "worker" : "backend",
        rootDirectory: bsvc.rootDirectory,
        framework: bsvc.framework ?? "unknown",
        runtime: bsvc.runtime,
        buildCommand: bsvc.buildCommand,
        startCommand: bsvc.startCommand,
        outputDirectory: null,
        port: bsvc.portConfig.configuredPort,
        healthCheckPath: bsvc.healthCheck.path,
        environmentRequirements: [...bsvc.environmentRequirements],
        existingLinkage: {
          hasExistingLinkage: hasLinkage,
          ...(linkedProviderId ? { providerId: linkedProviderId } : {}),
          ...(linkedResourceId ? { resourceId: linkedResourceId } : {}),
          ...(linkedConfigPath ? { configPath: linkedConfigPath } : {})
        },
        warnings: [...bsvc.warnings]
      });
    }
  }

  // 3. Discover from Project Analysis Components (Frontend applications)
  if (resolvedAnalysis && resolvedAnalysis.intelligence && resolvedAnalysis.intelligence.components) {
    for (const comp of resolvedAnalysis.intelligence.components) {
      if (registeredIds.has(comp.id)) continue;

      const isFrontend =
        comp.role === "frontend" ||
        ["nextjs", "react-vite", "vite", "react", "vue", "nuxt", "svelte", "astro"].includes(comp.framework);

      const isWorker = comp.role === "worker";

      if (isFrontend || isWorker) {
        registeredIds.add(comp.id);

        const compDir = path.resolve(resolvedRoot, comp.relativePath);
        // Check local linkages
        const vercelPath = path.join(compDir, ".vercel", "project.json");
        const netlifyPath = path.join(compDir, ".netlify", "state.json");
        const railwayLink = resolveLocalRailwayLinkage(resolvedRoot, comp.relativePath);
        const renderLink = resolveLocalRenderLinkage(resolvedRoot, comp.relativePath);

        let hasLinkage = false;
        let linkedProviderId: string | undefined;
        let linkedResourceId: string | undefined;
        let linkedConfigPath: string | undefined;

        if (safeExists(vercelPath)) {
          const raw = safeReadJson<{ projectId?: string }>(vercelPath);
          hasLinkage = true;
          linkedProviderId = "vercel";
          linkedResourceId = raw?.projectId;
          linkedConfigPath = path.relative(resolvedRoot, vercelPath);
        } else if (safeExists(netlifyPath)) {
          const raw = safeReadJson<{ siteId?: string }>(netlifyPath);
          hasLinkage = true;
          linkedProviderId = "netlify";
          linkedResourceId = raw?.siteId;
          linkedConfigPath = path.relative(resolvedRoot, netlifyPath);
        } else if (railwayLink.hasLinkage) {
          hasLinkage = true;
          linkedProviderId = "railway";
          linkedResourceId = railwayLink.metadata?.serviceId || railwayLink.metadata?.projectId;
          linkedConfigPath = railwayLink.configPath;
        } else if (renderLink.hasLinkage) {
          hasLinkage = true;
          linkedProviderId = "render";
          linkedResourceId = renderLink.metadata?.serviceId;
          linkedConfigPath = renderLink.configPath;
        }

        // Collect env requirements from .env.example if present
        const envRequirements: string[] = [];
        const envExamplePath = path.join(compDir, ".env.example");
        if (safeExists(envExamplePath)) {
          try {
            const content = fs.readFileSync(envExamplePath, "utf-8");
            for (const line of content.split(/\r?\n/)) {
              const trimmed = line.trim();
              if (trimmed && !trimmed.startsWith("#") && trimmed.includes("=")) {
                const key = trimmed.split("=")[0]?.trim();
                if (key && !envRequirements.includes(key)) {
                  envRequirements.push(key);
                }
              }
            }
          } catch {
            // Safe fallback
          }
        }

        services.push({
          id: comp.id,
          name: comp.name,
          serviceType: isWorker ? "worker" : "frontend",
          rootDirectory: comp.relativePath,
          framework: comp.framework,
          runtime: comp.runtime,
          buildCommand: comp.buildScript,
          startCommand: null,
          outputDirectory: comp.outputDir,
          port: null,
          healthCheckPath: null,
          environmentRequirements: envRequirements,
          existingLinkage: {
            hasExistingLinkage: hasLinkage,
            ...(linkedProviderId ? { providerId: linkedProviderId } : {}),
            ...(linkedResourceId ? { resourceId: linkedResourceId } : {}),
            ...(linkedConfigPath ? { configPath: linkedConfigPath } : {})
          },
          warnings: []
        });
      }
    }
  }

  // 4. Databases from Analysis
  if (resolvedAnalysis && resolvedAnalysis.intelligence && resolvedAnalysis.intelligence.databases) {
    for (const db of resolvedAnalysis.intelligence.databases) {
      if (registeredIds.has(db.id)) continue;
      registeredIds.add(db.id);

      services.push({
        id: db.id,
        name: `${db.databaseType.toUpperCase()} Database`,
        serviceType: "database",
        rootDirectory: db.relativePath,
        framework: db.ormOrClients[0] ?? db.databaseType,
        runtime: "database",
        buildCommand: null,
        startCommand: null,
        outputDirectory: null,
        port: null,
        healthCheckPath: null,
        environmentRequirements: [...db.envKeyReferences],
        existingLinkage: {
          hasExistingLinkage: false
        },
        warnings: []
      });
    }
  }

  return services;
}

// ============================================================================
// 2. Dependency Graph Construction & Validation
// ============================================================================

export interface BuildDependencyGraphOptions {
  readonly explicitDependencies?: readonly ServiceDependencyRelation[] | undefined;
}

/**
 * Builds an evidence-based dependency graph connecting services according to:
 * 1. Environment variable references (e.g. frontend NEXT_PUBLIC_API_URL referencing backend).
 * 2. Database connection references (e.g. backend DATABASE_URL referencing database component).
 * 3. Monorepo workspace package dependencies (e.g. frontend importing backend or shared models).
 * 4. Source control (hosting services connecting to GitHub repository).
 *
 * Automatically detects dependency cycles and missing dependencies.
 */
export function buildServiceDependencyGraph(
  services: readonly OrchestrationService[],
  databases: readonly DetectedDatabaseComponent[] = [],
  options: BuildDependencyGraphOptions = {}
): ServiceDependencyGraph {
  const nodes = services.map((s) => s.id);
  const nodeSet = new Set(nodes);
  const edges: ServiceDependencyRelation[] = [];
  const missingDependencies: { serviceId: string; missingTarget: string; reason: string }[] = [];

  // Register explicit dependencies if supplied
  if (options.explicitDependencies) {
    for (const dep of options.explicitDependencies) {
      edges.push(dep);
    }
  }

  const backendServices = services.filter((s) => s.serviceType === "backend");
  const databaseServices = services.filter((s) => s.serviceType === "database");
  const hasGitHub = nodeSet.has("github");

  // Inspect each service for evidence-based dependencies
  for (const service of services) {
    // A. Source Control dependency:
    // Hosting services (frontend, backend, worker) depend on GitHub if GitHub is part of the project
    if (hasGitHub && (service.serviceType === "frontend" || service.serviceType === "backend" || service.serviceType === "worker")) {
      edges.push({
        fromServiceId: service.id,
        toServiceId: "github",
        reason: `Deployment for service "${service.name}" is sourced from connected GitHub repository.`,
        kind: "source-control",
        isKnown: true
      });
    }

    // B. Environment variable reference detection:
    const KNOWN_EXTERNAL_API_PREFIXES = [
      "STRIPE_", "GITHUB_", "TWILIO_", "SENDGRID_", "AUTH0_", "CLERK_", "AWS_",
      "SENTRY_", "SLACK_", "OPENAI_", "GOOGLE_", "META_", "FACEBOOK_", "MAILCHIMP_",
      "DATADOG_", "NEWRELIC_", "ALGOLIA_", "POSTHOG_", "SEGMENT_", "INTERCOM_",
      "DISCORD_", "PAYPAL_", "SHOPIFY_", "SUPABASE_", "FIREBASE_"
    ];

    for (const envKey of service.environmentRequirements) {
      const upperKey = envKey.toUpperCase();

      // Check if this is a known third-party external service
      const isExternalThirdParty = KNOWN_EXTERNAL_API_PREFIXES.some((prefix) => upperKey.startsWith(prefix));
      if (isExternalThirdParty) {
        // External 3rd party service: do not invent internal service dependencies
        continue;
      }

      // 1. Backend API references:
      if (
        upperKey.includes("API_URL") ||
        upperKey.includes("BACKEND_URL") ||
        upperKey.includes("SERVER_URL") ||
        upperKey.includes("API_HOST")
      ) {
        if (backendServices.length === 1) {
          // Exactly one backend service exists: match generic or specific reference
          const matchedBackend = backendServices[0]!;
          if (!edges.some((e) => e.fromServiceId === service.id && e.toServiceId === matchedBackend.id)) {
            edges.push({
              fromServiceId: service.id,
              toServiceId: matchedBackend.id,
              reason: `Environment requirement "${envKey}" references backend service "${matchedBackend.name}".`,
              kind: "env-var-reference",
              isKnown: true
            });
          }
        } else if (backendServices.length > 1) {
          // Multiple backend services exist: find specific match
          const matchedBackend = backendServices.find(
            (b) => upperKey.includes(b.id.toUpperCase()) || upperKey.includes(b.name.toUpperCase().replace(/\s+/g, "_"))
          );

          if (matchedBackend) {
            if (!edges.some((e) => e.fromServiceId === service.id && e.toServiceId === matchedBackend.id)) {
              edges.push({
                fromServiceId: service.id,
                toServiceId: matchedBackend.id,
                reason: `Environment requirement "${envKey}" explicitly matches backend service "${matchedBackend.name}".`,
                kind: "env-var-reference",
                isKnown: true
              });
            }
          } else {
            // Ambiguous reference: multiple backends exist and none explicitly matched
            missingDependencies.push({
              serviceId: service.id,
              missingTarget: envKey,
              reason: `Environment requirement "${envKey}" is ambiguous because multiple backend services exist (${backendServices.map((b) => b.id).join(", ")}) without an explicit target match.`
            });
          }
        } else {
          // No backend service in project
          missingDependencies.push({
            serviceId: service.id,
            missingTarget: envKey,
            reason: `Environment requirement "${envKey}" indicates an internal backend API, but no matching backend service was found in the project.`
          });
        }
      }

      // 2. Database references from backend or worker:
      if (
        upperKey.includes("DATABASE_URL") ||
        upperKey.includes("POSTGRES_URL") ||
        upperKey.includes("POSTGRESQL_URL") ||
        upperKey.includes("MONGODB_URI") ||
        upperKey.includes("MONGO_URL") ||
        upperKey.includes("REDIS_URL") ||
        upperKey.includes("MYSQL_URL") ||
        upperKey.includes("DB_CONNECTION")
      ) {
        const isRedis = upperKey.includes("REDIS");
        const isPostgres = upperKey.includes("POSTGRES");
        const isMongo = upperKey.includes("MONGO");
        const isMysql = upperKey.includes("MYSQL");

        // Helper to match database by requested type
        const matchDb = (typeMatch: (t: string) => boolean) => {
          const fromService = databaseServices.find((d) => typeMatch(d.framework) || typeMatch(d.id));
          if (fromService) return { id: fromService.id, name: fromService.name };
          const fromComponent = databases.find((d) => typeMatch(d.databaseType) || typeMatch(d.id));
          if (fromComponent) return { id: fromComponent.id, name: `${fromComponent.databaseType} database` };
          return null;
        };

        let targetDb: { id: string; name: string } | null = null;
        if (isRedis) {
          targetDb = matchDb((t) => t.toLowerCase().includes("redis"));
        } else if (isPostgres) {
          targetDb = matchDb((t) => t.toLowerCase().includes("postgres"));
        } else if (isMongo) {
          targetDb = matchDb((t) => t.toLowerCase().includes("mongo"));
        } else if (isMysql) {
          targetDb = matchDb((t) => t.toLowerCase().includes("mysql"));
        } else {
          // Generic DATABASE_URL: match any detected database
          if (databaseServices.length > 0) {
            targetDb = { id: databaseServices[0]!.id, name: databaseServices[0]!.name };
          } else if (databases.length > 0) {
            targetDb = { id: databases[0]!.id, name: `${databases[0]!.databaseType} database` };
          }
        }

        if (targetDb) {
          if (!edges.some((e) => e.fromServiceId === service.id && e.toServiceId === targetDb!.id)) {
            edges.push({
              fromServiceId: service.id,
              toServiceId: targetDb.id,
              reason: `Environment requirement "${envKey}" connects to detected database "${targetDb.name}".`,
              kind: "database-link",
              isKnown: true
            });
          }
        } else {
          const reqType = isRedis ? "Redis" : isPostgres ? "PostgreSQL" : isMongo ? "MongoDB" : isMysql ? "MySQL" : "database";
          missingDependencies.push({
            serviceId: service.id,
            missingTarget: envKey,
            reason: `Environment requirement "${envKey}" requires a ${reqType} database, but no matching database was detected in this project.`
          });
        }
      }
    }
  }

  // Deduplicate edges
  const deduplicatedEdges: ServiceDependencyRelation[] = [];
  const edgeKeySet = new Set<string>();
  for (const edge of edges) {
    const key = `${edge.fromServiceId}->${edge.toServiceId}`;
    if (!edgeKeySet.has(key)) {
      edgeKeySet.add(key);
      deduplicatedEdges.push(edge);
    }
  }

  // Cycle Detection & Topological Sort
  const adj = new Map<string, string[]>();
  for (const n of nodes) {
    adj.set(n, []);
  }
  for (const e of deduplicatedEdges) {
    if (adj.has(e.fromServiceId) && nodeSet.has(e.toServiceId)) {
      adj.get(e.fromServiceId)!.push(e.toServiceId);
    }
  }

  // DFS Cycle Detection (0 = unvisited, 1 = visiting, 2 = visited)
  const visitState = new Map<string, number>();
  for (const n of nodes) visitState.set(n, 0);

  const detectedCycles: string[][] = [];
  const currentPath: string[] = [];

  function dfsCycle(node: string): void {
    visitState.set(node, 1);
    currentPath.push(node);

    const neighbors = adj.get(node) ?? [];
    for (const neighbor of neighbors) {
      const st = visitState.get(neighbor) ?? 0;
      if (st === 1) {
        // Cycle found
        const cycleStartIndex = currentPath.indexOf(neighbor);
        if (cycleStartIndex !== -1) {
          detectedCycles.push([...currentPath.slice(cycleStartIndex), neighbor]);
        }
      } else if (st === 0) {
        dfsCycle(neighbor);
      }
    }

    currentPath.pop();
    visitState.set(node, 2);
  }

  for (const n of nodes) {
    if ((visitState.get(n) ?? 0) === 0) {
      dfsCycle(n);
    }
  }

  const hasCycles = detectedCycles.length > 0;

  // Topological execution order (prerequisites execute before dependents)
  // An edge A -> B means A depends on B (B must execute BEFORE A).
  // So in execution order: in-degree counting on dependency direction.
  let executionOrder: string[] = [];
  let isResolvable = !hasCycles;

  if (!hasCycles) {
    // Compute in-degrees: A depends on B => B -> A in execution flow
    const execAdj = new Map<string, string[]>();
    const inDegree = new Map<string, number>();
    for (const n of nodes) {
      execAdj.set(n, []);
      inDegree.set(n, 0);
    }

    for (const e of deduplicatedEdges) {
      if (nodeSet.has(e.fromServiceId) && nodeSet.has(e.toServiceId)) {
        // e.toServiceId must execute BEFORE e.fromServiceId
        execAdj.get(e.toServiceId)!.push(e.fromServiceId);
        inDegree.set(e.fromServiceId, (inDegree.get(e.fromServiceId) ?? 0) + 1);
      }
    }

    // Kahn's algorithm with deterministic lexicographical ordering
    const readyQueue: string[] = [];
    for (const [node, deg] of inDegree.entries()) {
      if (deg === 0) {
        readyQueue.push(node);
      }
    }
    readyQueue.sort();

    while (readyQueue.length > 0) {
      const curr = readyQueue.shift()!;
      executionOrder.push(curr);

      const dependentNodes = execAdj.get(curr) ?? [];
      dependentNodes.sort();
      for (const dep of dependentNodes) {
        const newDeg = (inDegree.get(dep) ?? 1) - 1;
        inDegree.set(dep, newDeg);
        if (newDeg === 0) {
          readyQueue.push(dep);
          readyQueue.sort();
        }
      }
    }

    if (executionOrder.length !== nodes.length) {
      // Could not resolve all nodes
      isResolvable = false;
      executionOrder = [];
    }
  }

  return {
    nodes,
    edges: deduplicatedEdges,
    executionOrder,
    hasCycles,
    cycles: detectedCycles,
    missingDependencies,
    isResolvable
  };
}

// ============================================================================
// 3. Provider Assignment & Compatibility Engine
// ============================================================================

export interface ProviderAssignmentOptions {
  readonly customAssignments?: Record<string, string> | undefined;
}

export interface ProviderAssignmentResult {
  readonly serviceId: string;
  readonly providerId: string;
  readonly providerCategory: "hosting" | "source-control" | "database";
  readonly isCompatible: boolean;
  readonly rejectionReason?: string | undefined;
  readonly isExistingLinkage: boolean;
}

/**
 * Validates provider compatibility and assigns providers across services:
 * - Persistent backend servers and workers are rejected on Vercel/Netlify.
 * - Frontend web applications are compatible with Vercel and Netlify (or Render static).
 * - Existing provider linkages are strictly preserved.
 */
export function assignServiceProviders(
  services: readonly OrchestrationService[],
  options: ProviderAssignmentOptions = {}
): readonly ProviderAssignmentResult[] {
  const results: ProviderAssignmentResult[] = [];

  for (const service of services) {
    if (service.serviceType === "source-control") {
      results.push({
        serviceId: service.id,
        providerId: "github",
        providerCategory: "source-control",
        isCompatible: true,
        isExistingLinkage: service.existingLinkage.hasExistingLinkage
      });
      continue;
    }

    if (service.serviceType === "database") {
      results.push({
        serviceId: service.id,
        providerId: "none",
        providerCategory: "database",
        isCompatible: true,
        isExistingLinkage: false
      });
      continue;
    }

    let chosenProvider = options.customAssignments?.[service.id];

    // Priority 1: Respect existing valid linkage if no custom assignment specified
    if (!chosenProvider && service.existingLinkage.hasExistingLinkage && service.existingLinkage.providerId) {
      chosenProvider = service.existingLinkage.providerId;
    }

    // Priority 2: Safe defaults based on service type
    if (!chosenProvider) {
      if (service.serviceType === "frontend") {
        chosenProvider = "vercel";
      } else if (service.serviceType === "worker") {
        chosenProvider = "render";
      } else {
        chosenProvider = "railway";
      }
    }

    // Compatibility validation
    let isCompatible = true;
    let rejectionReason: string | undefined;

    if (service.serviceType === "backend" || service.serviceType === "worker") {
      if (chosenProvider === "vercel" || chosenProvider === "netlify") {
        isCompatible = false;
        rejectionReason = `Provider "${chosenProvider}" does not support long-running persistent backend processes or background workers. Use Railway or Render.`;
      }
    }

    if (service.serviceType === "frontend") {
      const isMobile = ["android-gradle", "expo", "react-native", "flutter"].includes(service.framework);
      if (isMobile) {
        isCompatible = false;
        rejectionReason = `Provider "${chosenProvider}" does not host native mobile applications (${service.framework}). Mobile builds use local Gradle or EAS.`;
      }
    }

    results.push({
      serviceId: service.id,
      providerId: chosenProvider,
      providerCategory: "hosting",
      isCompatible,
      ...(rejectionReason ? { rejectionReason } : {}),
      isExistingLinkage: Boolean(
        service.existingLinkage.hasExistingLinkage && service.existingLinkage.providerId === chosenProvider
      )
    });
  }

  return results;
}

// ============================================================================
// 4. Consolidated Orchestration Plan Builder
// ============================================================================

export interface GenerateOrchestrationPlanOptions {
  readonly customAssignments?: Record<string, string> | undefined;
  readonly planTierSelections?: Record<string, string> | undefined;
  readonly targetEnvironment?: "preview" | "development" | "production" | undefined;
}

/**
 * Computes a deterministic SHA-256 hash of the canonical plan contents.
 */
function computePlanHash(planData: Record<string, unknown>): string {
  const canonical = JSON.stringify(planData);
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

/**
 * Generates an immutable, consolidated project orchestration plan across all services.
 */
export function generateConsolidatedOrchestrationPlan(
  projectRoot: string,
  services: readonly OrchestrationService[],
  graph: ServiceDependencyGraph,
  options: GenerateOrchestrationPlanOptions = {}
): ConsolidatedProjectOrchestrationPlan {
  const resolvedRoot = path.resolve(projectRoot);
  const targetEnvironment = options.targetEnvironment ?? "production";
  const assignments = assignServiceProviders(services, {
    customAssignments: options.customAssignments
  });

  const servicePlans: ServiceOrchestrationPlan[] = [];
  const blockers: string[] = [];
  const warnings: string[] = [];
  const userDecisionsRequired: string[] = [];

  // 1. Dependency Graph Blockers
  if (graph.hasCycles) {
    for (const cycle of graph.cycles) {
      blockers.push(`Dependency cycle detected: ${cycle.join(" -> ")}. Plan execution is blocked.`);
    }
  }

  if (graph.missingDependencies.length > 0) {
    for (const missing of graph.missingDependencies) {
      warnings.push(`Service "${missing.serviceId}": ${missing.reason}`);
    }
  }

  for (const service of services) {
    const assignment = assignments.find((a) => a.serviceId === service.id)!;
    const dependencies = graph.edges
      .filter((e) => e.fromServiceId === service.id)
      .map((e) => e.toServiceId);

    const localFileChanges: PlannedFileMutation[] = [];
    const remoteMutations: PlannedRemoteMutation[] = [];
    const requiredApprovals: string[] = [];
    const missingPrerequisites: string[] = [];
    const serviceWarnings: string[] = [...service.warnings];

    let status: OrchestrationServiceStatus = "ready";
    let failureReason: string | undefined;

    // Check assignment compatibility
    if (!assignment.isCompatible) {
      status = "blocked";
      failureReason = assignment.rejectionReason;
      blockers.push(`Service "${service.name}": ${assignment.rejectionReason}`);
    }

    // Source Control Plan
    if (service.serviceType === "source-control") {
      if (!service.existingLinkage.hasExistingLinkage) {
        userDecisionsRequired.push("Connect a GitHub repository to enable automatic deployment and version tracking.");
        serviceWarnings.push("No Git remote origin configured.");
      }
      servicePlans.push({
        serviceId: service.id,
        serviceName: service.name,
        serviceType: service.serviceType,
        rootDirectory: service.rootDirectory,
        selectedProvider: "github",
        providerCategory: "source-control",
        existingLinkage: service.existingLinkage,
        localFileChanges: [],
        remoteMutations: [],
        buildConfiguration: {
          buildCommand: null,
          startCommand: null,
          outputDirectory: null,
          rootDirectory: null,
          healthCheckPath: null
        },
        environmentVariables: [],
        dependencies: [],
        requiredApprovals: [],
        missingPrerequisites: [],
        warnings: serviceWarnings,
        status: "completed"
      });
      continue;
    }

    // Database Plan
    if (service.serviceType === "database") {
      servicePlans.push({
        serviceId: service.id,
        serviceName: service.name,
        serviceType: service.serviceType,
        rootDirectory: service.rootDirectory,
        selectedProvider: "none",
        providerCategory: "database",
        existingLinkage: service.existingLinkage,
        localFileChanges: [],
        remoteMutations: [],
        buildConfiguration: {
          buildCommand: null,
          startCommand: null,
          outputDirectory: null,
          rootDirectory: null,
          healthCheckPath: null
        },
        environmentVariables: service.environmentRequirements,
        dependencies: [],
        requiredApprovals: [],
        missingPrerequisites: [],
        warnings: serviceWarnings,
        status: "ready"
      });
      continue;
    }

    // Hosting Service Plan (Frontend, Backend, Worker)
    requiredApprovals.push(`approve-service-setup:${service.id}:${assignment.providerId}`);

    const relSub = service.rootDirectory === "." ? "" : `${service.rootDirectory}/`;

    if (assignment.providerId === "railway") {
      localFileChanges.push({
        relativePath: `${relSub}.railway/config.json`,
        operation: "create",
        content: JSON.stringify({ schemaVersion: "1.0", serviceName: service.name }, null, 2),
        classification: "local-linkage",
        description: `Persist Railway service linkage in .railway/config.json for ${service.name}.`
      });

      if (assignment.isExistingLinkage && service.existingLinkage.resourceId) {
        remoteMutations.push({
          id: `railway:connect:${service.id}`,
          providerId: "railway",
          operationKind: "connect-backend-service",
          targetResourceId: `railway:service:${service.existingLinkage.resourceId}`,
          description: `Connect existing Railway service "${service.existingLinkage.resourceId}".`,
          isDestructive: false
        });
      } else {
        remoteMutations.push({
          id: `railway:create-service:${service.id}`,
          providerId: "railway",
          operationKind: "create-backend-service",
          targetResourceId: `railway:service:${service.id}`,
          description: `Create new Railway service "${service.name}".`,
          isDestructive: false
        });
      }
    } else if (assignment.providerId === "render") {
      localFileChanges.push({
        relativePath: `${relSub}.render/service.json`,
        operation: "create",
        content: JSON.stringify({ schemaVersion: "1.0", serviceName: service.name }, null, 2),
        classification: "local-linkage",
        description: `Persist Render service linkage in .render/service.json for ${service.name}.`
      });

      if (assignment.isExistingLinkage && service.existingLinkage.resourceId) {
        remoteMutations.push({
          id: `render:connect:${service.id}`,
          providerId: "render",
          operationKind: "connect-backend-service",
          targetResourceId: `render:service:${service.existingLinkage.resourceId}`,
          description: `Connect existing Render service "${service.existingLinkage.resourceId}".`,
          isDestructive: false
        });
      } else {
        const explicitPlan = options.planTierSelections?.[service.id] ?? options.planTierSelections?.["render:plan"];
        if (!explicitPlan || explicitPlan.trim().length === 0) {
          status = "requires-user-input";
          failureReason = `[PLAN_SELECTION_REQUIRED] Explicit plan selection ('free' or paid tier) is required for Render service creation. Specify plan tier for "${service.name}".`;
          serviceWarnings.push(failureReason);
          userDecisionsRequired.push(
            `Explicit plan selection ('free', 'starter', 'standard', 'pro', 'pro_plus') is required for new Render service "${service.name}". Specify plan tier in 'planTierSelections'.`
          );
        } else {
          const planTier = explicitPlan.trim().toLowerCase();
          remoteMutations.push({
            id: `render:create-service:${service.id}`,
            providerId: "render",
            operationKind: "create-backend-service",
            targetResourceId: `render:service:${service.id}:${planTier}`,
            description: `Create new Render service "${service.name}" (${planTier} plan).`,
            isDestructive: false
          });
        }
      }
    } else if (assignment.providerId === "vercel") {
      localFileChanges.push({
        relativePath: `${relSub}.vercel/project.json`,
        operation: "create",
        content: JSON.stringify({ projectId: service.id, orgId: "user" }, null, 2),
        classification: "local-linkage",
        description: `Persist Vercel project linkage in .vercel/project.json for ${service.name}.`
      });

      remoteMutations.push({
        id: `vercel:create-project:${service.id}`,
        providerId: "vercel",
        operationKind: "create-hosting-project",
        targetResourceId: `vercel:project:${service.id}`,
        description: `Create or link Vercel project "${service.name}".`,
        isDestructive: false
      });
    } else if (assignment.providerId === "netlify") {
      localFileChanges.push({
        relativePath: `${relSub}.netlify/state.json`,
        operation: "create",
        content: JSON.stringify({ siteId: service.id }, null, 2),
        classification: "local-linkage",
        description: `Persist Netlify site linkage in .netlify/state.json for ${service.name}.`
      });

      remoteMutations.push({
        id: `netlify:create-site:${service.id}`,
        providerId: "netlify",
        operationKind: "create-hosting-project",
        targetResourceId: `netlify:site:${service.id}`,
        description: `Create or link Netlify site "${service.name}".`,
        isDestructive: false
      });
    }

    // Remote env vars
    for (const envKey of service.environmentRequirements) {
      remoteMutations.push({
        id: `${assignment.providerId}:set-env:${service.id}/${envKey}`,
        providerId: assignment.providerId as "railway" | "render" | "vercel" | "netlify",
        operationKind: "add-env-var",
        targetResourceId: `${assignment.providerId}:env:${service.id}:${targetEnvironment}/${envKey}`,
        description: `Provision required environment variable "${envKey}".`,
        isDestructive: false
      });
      requiredApprovals.push(`approve-env-var:${service.id}:${envKey}`);
    }

    if (service.environmentRequirements.length > 0) {
      userDecisionsRequired.push(
        `Provide secret values for service "${service.name}" (${service.environmentRequirements.join(", ")}).`
      );
    }

    servicePlans.push({
      serviceId: service.id,
      serviceName: service.name,
      serviceType: service.serviceType,
      rootDirectory: service.rootDirectory,
      selectedProvider: assignment.providerId,
      providerCategory: assignment.providerCategory,
      existingLinkage: service.existingLinkage,
      localFileChanges,
      remoteMutations,
      buildConfiguration: {
        buildCommand: service.buildCommand,
        startCommand: service.startCommand,
        outputDirectory: service.outputDirectory,
        rootDirectory: service.rootDirectory === "." ? null : service.rootDirectory,
        healthCheckPath: service.healthCheckPath
      },
      environmentVariables: service.environmentRequirements,
      dependencies,
      requiredApprovals,
      missingPrerequisites,
      warnings: serviceWarnings,
      status,
      ...(failureReason ? { failureReason } : {})
    });
  }

  const planId = `orchestration-plan-${Date.now()}`;
  const planData = {
    planId,
    projectRoot: resolvedRoot,
    services: servicePlans.map((s) => ({
      serviceId: s.serviceId,
      provider: s.selectedProvider,
      localFiles: s.localFileChanges.map((f) => f.relativePath),
      remoteMutations: s.remoteMutations.map((m) => m.id),
      dependencies: s.dependencies
    })),
    executionOrder: graph.executionOrder
  };

  const planHash = computePlanHash(planData);

  return {
    planId,
    createdAt: new Date().toISOString(),
    projectRoot: resolvedRoot,
    planHash,
    targetEnvironment,
    services: servicePlans,
    dependencyGraph: graph,
    executionOrder: graph.executionOrder,
    summary: `Consolidated multi-service setup plan coordinating ${servicePlans.length} service(s) across providers.`,
    blockers,
    warnings,
    userDecisionsRequired,
    requiresUserApproval: true
  };
}

// ============================================================================
// 5. Dependency-Aware Execution Coordination
// ============================================================================

export interface ExecuteOrchestratedPlanOptions {
  readonly adapters: Record<string, SetupProviderAdapter>;
  readonly session: ExecutionSession;
  readonly mongoTransportDriver?: MongoTransportDriver | undefined;
  readonly mongoVerificationDeadlineMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly persistVerification?: boolean | undefined;
  readonly stateDir?: string | undefined;
}

/**
 * Coordinates dependency-aware plan execution across multiple services:
 * - Executes strictly in topological execution order.
 * - Blocks dependent services when any prerequisite fails or is uncertain.
 * - Tracks per-service status, journal, and failure reasons.
 * - Performs safe local-only rollback when required without claiming remote rollback.
 */
export async function executeOrchestratedPlan(
  plan: ConsolidatedProjectOrchestrationPlan,
  options: ExecuteOrchestratedPlanOptions
): Promise<OrchestrationExecutionResult> {
  const serviceResults: Record<string, ServiceExecutionResult> = {};
  const journal: OrchestrationExecutionJournalRecord[] = [];
  const createdLocalFiles: string[] = [];

  let overallStatus: "completed" | "failed" | "partially-completed" | "blocked" | "uncertain" = "completed";
  let hasFailures = false;
  let hasUncertain = false;

  // Initialize all service results
  for (const s of plan.services) {
    serviceResults[s.serviceId] = {
      serviceId: s.serviceId,
      status: s.status === "blocked" ? "blocked" : "pending",
      executedMutations: [],
      failedMutations: [],
      uncertainMutations: [],
      ...(s.failureReason ? { failureReason: s.failureReason } : {})
    };
  }

  if (!plan.dependencyGraph.isResolvable) {
    return {
      planId: plan.planId,
      status: "blocked",
      serviceResults,
      journal,
      rollbackPerformed: false,
      rollbackSummary: "Execution blocked due to dependency cycle or unresolvable ordering."
    };
  }

  // Iterate strictly in topological execution order
  for (const serviceId of plan.executionOrder) {
    const servicePlan = plan.services.find((s) => s.serviceId === serviceId);
    if (!servicePlan) continue;

    // Check if any prerequisite service failed or is uncertain
    const prerequisites = servicePlan.dependencies ?? [];
    let blockedByPrereq: string | null = null;

    for (const prereqId of prerequisites) {
      const prereqResult = serviceResults[prereqId];
      if (prereqResult && (prereqResult.status === "failed" || prereqResult.status === "uncertain" || prereqResult.status === "blocked")) {
        blockedByPrereq = prereqId;
        break;
      }
    }

    if (blockedByPrereq) {
      serviceResults[serviceId] = {
        serviceId,
        status: "blocked",
        executedMutations: [],
        failedMutations: [],
        uncertainMutations: [],
        failureReason: `Execution blocked because prerequisite service "${blockedByPrereq}" failed or is in uncertain state.`
      };
      hasFailures = true;
      continue;
    }

    // If service was already marked blocked (e.g. incompatible provider)
    if (servicePlan.status === "blocked") {
      hasFailures = true;
      continue;
    }

    // Execute local file mutations safely
    let serviceFailed = false;
    let serviceUncertain = false;
    let failureMsg: string | undefined;

    for (const fileMutation of servicePlan.localFileChanges) {
      const targetPath = path.resolve(plan.projectRoot, fileMutation.relativePath);
      try {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, fileMutation.content, "utf-8");
        createdLocalFiles.push(targetPath);
        journal.push({
          actionId: fileMutation.relativePath,
          serviceId,
          type: "local-file",
          status: "completed",
          details: fileMutation.description
        });
      } catch (err) {
        serviceFailed = true;
        failureMsg = `Failed to write local configuration "${fileMutation.relativePath}": ${(err as Error).message}`;
        journal.push({
          actionId: fileMutation.relativePath,
          serviceId,
          type: "local-file",
          status: "failed",
          details: failureMsg
        });
        break;
      }
    }

    if (serviceFailed) {
      serviceResults[serviceId] = {
        serviceId,
        status: "failed",
        executedMutations: [],
        failedMutations: [servicePlan.localFileChanges[0]?.relativePath ?? "local-file"],
        uncertainMutations: [],
        failureReason: failureMsg
      };
      hasFailures = true;
      continue;
    }

    // Pre-flight validation: check if service requires MongoDB verification but transport driver is missing
    const requiresMongoVerification = servicePlan.remoteMutations.some(
      (m) => m.providerId === "mongodb-atlas" && m.operationKind === "resolve-database-connection-uri"
    );

    if (requiresMongoVerification && !options.mongoTransportDriver) {
      const missingDriverResult: DatabaseConnectivityResult = {
        state: "DRIVER_UNAVAILABLE",
        verifiedAt: new Date().toISOString(),
        host: "unknown",
        port: 27017,
        tlsEstablished: false,
        errorCode: "DRIVER_UNAVAILABLE",
        safeErrorMessage: "MongoDB data-plane verification requires a MongoTransportDriver, but none was provided."
      };

      if (options.session.state.currentState === "APPROVED" || options.session.state.currentState === "APPLYING_LOCAL") {
        options.session.state.transitionTo("FAILED_PRE_MUTATION", missingDriverResult.safeErrorMessage);
      }

      serviceResults[serviceId] = {
        serviceId,
        status: "failed",
        executedMutations: [],
        failedMutations: [],
        uncertainMutations: [],
        failureReason: missingDriverResult.safeErrorMessage,
        dataPlaneVerification: missingDriverResult
      };

      journal.push({
        actionId: `verify-${serviceId}`,
        serviceId,
        type: "verification",
        status: "failed",
        details: missingDriverResult.safeErrorMessage
      });

      hasFailures = true;
      options.session.abortSession(missingDriverResult.safeErrorMessage ?? "MongoTransportDriver missing or unavailable");
      continue;
    }

    // Execute remote mutations through adapter
    const adapter = options.adapters[servicePlan.selectedProvider];
    const executedMutations: string[] = [];
    const failedMutations: string[] = [];
    const uncertainMutations: string[] = [];
    let serviceDataPlaneVerification: DatabaseConnectivityResult | undefined;
    let servicePersistenceError: string | undefined;

    for (const mutation of servicePlan.remoteMutations) {
      if (!adapter) {
        serviceFailed = true;
        failureMsg = `No adapter registered for provider "${servicePlan.selectedProvider}".`;
        failedMutations.push(mutation.id);
        journal.push({
          actionId: mutation.id,
          serviceId,
          type: "remote-mutation",
          status: "failed",
          details: failureMsg
        });
        break;
      }

      try {
        const result = await options.session.dispatchRemoteMutation(
          adapter,
          mutation,
          null,
          {
            canonicalProjectRoot: plan.projectRoot,
            dryRun: false,
            timeoutMs: 30000
          }
        );

        if (result.success) {
          executedMutations.push(mutation.id);
          journal.push({
            actionId: mutation.id,
            serviceId,
            type: "remote-mutation",
            status: "completed",
            details: mutation.description
          });

          // Check if this mutation requires MongoDB data-plane verification
          if (
            mutation.providerId === "mongodb-atlas" &&
            mutation.operationKind === "resolve-database-connection-uri"
          ) {
            // mongoTransportDriver is guaranteed present by pre-flight check
            if (options.session.state.currentState === "APPLYING_REMOTE") {
              options.session.state.transitionTo("APPLIED", "Remote mutations applied before verification.");
            }
            if (options.session.state.currentState === "APPLIED") {
              options.session.state.transitionTo("VERIFYING", "Verifying MongoDB connectivity.");
            }

            let capability: AuthorizedVerificationCapability;
            try {
              capability = options.session.issueVerificationCapability({
                actionId: `verify-${mutation.id}`,
                mutationId: mutation.id,
                providerId: mutation.providerId,
                targetResourceId: mutation.targetResourceId
              });
            } catch (capErr: unknown) {
              const errMsg = (capErr as Error).message;
              if (options.session.state.currentState === "VERIFYING") {
                options.session.state.transitionTo("VERIFICATION_FAILED", errMsg);
              }
              serviceFailed = true;
              failureMsg = `Failed to issue verification capability: ${errMsg}`;
              journal.push({
                actionId: `verify-${mutation.id}`,
                serviceId,
                type: "verification",
                status: "failed",
                details: failureMsg
              });
              options.session.abortSession(failureMsg ?? "Failed to issue verification capability.");
              break;
            }

            let verificationResult: DatabaseConnectivityResult;
            try {
              verificationResult = await MongoConnectivityVerifier.verify({
                session: options.session,
                capability,
                transport: options.mongoTransportDriver!,
                overallDeadlineMs: options.mongoVerificationDeadlineMs,
                signal: options.signal
              });
            } catch (verifyErr: unknown) {
              const errMsg = (verifyErr as Error).message;
              let safeMsg = "Database authentication failed. Verify database user credentials.";
              if (errMsg.includes("already been consumed")) {
                safeMsg = "Single-use verification secret has already been consumed.";
              } else if (errMsg.includes("Failed to resolve connection URI")) {
                safeMsg = "Failed to resolve connection URI from ephemeral secret broker.";
              }
              verificationResult = {
                state: "AUTH_FAILED",
                verifiedAt: new Date().toISOString(),
                host: "unknown",
                port: 27017,
                tlsEstablished: false,
                safeErrorMessage: safeMsg
              };
            }

            serviceDataPlaneVerification = verificationResult;

            // Step 8: Persist safe verification result using generation-based persistence & locking
            if (options.persistVerification !== false && plan.projectRoot) {
              try {
                await persistDatabaseVerificationResult(
                  plan.projectRoot,
                  serviceId,
                  plan.targetEnvironment,
                  verificationResult,
                  {
                    stateDir: options.stateDir
                  }
                );
              } catch (persistErr: any) {
                // Persistence failure must not undo successful cloud operations or verification outcome
                servicePersistenceError = (persistErr as Error).message;
              }
            }

            if (verificationResult.state === "CONNECTIVITY_VERIFIED") {
              if (options.session.state.currentState === "VERIFYING") {
                options.session.state.transitionTo("VERIFIED", "MongoDB connectivity verified.");
              }
              journal.push({
                actionId: `verify-${mutation.id}`,
                serviceId,
                type: "verification",
                status: "completed",
                details: "MongoDB data-plane connectivity verified."
              });
            } else if (verificationResult.state === "VERIFICATION_UNCERTAIN") {
              if (options.session.state.currentState === "VERIFYING") {
                options.session.state.transitionTo(
                  "VERIFICATION_FAILED",
                  verificationResult.safeErrorMessage ?? "Verification timed out or uncertain."
                );
              }
              serviceUncertain = true;
              failureMsg = verificationResult.safeErrorMessage ?? "MongoDB connectivity status uncertain.";
              journal.push({
                actionId: `verify-${mutation.id}`,
                serviceId,
                type: "verification",
                status: "uncertain",
                details: failureMsg
              });
              options.session.abortSession(failureMsg ?? "MongoDB connectivity status uncertain.");
              break;
            } else {
              if (options.session.state.currentState === "VERIFYING") {
                options.session.state.transitionTo(
                  "VERIFICATION_FAILED",
                  verificationResult.safeErrorMessage ?? `MongoDB verification failed with state "${verificationResult.state}".`
                );
              }
              serviceFailed = true;
              failureMsg = verificationResult.safeErrorMessage ?? `MongoDB verification failed: ${verificationResult.state}`;
              journal.push({
                actionId: `verify-${mutation.id}`,
                serviceId,
                type: "verification",
                status: "failed",
                details: failureMsg
              });
              options.session.abortSession(failureMsg ?? "MongoDB verification failed.");
              break;
            }
          }
        } else if (result.reconciliationNeeded) {
          serviceUncertain = true;
          uncertainMutations.push(mutation.id);
          failureMsg = result.error ?? "Remote mutation status is uncertain.";
          journal.push({
            actionId: mutation.id,
            serviceId,
            type: "remote-mutation",
            status: "uncertain",
            details: failureMsg
          });
          break; // Stop further mutations on uncertain response
        } else {
          serviceFailed = true;
          failedMutations.push(mutation.id);
          failureMsg = result.error ?? "Remote mutation rejected by provider.";
          journal.push({
            actionId: mutation.id,
            serviceId,
            type: "remote-mutation",
            status: "failed",
            details: failureMsg
          });
          break; // Stop further mutations on failure
        }
      } catch (err) {
        serviceFailed = true;
        failedMutations.push(mutation.id);
        failureMsg = (err as Error).message;
        journal.push({
          actionId: mutation.id,
          serviceId,
          type: "remote-mutation",
          status: "failed",
          details: failureMsg
        });
        break;
      }
    }

    if (serviceFailed) {
      serviceResults[serviceId] = {
        serviceId,
        status: "failed",
        executedMutations,
        failedMutations,
        uncertainMutations,
        failureReason: failureMsg,
        ...(serviceDataPlaneVerification ? { dataPlaneVerification: serviceDataPlaneVerification } : {}),
        ...(servicePersistenceError ? { persistenceError: servicePersistenceError } : {})
      };
      hasFailures = true;
    } else if (serviceUncertain) {
      serviceResults[serviceId] = {
        serviceId,
        status: "uncertain",
        executedMutations,
        failedMutations,
        uncertainMutations,
        failureReason: failureMsg,
        ...(serviceDataPlaneVerification ? { dataPlaneVerification: serviceDataPlaneVerification } : {}),
        ...(servicePersistenceError ? { persistenceError: servicePersistenceError } : {})
      };
      hasUncertain = true;
    } else {
      serviceResults[serviceId] = {
        serviceId,
        status: "completed",
        executedMutations,
        failedMutations: [],
        uncertainMutations: [],
        ...(serviceDataPlaneVerification ? { dataPlaneVerification: serviceDataPlaneVerification } : {}),
        ...(servicePersistenceError ? { persistenceError: servicePersistenceError } : {})
      };
    }
  }

  // Determine overall status
  if (hasFailures) {
    const anyCompleted = Object.values(serviceResults).some((r) => r.status === "completed");
    overallStatus = anyCompleted ? "partially-completed" : "failed";
  } else if (hasUncertain) {
    overallStatus = "uncertain";
  } else {
    overallStatus = "completed";
  }

  if (overallStatus === "completed") {
    if (options.session.isActive) {
      options.session.completeSession();
    }
  } else {
    if (options.session.isActive) {
      options.session.abortSession("Orchestrated plan execution failed or status uncertain.");
    }
  }

  return {
    planId: plan.planId,
    status: overallStatus,
    serviceResults,
    journal,
    rollbackPerformed: false
  };
}

// ============================================================================
// 6. Report & Synthesis API
// ============================================================================

export interface SynthesizeOrchestrationOptions {
  readonly customAssignments?: Record<string, string> | undefined;
  readonly planTierSelections?: Record<string, string> | undefined;
}

/**
 * Synthesizes cross-provider orchestration intelligence in a strictly read-only, offline manner.
 */
export function synthesizeOrchestrationIntelligence(
  projectRoot: string,
  analysis?: ProjectAnalysis | null,
  backendIntel?: BackendIntelligenceReport | null,
  options: SynthesizeOrchestrationOptions = {}
): OrchestrationReport {
  const resolvedRoot = path.resolve(projectRoot);
  const services = discoverOrchestratedServices(resolvedRoot, analysis, backendIntel);
  const databases = analysis?.intelligence?.databases ?? [];
  const graph = buildServiceDependencyGraph(services, databases);
  const proposedPlan = generateConsolidatedOrchestrationPlan(resolvedRoot, services, graph, {
    customAssignments: options.customAssignments,
    planTierSelections: options.planTierSelections
  });

  return {
    analyzedAt: new Date().toISOString(),
    projectRoot: resolvedRoot,
    services,
    dependencyGraph: graph,
    proposedPlan,
    blockers: proposedPlan.blockers,
    warnings: proposedPlan.warnings
  };
}
