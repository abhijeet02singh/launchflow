import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  analyzeProject,
  discoverComponents,
  discoverDatabases,
  inspectDrizzleConfig,
  inspectPrismaSchema
} from "@launchflow/detector";

const tempDirs: string[] = [];

function createFixtureDir(prefix = "launchflow-p1-db-"): string {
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

describe("Phase 1 Milestone 1.3 — Multi-Database, ORM & BaaS Detection", () => {
  it("Scenario 1: detects PostgreSQL with Prisma schema", () => {
    const dir = createFixtureDir("prisma-pg-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "pg-app",
        dependencies: { "@prisma/client": "^5.10.0" },
        devDependencies: { prisma: "^5.10.0" }
      })
    );
    writeFile(
      dir,
      "prisma/schema.prisma",
      `datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

generator client {
  provider = "prisma-client-js"
}

model User {
  id    Int     @id @default(autoincrement())
  email String  @unique
}
`
    );

    const res = discoverDatabases(dir);
    expect(res.databases.length).toBe(1);

    const db = res.databases[0];
    expect(db?.databaseType).toBe("postgresql");
    expect(db?.ormOrClients).toEqual(["prisma"]);
    expect(db?.configStatus).toBe("configured");
    expect(db?.connectivity).toBe("unverified");
    expect(db?.schemaFiles).toContain("prisma/schema.prisma");
    expect(db?.envKeyReferences).toContain("DATABASE_URL");
    expect(db?.evidence.confidence).toBe("high");
  });

  it("Scenario 2: detects MySQL with Prisma schema", () => {
    const dir = createFixtureDir("prisma-mysql-");
    writeFile(
      dir,
      "schema.prisma",
      `datasource db {
  provider = "mysql"
  url      = env("MYSQL_URL")
}
`
    );

    const res = discoverDatabases(dir);
    expect(res.databases.length).toBe(1);
    expect(res.databases[0]?.databaseType).toBe("mysql");
    expect(res.databases[0]?.ormOrClients).toContain("prisma");
    expect(res.databases[0]?.envKeyReferences).toContain("MYSQL_URL");
  });

  it("Scenario 3: detects SQLite embedded database", () => {
    const dir = createFixtureDir("sqlite-app-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "sqlite-service",
        dependencies: { "better-sqlite3": "^9.4.0" }
      })
    );

    const res = discoverDatabases(dir);
    expect(res.databases.length).toBe(1);
    expect(res.databases[0]?.databaseType).toBe("sqlite");
    expect(res.databases[0]?.configStatus).toBe("configured");
    expect(res.databases[0]?.connectivity).toBe("unverified");
  });

  it("Scenario 4: detects MongoDB with Mongoose", () => {
    const dir = createFixtureDir("mongo-app-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "mongo-service",
        dependencies: { mongoose: "^8.2.0" }
      })
    );

    const res = discoverDatabases(dir);
    expect(res.databases.length).toBe(1);
    expect(res.databases[0]?.databaseType).toBe("mongodb");
    expect(res.databases[0]?.ormOrClients).toContain("mongoose");
    expect(res.databases[0]?.configStatus).toBe("configured");
  });

  it("Scenario 5: detects Redis with ioredis client", () => {
    const dir = createFixtureDir("redis-app-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "redis-cache-service",
        dependencies: { ioredis: "^5.3.2" }
      })
    );

    const res = discoverDatabases(dir);
    expect(res.databases.length).toBe(1);
    expect(res.databases[0]?.databaseType).toBe("redis");
    expect(res.databases[0]?.ormOrClients).toContain("redis-client");
    expect(res.databases[0]?.connectivity).toBe("unverified");
  });

  it("Scenario 6: detects Python SQLAlchemy with PostgreSQL", () => {
    const dir = createFixtureDir("py-sqlalchemy-pg-");
    writeFile(
      dir,
      "requirements.txt",
      `sqlalchemy>=2.0.25\npsycopg2-binary>=2.9.9\n`
    );

    const res = discoverDatabases(dir);
    expect(res.databases.length).toBe(1);
    expect(res.databases[0]?.databaseType).toBe("postgresql");
    expect(res.databases[0]?.ormOrClients).toContain("sqlalchemy");
    expect(res.databases[0]?.connectivity).toBe("unverified");
  });

  it("Scenario 7: discovers multiple databases in one project (PostgreSQL + Redis)", () => {
    const dir = createFixtureDir("multi-db-app-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "full-service",
        dependencies: {
          "@prisma/client": "^5.10.0",
          ioredis: "^5.3.0"
        }
      })
    );
    writeFile(
      dir,
      "prisma/schema.prisma",
      `datasource db {
  provider = "postgresql"
  url      = env("POSTGRES_PRISMA_URL")
}
`
    );

    const res = discoverDatabases(dir);
    expect(res.databases.length).toBe(2);

    const pg = res.databases.find((d) => d.databaseType === "postgresql");
    const redis = res.databases.find((d) => d.databaseType === "redis");

    expect(pg).toBeDefined();
    expect(pg?.ormOrClients).toContain("prisma");
    expect(pg?.configStatus).toBe("configured");

    expect(redis).toBeDefined();
    expect(redis?.ormOrClients).toContain("redis-client");
  });

  it("Scenario 8: discovers multiple ORM/client detections for one database", () => {
    const dir = createFixtureDir("multi-orm-app-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "hybrid-orm-app",
        dependencies: {
          typeorm: "^0.3.20",
          pg: "^8.11.0"
        }
      })
    );
    writeFile(dir, "ormconfig.json", JSON.stringify({ type: "postgres" }));

    const res = discoverDatabases(dir);
    expect(res.databases.length).toBe(1);
    expect(res.databases[0]?.databaseType).toBe("postgresql");
    expect(res.databases[0]?.ormOrClients).toContain("typeorm");
    expect(res.databases[0]?.configFiles).toContain("ormconfig.json");
  });

  it("Scenario 9: detects Supabase configuration and client dependencies", () => {
    const dir = createFixtureDir("supabase-app-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "supabase-client-app",
        dependencies: { "@supabase/supabase-js": "^2.39.0" }
      })
    );
    writeFile(
      dir,
      "supabase/config.toml",
      `[project_id]
id = "my-test-project"
`
    );

    const res = discoverDatabases(dir);
    expect(res.baas.length).toBe(1);

    const sb = res.baas[0];
    expect(sb?.provider).toBe("supabase");
    expect(sb?.status).toBe("configured");
    expect(sb?.configFiles).toContain("supabase/config.toml");
  });

  it("Scenario 10: detects Firebase configuration files", () => {
    const dir = createFixtureDir("firebase-app-");
    writeFile(
      dir,
      "firebase.json",
      JSON.stringify({
        hosting: { public: "dist" },
        firestore: { rules: "firestore.rules" }
      })
    );
    writeFile(dir, ".firebaserc", JSON.stringify({ projects: { default: "my-fb-app" } }));

    const res = discoverDatabases(dir);
    expect(res.baas.length).toBe(1);

    const fb = res.baas[0];
    expect(fb?.provider).toBe("firebase");
    expect(fb?.status).toBe("configured");
    expect(fb?.configFiles).toContain("firebase.json");
    expect(fb?.configFiles).toContain(".firebaserc");
  });

  it("Scenario 11: classifies missing or incomplete database configuration as detected-unconfigured", () => {
    const dir = createFixtureDir("unconfigured-db-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "orphan-prisma",
        dependencies: { "@prisma/client": "^5.0.0" }
        // schema.prisma is missing!
      })
    );

    const res = discoverDatabases(dir);
    expect(res.databases.length).toBe(1);
    expect(res.databases[0]?.databaseType).toBe("postgresql");
    expect(res.databases[0]?.configStatus).toBe("detected-unconfigured");
    expect(res.databases[0]?.schemaFiles.length).toBe(0);
  });

  it("Scenario 12: extracts environment key reference without secret exposure", () => {
    const dir = createFixtureDir("env-key-extract-");
    writeFile(
      dir,
      ".env",
      `DATABASE_URL=postgres://admin:super_secret_password_never_expose@db.internal:5432/prod\n`
    );
    writeFile(
      dir,
      "prisma/schema.prisma",
      `datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}
`
    );

    const res = discoverDatabases(dir);
    const db = res.databases[0];
    expect(db?.envKeyReferences).toEqual(["DATABASE_URL"]);

    // Assert that the serialized report contains zero secret credentials
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain("super_secret_password_never_expose");
    expect(serialized).not.toContain("db.internal");
  });

  it("Scenario 13: prevents false-positive detection on unrelated strings", () => {
    const dir = createFixtureDir("false-positive-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "just-a-website",
        dependencies: { lodash: "^4.17.21", chalk: "^5.0.0" }
      })
    );
    writeFile(dir, "README.md", "We might use PostgreSQL or MongoDB in the future.");

    const res = discoverDatabases(dir);
    expect(res.databases).toEqual([]);
    expect(res.baas).toEqual([]);
  });

  it("Scenario 14: discovers databases in monorepo subprojects", () => {
    const dir = createFixtureDir("monorepo-db-");
    writeFile(
      dir,
      "apps/web/package.json",
      JSON.stringify({
        name: "web",
        dependencies: { "@supabase/supabase-js": "^2.0.0" }
      })
    );
    writeFile(dir, "apps/web/supabase/config.toml", `project_id = "test"`);

    writeFile(
      dir,
      "services/api/package.json",
      JSON.stringify({
        name: "api",
        dependencies: { "@prisma/client": "^5.0.0" }
      })
    );
    writeFile(
      dir,
      "services/api/prisma/schema.prisma",
      `datasource db {
  provider = "postgresql"
  url      = env("API_DATABASE_URL")
}
`
    );

    const res = discoverDatabases(dir);
    expect(res.databases.length).toBe(1);
    expect(res.databases[0]?.relativePath).toBe("services/api");
    expect(res.databases[0]?.databaseType).toBe("postgresql");
    expect(res.databases[0]?.envKeyReferences).toContain("API_DATABASE_URL");

    expect(res.baas.length).toBe(1);
    expect(res.baas[0]?.provider).toBe("supabase");
  });

  it("Scenario 15: normalizes relative paths consistently on Windows and POSIX", () => {
    const dir = createFixtureDir("path-norm-");
    writeFile(
      dir,
      "services/billing/drizzle.config.ts",
      `export default {
  dialect: "postgresql",
  schema: "./schema.ts",
  dbCredentials: { url: process.env.BILLING_DB_URL }
};
`
    );

    const res = discoverDatabases(dir);
    expect(res.databases.length).toBe(1);
    expect(res.databases[0]?.relativePath).toBe("services/billing");
    expect(res.databases[0]?.configFiles).toContain("drizzle.config.ts");
    expect(res.databases[0]?.envKeyReferences).toContain("BILLING_DB_URL");
  });

  it("Scenario 16: guarantees connectivity is strictly 'unverified' across all detected databases", () => {
    const dir = createFixtureDir("unverified-invariant-");
    writeFile(
      dir,
      "prisma/schema.prisma",
      `datasource db { provider = "sqlite" url = "file:./dev.db" }`
    );

    const res = discoverDatabases(dir);
    for (const db of res.databases) {
      expect(db.connectivity).toBe("unverified");
    }
  });

  it("Scenario 17: preserves backward compatibility with Milestone 1.1 core types and Milestone 1.2 components", () => {
    const dir = createFixtureDir("compat-all-");
    writeFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "compat-project",
        dependencies: { next: "14.2.0", "@prisma/client": "^5.0.0" },
        scripts: { build: "next build" }
      })
    );
    writeFile(
      dir,
      "prisma/schema.prisma",
      `datasource db { provider = "postgresql" url = env("DATABASE_URL") }`
    );

    // Test Milestone 1.2 components
    const components = discoverComponents(dir);
    expect(components.length).toBe(1);
    expect(components[0]?.framework).toBe("nextjs");

    // Test Milestone 1.3 databases
    const dbRes = discoverDatabases(dir);
    expect(dbRes.databases.length).toBe(1);
    expect(dbRes.databases[0]?.databaseType).toBe("postgresql");

    // Test legacy ProjectAnalysis
    const analysis = analyzeProject(dir);
    expect(analysis.primaryFramework).toBe("nextjs");
    expect(analysis.category).toBe("web");
    expect(analysis.webReadiness.ready).toBe(true);
  });
});

