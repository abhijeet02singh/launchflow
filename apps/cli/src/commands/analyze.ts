import path from "node:path";
import {
  LaunchFlowError,
  type BackendIntelligenceReport,
  type CliExecutionContext,
  type CommandExecutionResult,
  type DetectedBaaSComponent,
  type DetectedDatabaseComponent,
  type DetectedProjectComponent,
  type InfrastructureIntelligence,
  type OrchestrationReport,
  type ProjectAnalysis,
  type ProviderIntegrationState
} from "@launchflow/core";
import { analyzeProject, safeDirectoryExists } from "@launchflow/detector";
import {
  synthesizeBackendIntelligence,
  synthesizeOrchestrationIntelligence
} from "@launchflow/setup-engine";
import type { Logger } from "@launchflow/logger";

export interface ExecuteAnalyzeOptions {
  readonly targetDir?: string | undefined;
  readonly noColor?: boolean | undefined;
  readonly verbose?: boolean | undefined;
}

function formatDetectedProviders(analysis: ProjectAnalysis): string {
  const active: string[] = [];
  if (analysis.deployments.vercel.detected) active.push("Vercel");
  if (analysis.deployments.netlify.detected) active.push("Netlify");
  if (analysis.deployments.render.detected) active.push("Render");
  if (analysis.deployments.railway.detected) active.push("Railway");
  if (analysis.deployments.githubActions.detected) {
    active.push(`GitHub Actions (${analysis.deployments.githubActions.workflowFiles.length})`);
  }
  if (analysis.deployments.expoEas.detected) {
    active.push(
      `Expo/EAS${analysis.deployments.expoEas.profiles.length > 0 ? ` [${analysis.deployments.expoEas.profiles.join(", ")}]` : ""}`
    );
  }
  if (analysis.deployments.androidGradle.detected) {
    active.push("Android Gradle");
  }
  return active.length > 0 ? active.join(", ") : "None configured yet";
}

function formatComponentsSection(
  components: readonly DetectedProjectComponent[],
  logger: Logger,
  verbose?: boolean
): void {
  logger.divider();
  logger.info(`Discovered Components (${components.length}):`);
  if (components.length === 0) {
    logger.info("  No application or service components discovered in this directory.");
    return;
  }

  for (const comp of components) {
    const isRoot = comp.relativePath === "." || comp.id === "root";
    const loc = isRoot ? "root" : comp.relativePath;
    logger.info(`  • ${comp.name} (${loc})`);
    logger.info(
      `    Role: ${comp.role} | Framework: ${comp.framework}${comp.frameworkVersion ? ` (${comp.frameworkVersion})` : ""} | Runtime: ${comp.runtime}`
    );
    logger.info(
      `    Build: ${comp.buildScript ? `"${comp.buildScript}"` : "none"} | Output: ${comp.outputDir ?? "none"}`
    );
    if (verbose || comp.evidence.confidence === "high") {
      logger.info(`    Evidence: ${comp.evidence.rationale} [${comp.evidence.confidence}]`);
    }
  }
}

function formatDatabasesSection(
  databases: readonly DetectedDatabaseComponent[],
  baas: readonly DetectedBaaSComponent[],
  logger: Logger,
  verbose?: boolean
): void {
  logger.divider();
  logger.info(`Databases & BaaS (${databases.length + baas.length}):`);
  if (databases.length === 0 && baas.length === 0) {
    logger.info("  None detected.");
    return;
  }

  for (const db of databases) {
    const loc = db.relativePath === "." ? "root" : db.relativePath;
    logger.info(`  • ${db.databaseType.toUpperCase()} (${loc})`);
    logger.info(`    ORM / Clients : ${db.ormOrClients.join(", ")}`);
    if (db.schemaFiles.length > 0) {
      logger.info(`    Schema Files  : ${db.schemaFiles.join(", ")}`);
    }
    logger.info(`    Config Status : ${db.configStatus}`);
    logger.info(`    Connectivity  : ${db.connectivity} (offline inspection; zero live queries attempted)`);
    if (verbose || db.evidence.confidence === "high") {
      logger.info(`    Evidence      : ${db.evidence.rationale} [${db.evidence.confidence}]`);
    }
  }

  for (const b of baas) {
    logger.info(`  • ${b.provider.toUpperCase()} (Backend-as-a-Service)`);
    if (b.configFiles.length > 0) {
      logger.info(`    Config Files  : ${b.configFiles.join(", ")}`);
    }
    logger.info(`    Status        : ${b.status}`);
    if (verbose || b.evidence.confidence === "high") {
      logger.info(`    Evidence      : ${b.evidence.rationale} [${b.evidence.confidence}]`);
    }
  }
}

function formatInfrastructureSection(
  infra: InfrastructureIntelligence,
  logger: Logger
): void {
  logger.divider();
  logger.info("Infrastructure & Containerization:");

  const dockerDesc = infra.docker.hasDockerfile
    ? `Dockerfile present (${infra.docker.dockerfiles.join(", ")})`
    : "none";
  const composeDesc = infra.docker.hasDockerCompose
    ? `Compose present (${infra.docker.composeFiles.join(", ")})`
    : "none";
  logger.info(`  • Docker        : ${dockerDesc}`);
  logger.info(`  • Docker Compose: ${composeDesc}`);

  const k8sDesc = infra.kubernetes.detected
    ? `Manifests detected (${infra.kubernetes.manifestPaths.join(", ")})`
    : "none";
  const helmDesc = infra.kubernetes.hasHelmChart ? "Helm Chart detected" : "none";
  logger.info(`  • Kubernetes    : ${k8sDesc}`);
  logger.info(`  • Helm Charts   : ${helmDesc}`);

  const procDesc = infra.process.hasProcfile ? "Procfile present" : "none";
  const nginxDesc = infra.process.hasNginxConfig ? "nginx.conf present" : "none";
  logger.info(`  • Process/Server: ${procDesc}, ${nginxDesc}`);

  const envDesc =
    infra.envConfiguration.templateFilesPresent.length > 0
      ? `${infra.envConfiguration.templateFilesPresent.join(", ")} (${infra.envConfiguration.declaredVariableKeys.length} variable key(s) declared)`
      : "none";
  logger.info(`  • Env Templates : ${envDesc}`);
}

function formatProvidersSection(
  providers: readonly ProviderIntegrationState[],
  logger: Logger,
  verbose?: boolean
): void {
  logger.divider();
  logger.info(`Provider Integrations & Platform Readiness (${providers.length}):`);

  for (const prov of providers) {
    logger.info(`  • ${prov.provider.toUpperCase()}`);
    logger.info(
      `    Static Config : ${prov.configStatus}${prov.configFiles.length > 0 ? ` (${prov.configFiles.join(", ")})` : ""}`
    );
    const cliLabel = prov.cli.installed
      ? `installed${prov.cli.binaryVersion ? ` (v${prov.cli.binaryVersion})` : ""}${prov.cli.checkError ? ` [${prov.cli.checkError}]` : ""}`
      : "not installed";
    logger.info(`    CLI Tooling   : ${cliLabel}`);
    logger.info(
      `    Authentication: ${prov.cli.authenticated} (offline check; zero external API calls)`
    );
    const linkageLabel =
      prov.linkage.linked === true
        ? `linked${prov.linkage.remoteProjectId ? ` (Project: ${prov.linkage.remoteProjectId}${prov.linkage.remoteTeamId ? `, Team: ${prov.linkage.remoteTeamId}` : ""})` : ""}`
        : prov.linkage.linked === false
          ? "explicitly unlinked"
          : "unknown (local metadata absent)";
    logger.info(`    Remote Linkage: ${linkageLabel}`);
    if (verbose || prov.evidence.confidence === "high") {
      logger.info(`    Evidence      : ${prov.evidence.rationale} [${prov.evidence.confidence}]`);
    }
  }
}

function formatBackendHostingSection(
  backend: BackendIntelligenceReport,
  logger: Logger,
  verbose?: boolean
): void {
  logger.divider();
  logger.info(`Backend Hosting Intelligence (${backend.discoveredServices.length} service(s)):`);
  if (backend.discoveredServices.length === 0) {
    logger.info("  No backend services discovered in this directory.");
    return;
  }

  for (const svc of backend.discoveredServices) {
    const readiness = backend.readiness.find((r) => r.serviceId === svc.id);
    const recs = backend.recommendations.filter((r) => r.serviceId === svc.id);
    const statusTag =
      readiness?.status === "ready"
        ? "[READY]"
        : readiness?.status === "blocked"
        ? "[BLOCKED]"
        : "[ACTION REQUIRED]";

    logger.info(`  • ${svc.name} (${svc.rootDirectory}) ${statusTag}`);
    logger.info(
      `    Kind: ${svc.serviceKind} | Runtime: ${svc.runtime}${svc.runtimeVersion ? ` (${svc.runtimeVersion})` : ""} | Framework: ${svc.framework ?? "generic"}`
    );
    logger.info(
      `    Commands: install="${svc.installCommand ?? "none"}" | build="${svc.buildCommand ?? "none"}" | start="${svc.startCommand ?? "none"}"`
    );
    if (svc.portConfig.isDynamic) {
      logger.info(
        `    Port Routing: Dynamic ($PORT) | Host: ${svc.portConfig.isWildcardBinding ? "0.0.0.0 (wildcard)" : "unspecified"}`
      );
    } else if (svc.portConfig.configuredPort !== null) {
      logger.info(
        `    Port Routing: Static (${svc.portConfig.configuredPort}) [WARN: dynamic $PORT recommended]`
      );
    }
    if (svc.healthCheck.path) {
      logger.info(`    Health Route: ${svc.healthCheck.path} [${svc.healthCheck.confidence}]`);
    }
    if (svc.environmentRequirements.length > 0) {
      logger.info(`    Required Env: ${svc.environmentRequirements.join(", ")}`);
    }

    if (recs.length > 0) {
      const recLabels = recs
        .filter((r) => r.compatibilityStatus === "compatible")
        .map(
          (r) =>
            `${r.displayName}${r.recommended ? " (recommended)" : ""}${r.isExistingLinkage ? " [linked]" : ""}`
        );
      logger.info(`    Providers   : ${recLabels.length > 0 ? recLabels.join(", ") : "none compatible"}`);
    }
  }

  if (backend.warnings.length > 0) {
    for (const w of backend.warnings) {
      logger.warn(`  [BACKEND_WARN] ${w}`);
    }
  }

  if (verbose && backend.unresolvedQuestions.length > 0) {
    for (const q of backend.unresolvedQuestions) {
      logger.info(`  [QUESTION] ${q}`);
    }
  }
}

function formatOrchestrationSection(
  orch: OrchestrationReport,
  logger: Logger,
  verbose?: boolean
): void {
  logger.divider();
  logger.info(`Cross-Provider Orchestration & Multi-Service Coordination (${orch.services.length} service(s)):`);
  if (orch.services.length === 0) {
    logger.info("  No services registered for orchestration.");
    return;
  }

  for (const svc of orch.services) {
    const plan = orch.proposedPlan?.services.find((s) => s.serviceId === svc.id);
    const provider = plan?.selectedProvider ?? "none";
    const statusTag =
      plan?.status === "ready"
        ? "[READY]"
        : plan?.status === "completed"
        ? "[LINKED/READY]"
        : `[${(plan?.status ?? "pending").toUpperCase()}]`;
    const linkageStr = svc.existingLinkage.hasExistingLinkage ? " (existing linkage)" : "";

    logger.info(
      `  • ${svc.name} (${svc.rootDirectory}) [${svc.serviceType}] -> Provider: ${provider}${linkageStr} ${statusTag}`
    );
    if (plan && plan.dependencies.length > 0) {
      logger.info(`    Dependencies : ${plan.dependencies.join(", ")}`);
    }
    if (plan && plan.requiredApprovals.length > 0) {
      logger.info(`    Approvals    : ${plan.requiredApprovals.length} required`);
    }
  }

  if (orch.dependencyGraph.executionOrder.length > 0) {
    logger.info(`  Execution Order: ${orch.dependencyGraph.executionOrder.join(" -> ")}`);
  }

  if (orch.blockers.length > 0) {
    for (const b of orch.blockers) {
      logger.warn(`  [ORCHESTRATION_BLOCKER] ${b}`);
    }
  }
}

export function executeAnalyzeCommand(
  context: CliExecutionContext,
  logger: Logger,
  writeRawJson?: (jsonText: string) => void,
  options: ExecuteAnalyzeOptions = {}
): CommandExecutionResult<ProjectAnalysis> {
  const targetDir = options.targetDir ? path.resolve(context.cwd, options.targetDir) : context.cwd;

  if (!safeDirectoryExists(targetDir)) {
    throw new LaunchFlowError(
      `Project directory does not exist or is not a directory: ${targetDir}`,
      "INVALID_PROJECT_DIRECTORY",
      "Provide a valid existing directory path to analyze."
    );
  }

  const rawAnalysis = analyzeProject(targetDir);

  let backendIntelligence: BackendIntelligenceReport | undefined;
  try {
    backendIntelligence = synthesizeBackendIntelligence(targetDir, {
      existingAnalysis: rawAnalysis
    });
  } catch {
    // Graceful fallback
  }

  let orchestration: OrchestrationReport | undefined;
  try {
    orchestration = synthesizeOrchestrationIntelligence(targetDir, rawAnalysis, backendIntelligence);
  } catch {
    // Graceful fallback
  }

  const analysis: ProjectAnalysis = {
    ...rawAnalysis,
    ...(backendIntelligence !== undefined ? { backendIntelligence } : {}),
    ...(orchestration !== undefined ? { orchestration } : {})
  };

  if (context.json) {
    const serialized = JSON.stringify(analysis, null, 2);
    if (writeRawJson) {
      writeRawJson(serialized);
    }
    return {
      success: true,
      command: "analyze",
      summary: `Project analysis complete for ${analysis.projectName} (${analysis.primaryFramework}).`,
      permissionLevel: "read-only",
      implemented: true,
      phase: "Phase 1",
      data: analysis
    };
  }

  // 1. Project Overview Header
  logger.info(`LaunchFlow Project Analysis Report — ${analysis.projectName}`);
  logger.divider();
  logger.info(`Root Directory     : ${analysis.rootDir}`);
  logger.info(`Project Category   : ${analysis.category}`);
  const intelligence = analysis.intelligence;
  const primaryFwDisplay =
    intelligence &&
    (intelligence.summary.primaryFrontend !== "none" || intelligence.summary.primaryBackend !== "none")
      ? [
          ...(intelligence.summary.primaryFrontend !== "none" ? [`${intelligence.summary.primaryFrontend} (frontend)`] : []),
          ...(intelligence.summary.primaryBackend !== "none" ? [`${intelligence.summary.primaryBackend} (backend)`] : [])
        ].join(", ")
      : analysis.primaryFramework;

  logger.info(`Primary Framework  : ${primaryFwDisplay}`);
  logger.info(`All Frameworks     : ${analysis.frameworks.join(", ")}`);
  logger.info(
    `Languages          : ${analysis.languages.length > 0 ? analysis.languages.join(", ") : "unknown"}`
  );
  logger.info(
    `Package Manager    : ${analysis.packageManager.name}${analysis.packageManager.lockfile ? ` (${analysis.packageManager.lockfile})` : ""}${analysis.packageManager.isMonorepo ? " [Monorepo Workspace]" : ""}`
  );

  const scriptNames = Object.keys(analysis.packageJson.scripts);
  logger.info(
    `Scripts Detected   : ${scriptNames.length > 0 ? scriptNames.join(", ") : "none"}`
  );
  logger.info(`Existing Configs   : ${formatDetectedProviders(analysis)}`);

  if (analysis.git.isGitRepo) {
    const cleanLabel = analysis.git.isClean
      ? "clean"
      : `${analysis.git.uncommittedChangesCount} uncommitted change(s)`;
    const repoLabel = analysis.git.githubRepo
      ? `GitHub: ${analysis.git.githubRepo.owner}/${analysis.git.githubRepo.repo}`
      : (analysis.git.remoteOriginUrl ?? "no origin remote");
    logger.info(
      `Git Repository     : branch "${analysis.git.currentBranch ?? "detached"}" (${cleanLabel}) — ${repoLabel}`
    );
  } else {
    logger.info("Git Repository     : Not initialized");
  }

  // 2. Synthesized Intelligence Sections
  if (intelligence) {
    formatComponentsSection(intelligence.components, logger, options.verbose || context.verbose);
    formatDatabasesSection(intelligence.databases, intelligence.baas, logger, options.verbose || context.verbose);
    formatInfrastructureSection(intelligence.infrastructure, logger);
    formatProvidersSection(intelligence.providers, logger, options.verbose || context.verbose);
    if (analysis.backendIntelligence) {
      formatBackendHostingSection(analysis.backendIntelligence, logger, options.verbose || context.verbose);
    }
  } else if (analysis.subprojects.length > 0) {
    logger.divider();
    logger.info(`Discovered Workspace Applications / Packages (${analysis.subprojects.length}):`);
    for (const sub of analysis.subprojects) {
      logger.info(
        `  • ${sub.name} (${sub.relativePath}) — framework: ${sub.primaryFramework}, category: ${sub.category}`
      );
    }
    if (analysis.backendIntelligence) {
      formatBackendHostingSection(analysis.backendIntelligence, logger, options.verbose || context.verbose);
    }
  } else if (analysis.backendIntelligence) {
    formatBackendHostingSection(analysis.backendIntelligence, logger, options.verbose || context.verbose);
  }

  if (analysis.orchestration) {
    formatOrchestrationSection(analysis.orchestration, logger, options.verbose || context.verbose);
  }

  // 3. Readiness Evaluations & Actionable Gaps
  logger.divider();
  if (analysis.webReadiness.applicable) {
    if (analysis.webReadiness.ready) {
      logger.success(
        `Web Pipeline Readiness     : READY (build: ${analysis.webReadiness.buildCommand ?? "static"}, output: ${analysis.webReadiness.inferredOutputDir ?? "."})`
      );
    } else {
      logger.warn(
        `Web Pipeline Readiness     : INCOMPLETE (${analysis.webReadiness.missingPrerequisites.join("; ")})`
      );
    }
  } else {
    logger.info("Web Pipeline Readiness     : Not applicable for this project");
  }

  if (analysis.androidReadiness.applicable) {
    if (analysis.androidReadiness.ready) {
      logger.success(
        `Android Pipeline Readiness : READY (provider: ${analysis.androidReadiness.providerType}, package: ${analysis.androidReadiness.applicationId ?? "unknown"}, version: ${analysis.androidReadiness.versionName ?? "unknown"})`
      );
    } else {
      logger.warn(
        `Android Pipeline Readiness : INCOMPLETE (${analysis.androidReadiness.missingPrerequisites.join("; ")})`
      );
    }
  } else {
    logger.info("Android Pipeline Readiness : Not applicable for this project");
  }

  if (intelligence && intelligence.gaps.length > 0) {
    logger.divider();
    logger.info(`Architectural Gaps & Recommendations (${intelligence.gaps.length}):`);
    for (const gap of intelligence.gaps) {
      const tag = gap.severity === "blocking" ? "[BLOCKING]" : gap.severity === "warning" ? "[WARN]" : "[INFO]";
      logger.info(`  ${tag} [${gap.domain}] ${gap.description}`);
      logger.info(`         Suggestion: ${gap.suggestion}`);
    }
  }

  if (analysis.warnings.length > 0) {
    logger.divider();
    logger.warn(`Warnings & Suggestions (${analysis.warnings.length}):`);
    for (const warning of analysis.warnings) {
      logger.warn(`  [${warning.code}] ${warning.message}`);
      if (warning.suggestion) {
        logger.info(`    Suggestion: ${warning.suggestion}`);
      }
    }
  }

  logger.divider();
  logger.success("Read-only analysis complete. No files were created or modified.");

  return {
    success: true,
    command: "analyze",
    summary: `Project analysis complete for ${analysis.projectName} (${analysis.primaryFramework}).`,
    permissionLevel: "read-only",
    implemented: true,
    phase: "Phase 1",
    data: analysis
  };
}
