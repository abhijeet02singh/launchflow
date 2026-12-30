import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  analyzeProject,
  discoverComponents,
  discoverDatabases,
  discoverInfrastructure,
  discoverMonorepoIntelligence,
  inspectKubernetesYamlContent,
  parseDockerComposeContent,
  parseHelmChartYaml
} from "@launchflow/detector";

const tempDirs: string[] = [];

function createFixtureDir(prefix = "launchflow-p1-infra-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(rootDir: string, relativePath: string, content: string): void {
  const fullPath = path.join(rootDir, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, "utf8");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Phase 1 Milestone 1.4 — Infrastructure, Container & Monorepo Intelligence", () => {
  it("Scenario 1: detects standard Dockerfile", () => {
    const dir = createFixtureDir("dockerfile-");
    writeFile(
      dir,
      "Dockerfile",
      `FROM node:20-alpine\nWORKDIR /app\nCOPY . .\nCMD ["npm", "start"]\n`
    );

    const report = discoverInfrastructure(dir);
    expect(report.intelligence.docker.hasDockerfile).toBe(true);
    expect(report.intelligence.docker.dockerfiles).toContain("Dockerfile");
    expect(report.intelligence.evidence.confidence).toBe("high");
  });

  it("Scenario 2: detects multiple Dockerfile variants across environments", () => {
    const dir = createFixtureDir("dockerfile-variants-");
    writeFile(dir, "Dockerfile", `FROM node:20`);
    writeFile(dir, "Dockerfile.dev", `FROM node:20-alpine\nENV NODE_ENV=development`);
    writeFile(dir, "Dockerfile.prod", `FROM node:20-slim\nENV NODE_ENV=production`);

    const report = discoverInfrastructure(dir);
    expect(report.intelligence.docker.dockerfiles.length).toBe(3);
    expect(report.intelligence.docker.dockerfiles).toContain("Dockerfile");
    expect(report.intelligence.docker.dockerfiles).toContain("Dockerfile.dev");
    expect(report.intelligence.docker.dockerfiles).toContain("Dockerfile.prod");
  });

  it("Scenario 3: detects Docker Compose file", () => {
    const dir = createFixtureDir("compose-single-");
    writeFile(
      dir,
      "docker-compose.yml",
      `version: '3.8'\nservices:\n  app:\n    build: .\n    ports:\n      - "3000:3000"\n`
    );

    const report = discoverInfrastructure(dir);
    expect(report.intelligence.docker.hasDockerCompose).toBe(true);
    expect(report.intelligence.docker.composeFiles).toContain("docker-compose.yml");
  });

  it("Scenario 4: detects multiple Compose services and image/build configurations", () => {
    const dir = createFixtureDir("compose-multi-services-");
    const composeContent = `services:
  web:
    build: ./apps/web
    image: myrepo/web:latest
  api:
    build: ./services/api
  cache:
    image: redis:7-alpine
`;
    writeFile(dir, "compose.yaml", composeContent);

    const report = discoverInfrastructure(dir);
    expect(report.composeDetails.length).toBe(1);

    const services = report.composeDetails[0]?.services ?? [];
    expect(services.length).toBe(3);

    const web = services.find((s) => s.name === "web");
    expect(web?.image).toBe("myrepo/web:latest");
    expect(web?.buildContext).toBe("./apps/web");

    const cache = services.find((s) => s.name === "cache");
    expect(cache?.image).toBe("redis:7-alpine");
  });

  it("Scenario 5: detects Compose service dependency relationships (depends_on)", () => {
    const dir = createFixtureDir("compose-deps-");
    const composeContent = `services:
  web:
    build: .
    depends_on:
      - api
      - cache
  api:
    build: ./api
    depends_on:
      - db
  db:
    image: postgres:16
  cache:
    image: redis:alpine
`;
    writeFile(dir, "docker-compose.yml", composeContent);

    const report = discoverInfrastructure(dir);
    const services = report.composeDetails[0]?.services ?? [];

    const web = services.find((s) => s.name === "web");
    expect(web?.dependsOn).toEqual(["api", "cache"]);

    const api = services.find((s) => s.name === "api");
    expect(api?.dependsOn).toEqual(["db"]);
  });

  it("Scenario 6: detects Kubernetes Deployment and Service manifests", () => {
    const dir = createFixtureDir("k8s-deploy-svc-");
    writeFile(
      dir,
      "k8s/deployment.yaml",
      `apiVersion: apps/v1
kind: Deployment
metadata:
  name: web-deployment
  namespace: production
spec:
  replicas: 3
`
    );
    writeFile(
      dir,
      "k8s/service.yaml",
      `apiVersion: v1
kind: Service
metadata:
  name: web-service
spec:
  type: ClusterIP
`
    );

    const report = discoverInfrastructure(dir);
    expect(report.intelligence.kubernetes.detected).toBe(true);
    expect(report.intelligence.kubernetes.manifestPaths.length).toBe(2);

    const deploy = report.kubernetesResources.find((r) => r.kind === "Deployment");
    expect(deploy?.name).toBe("web-deployment");
    expect(deploy?.namespace).toBe("production");

    const svc = report.kubernetesResources.find((r) => r.kind === "Service");
    expect(svc?.name).toBe("web-service");
  });

  it("Scenario 7: detects Kubernetes Ingress manifests", () => {
    const dir = createFixtureDir("k8s-ingress-");
    writeFile(
      dir,
      "deploy/ingress.yaml",
      `apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: app-ingress
spec:
  rules:
    - host: example.com
`
    );

    const report = discoverInfrastructure(dir);
    const ingress = report.kubernetesResources.find((r) => r.kind === "Ingress");
    expect(ingress).toBeDefined();
    expect(ingress?.name).toBe("app-ingress");
  });

  it("Scenario 8: redacts Kubernetes Secret resource values completely", () => {
    const dir = createFixtureDir("k8s-secret-");
    writeFile(
      dir,
      "k8s/secret.yaml",
      `apiVersion: v1
kind: Secret
metadata:
  name: database-credentials
type: Opaque
data:
  password: c3VwZXJfc2VjcmV0X3Bhc3N3b3JkXzEyMzQ1
stringData:
  rawSecret: "super-private-token-abc"
`
    );

    const report = discoverInfrastructure(dir);
    const secret = report.kubernetesResources.find((r) => r.kind === "Secret");

    expect(secret).toBeDefined();
    expect(secret?.name).toBe("database-credentials");
    expect(secret?.isSecret).toBe(true);

    // Verify that data values are never included in the report
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("c3VwZXJfc2VjcmV0X3Bhc3N3b3JkXzEyMzQ1");
    expect(serialized).not.toContain("super-private-token-abc");
  });

  it("Scenario 9: detects Kubernetes ConfigMap manifests", () => {
    const dir = createFixtureDir("k8s-configmap-");
    writeFile(
      dir,
      "deploy/configmap.yaml",
      `apiVersion: v1
kind: ConfigMap
metadata:
  name: app-settings
`
    );

    const report = discoverInfrastructure(dir);
    const cm = report.kubernetesResources.find((r) => r.kind === "ConfigMap");
    expect(cm).toBeDefined();
    expect(cm?.name).toBe("app-settings");
  });

  it("Scenario 10: detects Helm chart with Chart.yaml and values.yaml", () => {
    const dir = createFixtureDir("helm-chart-");
    writeFile(
      dir,
      "charts/web/Chart.yaml",
      `apiVersion: v2
name: my-web-app
version: 1.2.3
appVersion: "2.0.0"
description: Production Web Chart
`
    );
    writeFile(dir, "charts/web/values.yaml", `replicaCount: 2\n`);
    writeFile(dir, "charts/web/templates/deployment.yaml", `apiVersion: apps/v1\nkind: Deployment\n`);

    const report = discoverInfrastructure(dir);
    expect(report.intelligence.kubernetes.hasHelmChart).toBe(true);
    expect(report.helmCharts.length).toBe(1);

    const chart = report.helmCharts[0];
    expect(chart?.name).toBe("my-web-app");
    expect(chart?.version).toBe("1.2.3");
    expect(chart?.appVersion).toBe("2.0.0");
    expect(chart?.hasValuesYaml).toBe(true);
    expect(chart?.hasTemplatesDir).toBe(true);
  });

  it("Scenario 11: detects Procfile and parses process types", () => {
    const dir = createFixtureDir("procfile-app-");
    writeFile(
      dir,
      "Procfile",
      `web: node dist/server.js\nworker: python worker.py\nrelease: npx prisma migrate deploy\n`
    );

    const report = discoverInfrastructure(dir);
    expect(report.intelligence.process.hasProcfile).toBe(true);
    expect(report.processTypes).toContain("web");
    expect(report.processTypes).toContain("worker");
    expect(report.processTypes).toContain("release");
  });

  it("Scenario 12: detects Nginx configuration file", () => {
    const dir = createFixtureDir("nginx-app-");
    writeFile(
      dir,
      "nginx.conf",
      `events {}
http {
  server {
    listen 80;
    location / { proxy_pass http://localhost:3000; }
  }
}
`
    );

    const report = discoverInfrastructure(dir);
    expect(report.intelligence.process.hasNginxConfig).toBe(true);
  });

  it("Scenario 13: detects multiple infrastructure technologies in one project", () => {
    const dir = createFixtureDir("multi-infra-");
    writeFile(dir, "Dockerfile", `FROM node:20`);
    writeFile(dir, "docker-compose.yml", `services:\n  app:\n    build: .\n`);
    writeFile(dir, "k8s/deployment.yaml", `apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: app\n`);
    writeFile(dir, "Procfile", `web: node index.js\n`);
    writeFile(dir, "nginx.conf", `server { listen 80; }\n`);

    const report = discoverInfrastructure(dir);
    expect(report.intelligence.docker.hasDockerfile).toBe(true);
    expect(report.intelligence.docker.hasDockerCompose).toBe(true);
    expect(report.intelligence.kubernetes.detected).toBe(true);
    expect(report.intelligence.process.hasProcfile).toBe(true);
    expect(report.intelligence.process.hasNginxConfig).toBe(true);
  });

  it("Scenario 14: discovers infrastructure across monorepo subprojects", () => {
    const dir = createFixtureDir("monorepo-infra-");
    writeFile(dir, "apps/web/Dockerfile", `FROM node:20\nWORKDIR /app`);
    writeFile(dir, "services/api/Dockerfile", `FROM python:3.11\nWORKDIR /app`);
    writeFile(dir, "docker-compose.yml", `services:\n  web:\n    build: ./apps/web\n  api:\n    build: ./services/api\n`);

    const report = discoverInfrastructure(dir);
    expect(report.intelligence.docker.dockerfiles).toContain("apps/web/Dockerfile");
    expect(report.intelligence.docker.dockerfiles).toContain("services/api/Dockerfile");
    expect(report.intelligence.docker.composeFiles).toContain("docker-compose.yml");
  });

  it("Scenario 15: prevents duplicate infrastructure entries", () => {
    const dir = createFixtureDir("dedup-infra-");
    writeFile(dir, "Dockerfile", `FROM node:20`);

    const report = discoverInfrastructure(dir);
    const count = report.intelligence.docker.dockerfiles.filter((f) => f === "Dockerfile").length;
    expect(count).toBe(1);
  });

  it("Scenario 16: gracefully handles malformed YAML and JSON without crashing", () => {
    const dir = createFixtureDir("malformed-infra-");
    writeFile(dir, "docker-compose.yml", `{{{ Invalid YAML ::: ::: ---`);
    writeFile(dir, "k8s/bad.yaml", `@%#$! Invalid Syntax`);

    const report = discoverInfrastructure(dir);
    expect(report.intelligence.docker.hasDockerCompose).toBe(true);
    // Malformed k8s file without apiVersion/kind is skipped safely
    expect(report.kubernetesResources.length).toBe(0);
  });

  it("Scenario 17: normalizes paths consistently on Windows and POSIX", () => {
    const dir = createFixtureDir("norm-paths-");
    writeFile(dir, "deploy/k8s/service.yaml", `apiVersion: v1\nkind: Service\nmetadata:\n  name: my-svc\n`);

    const report = discoverInfrastructure(dir);
    expect(report.intelligence.kubernetes.manifestPaths[0]).toBe("deploy/k8s/service.yaml");
  });

  it("Scenario 18: bounded scanning and secret safety prevents reading .env files", () => {
    const dir = createFixtureDir("env-safety-");
    writeFile(dir, ".env", `SECRET_DATABASE_PASS=prod_top_secret_12345\n`);
    writeFile(dir, ".env.example", `DATABASE_URL=\nPORT=\n`);

    const report = discoverInfrastructure(dir);
    const envConfig = report.intelligence.envConfiguration;

    expect(envConfig.envFilesPresent).toContain(".env");
    expect(envConfig.templateFilesPresent).toContain(".env.example");
    expect(envConfig.declaredVariableKeys).toEqual(["DATABASE_URL", "PORT"]);

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("prod_top_secret_12345");
  });

  it("Scenario 19: preserves backward compatibility with Milestones 1.1, 1.2, and 1.3", () => {
    const dir = createFixtureDir("compat-all-milestones-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "fullstack-monorepo",
        workspaces: ["apps/*", "packages/*"]
      })
    );
    writeFile(
      dir,
      "turbo.json",
      JSON.stringify({
        tasks: {
          build: { dependsOn: ["^build"] },
          test: {},
          lint: {}
        }
      })
    );
    writeFile(
      dir,
      "apps/web/package.json",
      JSON.stringify({
        name: "@acme/web",
        dependencies: { next: "14.2.0", "@acme/ui": "workspace:*" },
        scripts: { build: "next build" }
      })
    );
    writeFile(
      dir,
      "packages/ui/package.json",
      JSON.stringify({
        name: "@acme/ui",
        dependencies: { react: "^18.2.0" }
      })
    );
    writeFile(
      dir,
      "Dockerfile",
      `FROM node:20-alpine\nWORKDIR /app`
    );

    // 1. Monorepo Intelligence
    const monorepo = discoverMonorepoIntelligence(dir);
    expect(monorepo.isMonorepo).toBe(true);
    expect(monorepo.tool).toBe("turborepo");
    expect(monorepo.pipelineTasks).toEqual(["build", "lint", "test"]);
    expect(monorepo.packageGraph.length).toBe(2);

    const webNode = monorepo.packageGraph.find((p) => p.name === "@acme/web");
    expect(webNode?.internalDependencies).toContain("@acme/ui");

    // 2. Component Discovery (Milestone 1.2)
    const components = discoverComponents(dir);
    expect(components.length).toBe(3);
    expect(components.find((c) => c.name === "@acme/web")).toBeDefined();
    expect(components.find((c) => c.name === "@acme/ui")).toBeDefined();

    // 3. Infrastructure Discovery (Milestone 1.4)
    const infra = discoverInfrastructure(dir);
    expect(infra.intelligence.docker.hasDockerfile).toBe(true);

    // 4. Legacy ProjectAnalysis compatibility
    const analysis = analyzeProject(dir);
    expect(analysis.projectName).toBe("fullstack-monorepo");
    expect(analysis.category).toBe("web");
  });
});
