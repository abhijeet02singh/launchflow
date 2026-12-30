import type {
  ComponentRole,
  ConfidenceLevel,
  ProjectIntelligenceReport,
  SetupRecommendation
} from "@launchflow/core";

export function evaluateSetupRecommendations(
  intelligence: ProjectIntelligenceReport
): readonly SetupRecommendation[] {
  const recommendations: SetupRecommendation[] = [];

  // 1. CI/CD & Version Control Recommendation
  recommendations.push({
    targetRole: "ci-cd",
    providerId: "github-actions",
    displayName: "GitHub Actions",
    confidence: "high",
    rationale: "Automated workflow orchestration integrated directly with repository.",
    matchedCapabilities: ["ci-cd", "workflow-automation", "secret-management"],
    warnings: []
  });

  // 2. Component-by-Component Evaluation
  for (const comp of intelligence.components) {
    if (comp.role === "frontend") {
      if (comp.framework === "nextjs") {
        recommendations.push({
          targetComponentId: comp.id,
          targetRole: "frontend",
          providerId: "vercel",
          displayName: "Vercel",
          confidence: "high",
          rationale: "Native zero-config deployment and edge optimizations for Next.js.",
          matchedCapabilities: ["serverless-ssr", "edge-functions", "preview-environments"],
          warnings: []
        });
        recommendations.push({
          targetComponentId: comp.id,
          targetRole: "frontend",
          providerId: "netlify",
          displayName: "Netlify",
          confidence: "medium",
          rationale: "Fullstack Next.js hosting with serverless adapter support.",
          matchedCapabilities: ["next-runtime", "preview-environments"],
          warnings: []
        });
      } else {
        recommendations.push({
          targetComponentId: comp.id,
          targetRole: "frontend",
          providerId: "vercel",
          displayName: "Vercel",
          confidence: "high",
          rationale: `High-performance static and edge hosting for ${comp.framework}.`,
          matchedCapabilities: ["static-hosting", "preview-environments"],
          warnings: []
        });
        recommendations.push({
          targetComponentId: comp.id,
          targetRole: "frontend",
          providerId: "netlify",
          displayName: "Netlify",
          confidence: "high",
          rationale: `Optimized modern web hosting for ${comp.framework}.`,
          matchedCapabilities: ["static-hosting", "deploy-previews"],
          warnings: []
        });
      }
    } else if (comp.role === "backend") {
      const hasDocker = intelligence.infrastructure.docker.hasDockerfile;
      recommendations.push({
        targetComponentId: comp.id,
        targetRole: "backend",
        providerId: "railway",
        displayName: "Railway",
        confidence: hasDocker ? "high" : "medium",
        rationale: `Scalable service runner with native ${hasDocker ? "Dockerfile" : comp.runtime} support.`,
        matchedCapabilities: ["container-deployment", "persistent-services", "private-networking"],
        warnings: []
      });
      recommendations.push({
        targetComponentId: comp.id,
        targetRole: "backend",
        providerId: "render",
        displayName: "Render",
        confidence: "medium",
        rationale: `Managed web services and background workers for ${comp.framework}.`,
        matchedCapabilities: ["managed-web-services", "auto-deploys"],
        warnings: []
      });
    } else if (comp.role === "mobile") {
      recommendations.push({
        targetComponentId: comp.id,
        targetRole: "mobile",
        providerId: "expo-eas",
        displayName: "Expo / EAS",
        confidence: comp.framework === "expo" ? "high" : "medium",
        rationale: "Cloud build profiles, credential signing, and deployment for Expo applications.",
        matchedCapabilities: ["cloud-builds", "app-store-submission", "keystore-management"],
        warnings: []
      });
    }
  }

  // 3. Database Evaluation
  for (const db of intelligence.databases) {
    if (db.databaseType === "postgresql") {
      recommendations.push({
        targetRole: "database",
        providerId: "supabase",
        displayName: "Supabase",
        confidence: "high",
        rationale: "Managed PostgreSQL with built-in connection pooling and database studio.",
        matchedCapabilities: ["managed-postgres", "pgvector", "connection-pooling"],
        warnings: []
      });
      recommendations.push({
        targetRole: "database",
        providerId: "neon",
        displayName: "Neon",
        confidence: "high",
        rationale: "Serverless PostgreSQL with connection pooling and scale-to-zero compute.",
        matchedCapabilities: ["serverless-postgres", "database-branching", "pooling"],
        warnings: []
      });
    } else if (db.databaseType === "mongodb") {
      recommendations.push({
        targetRole: "database",
        providerId: "mongodb-atlas",
        displayName: "MongoDB Atlas",
        confidence: "high",
        rationale: "Fully managed MongoDB cloud database clusters.",
        matchedCapabilities: ["managed-mongodb", "document-store"],
        warnings: []
      });
    }
  }

  return recommendations;
}

