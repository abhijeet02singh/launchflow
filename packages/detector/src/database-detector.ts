import fs from "node:fs";
import path from "node:path";
import type {
  DetectedBaaSComponent,
  DetectedDatabaseComponent,
  DetectionEvidence,
  StaticConfigurationStatus,
  SupportedBaaSType,
  SupportedDatabaseType,
  SupportedOrmClient
} from "@launchflow/core";
import { normalizeRelativePath } from "./component-scanner.js";
import {
  IGNORED_DIRECTORIES,
  safeDirectoryExists,
  safeFileExists,
  safeReadJsonFile,
  safeReadTextFile
} from "./file-scanner.js";
import {
  inspectGoManifest,
  inspectPythonManifest
} from "./polyglot-manifest-detector.js";

export interface DiscoverDatabasesResult {
  readonly databases: readonly DetectedDatabaseComponent[];
  readonly baas: readonly DetectedBaaSComponent[];
}

/**
 * Parses a Prisma schema file safely without evaluating schema or env variables.
 */
export function inspectPrismaSchema(schemaPath: string): {
  readonly provider: SupportedDatabaseType | null;
  readonly envKeyReferences: readonly string[];
} {
  const read = safeReadTextFile(schemaPath);
  if (!read.ok || !read.content) {
    return { provider: null, envKeyReferences: [] };
  }

  let provider: SupportedDatabaseType | null = null;
  const envKeys = new Set<string>();

  // Extract datasource block
  const dsMatch = /datasource\s+[a-zA-Z0-9_]+\s*\{([^}]+)\}/m.exec(read.content);
  const blockContent = dsMatch && dsMatch[1] ? dsMatch[1] : read.content;

  // Extract provider
  const provMatch = /provider\s*=\s*["']([^"']+)["']/.exec(blockContent);
  if (provMatch && typeof provMatch[1] === "string") {
    const raw = provMatch[1].toLowerCase();
    if (raw === "postgresql" || raw === "postgres" || raw === "cockroachdb") {
      provider = "postgresql";
    } else if (raw === "mysql") {
      provider = "mysql";
    } else if (raw === "sqlite") {
      provider = "sqlite";
    } else if (raw === "mongodb") {
      provider = "mongodb";
    }
  }

  // Extract env references: url = env("DATABASE_URL")
  const envMatches = blockContent.matchAll(/env\s*\(\s*["']([a-zA-Z0-9_]+)["']\s*\)/g);
  for (const m of envMatches) {
    if (m[1]) {
      envKeys.add(m[1]);
    }
  }

  return { provider, envKeyReferences: Array.from(envKeys) };
}

/**
 * Safely inspects a Drizzle config file without executing it.
 */
export function inspectDrizzleConfig(configPath: string): {
  readonly dialect: SupportedDatabaseType | null;
  readonly envKeyReferences: readonly string[];
} {
  const read = safeReadTextFile(configPath);
  if (!read.ok || !read.content) {
    return { dialect: null, envKeyReferences: [] };
  }

  let dialect: SupportedDatabaseType | null = null;
  const envKeys = new Set<string>();

  // Static dialect extraction: dialect: "postgresql" | "mysql" | "sqlite"
  const dialectMatch = /dialect\s*:\s*["']([^"']+)["']/.exec(read.content);
  if (dialectMatch && dialectMatch[1]) {
    const raw = dialectMatch[1].toLowerCase();
    if (raw === "postgresql" || raw === "postgres") dialect = "postgresql";
    else if (raw === "mysql") dialect = "mysql";
    else if (raw === "sqlite") dialect = "sqlite";
  }

  // Driver-based dialect fallback
  if (!dialect) {
    const driverMatch = /driver\s*:\s*["']([^"']+)["']/.exec(read.content);
    if (driverMatch && driverMatch[1]) {
      const raw = driverMatch[1].toLowerCase();
      if (raw === "pg" || raw === "postgres") dialect = "postgresql";
      else if (raw === "mysql2") dialect = "mysql";
      else if (raw === "better-sqlite" || raw === "turso") dialect = "sqlite";
    }
  }

  // Extract process.env references
  const envMatches = read.content.matchAll(/process\.env\.([a-zA-Z0-9_]+)/g);
  for (const m of envMatches) {
    if (m[1]) envKeys.add(m[1]);
  }

  return { dialect, envKeyReferences: Array.from(envKeys) };
}

/**
 * Inspects a directory for database technologies and ORMs.
 */
function inspectDirectoryForDatabases(
  dirPath: string,
  relPath: string
): readonly DetectedDatabaseComponent[] {
  const components: DetectedDatabaseComponent[] = [];

  // Read package.json dependencies
  const pkgJsonPath = path.join(dirPath, "package.json");
  const pkgRes = safeReadJsonFile<{
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  }>(pkgJsonPath);

  const jsDeps = new Set<string>();
  if (pkgRes.valid && pkgRes.data) {
    if (pkgRes.data.dependencies) {
      for (const d of Object.keys(pkgRes.data.dependencies)) jsDeps.add(d);
    }
    if (pkgRes.data.devDependencies) {
      for (const d of Object.keys(pkgRes.data.devDependencies)) jsDeps.add(d);
    }
  }

  // Read Python manifests
  const pyManifest = inspectPythonManifest(dirPath);
  const pyDeps = new Set(pyManifest.dependencies);

  // Read Go manifests
  const goManifest = inspectGoManifest(dirPath);
  const goDeps = new Set(goManifest.dependencies);

  // 1. Prisma Inspection
  const prismaCandidates = [
    path.join(dirPath, "prisma", "schema.prisma"),
    path.join(dirPath, "schema.prisma")
  ];
  let prismaSchemaPath: string | null = null;
  for (const c of prismaCandidates) {
    if (safeFileExists(c)) {
      prismaSchemaPath = c;
      break;
    }
  }

  if (prismaSchemaPath) {
    const relSchemaPath = normalizeRelativePath(path.relative(dirPath, prismaSchemaPath));
    const prismaDetails = inspectPrismaSchema(prismaSchemaPath);
    const dbType: SupportedDatabaseType = prismaDetails.provider ?? "postgresql";

    const matchedPrismaDeps =
      jsDeps.has("@prisma/client") || jsDeps.has("prisma") ? ["prisma"] : [];

    const evidence: DetectionEvidence = {
      confidence: "high",
      rationale: `Detected ${dbType} managed by Prisma via ${relSchemaPath}`,
      matchedFiles: [relSchemaPath],
      ...(matchedPrismaDeps.length > 0 ? { matchedDependencies: matchedPrismaDeps } : {})
    };

    components.push({
      id: relPath === "." ? `${dbType}-prisma` : `${relPath}-${dbType}-prisma`,
      databaseType: dbType,
      ormOrClients: ["prisma"],
      relativePath: relPath,
      schemaFiles: [relSchemaPath],
      configFiles: [],
      envKeyReferences: prismaDetails.envKeyReferences,
      configStatus: "configured",
      connectivity: "unverified",
      evidence
    });
  } else if (jsDeps.has("@prisma/client") || jsDeps.has("prisma")) {
    // Prisma client installed but schema file missing
    components.push({
      id: relPath === "." ? "prisma-unconfigured" : `${relPath}-prisma-unconfigured`,
      databaseType: "postgresql",
      ormOrClients: ["prisma"],
      relativePath: relPath,
      schemaFiles: [],
      configFiles: [],
      envKeyReferences: [],
      configStatus: "detected-unconfigured",
      connectivity: "unverified",
      evidence: {
        confidence: "medium",
        rationale: "Prisma dependency detected in package.json but schema.prisma is missing",
        matchedFiles: ["package.json"],
        matchedDependencies: ["prisma"]
      }
    });
  }

  // 2. Drizzle Inspection
  const drizzleCandidates = [
    path.join(dirPath, "drizzle.config.ts"),
    path.join(dirPath, "drizzle.config.js"),
    path.join(dirPath, "drizzle.config.json")
  ];
  let drizzleConfigPath: string | null = null;
  for (const c of drizzleCandidates) {
    if (safeFileExists(c)) {
      drizzleConfigPath = c;
      break;
    }
  }

  if (drizzleConfigPath) {
    const relConfigPath = normalizeRelativePath(path.relative(dirPath, drizzleConfigPath));
    const drizzleDetails = inspectDrizzleConfig(drizzleConfigPath);
    const dbType: SupportedDatabaseType = drizzleDetails.dialect ?? "postgresql";

    const matchedDrizzleDeps = jsDeps.has("drizzle-orm") ? ["drizzle-orm"] : [];

    components.push({
      id: relPath === "." ? `${dbType}-drizzle` : `${relPath}-${dbType}-drizzle`,
      databaseType: dbType,
      ormOrClients: ["drizzle"],
      relativePath: relPath,
      schemaFiles: [],
      configFiles: [relConfigPath],
      envKeyReferences: drizzleDetails.envKeyReferences,
      configStatus: "configured",
      connectivity: "unverified",
      evidence: {
        confidence: "high",
        rationale: `Detected ${dbType} configured with Drizzle ORM via ${relConfigPath}`,
        matchedFiles: [relConfigPath],
        ...(matchedDrizzleDeps.length > 0 ? { matchedDependencies: matchedDrizzleDeps } : {})
      }
    });
  }

  // 3. Mongoose / MongoDB Inspection
  if (jsDeps.has("mongoose") || jsDeps.has("mongodb") || pyDeps.has("pymongo") || pyDeps.has("motor") || Array.from(goDeps).some(d => d.includes("mongo-driver"))) {
    const ormList: SupportedOrmClient[] = [];
    if (jsDeps.has("mongoose")) ormList.push("mongoose");

    const matchedDeps: string[] = [];
    if (jsDeps.has("mongoose")) matchedDeps.push("mongoose");
    if (jsDeps.has("mongodb")) matchedDeps.push("mongodb");
    if (pyDeps.has("pymongo")) matchedDeps.push("pymongo");
    if (pyDeps.has("motor")) matchedDeps.push("motor");

    // Check if MongoDB wasn't already registered via Prisma
    const alreadyRegistered = components.some(c => c.databaseType === "mongodb");
    if (!alreadyRegistered) {
      components.push({
        id: relPath === "." ? "mongodb-primary" : `${relPath}-mongodb-primary`,
        databaseType: "mongodb",
        ormOrClients: ormList.length > 0 ? ormList : ["none"],
        relativePath: relPath,
        schemaFiles: [],
        configFiles: [],
        envKeyReferences: [],
        configStatus: jsDeps.has("mongoose") ? "configured" : "detected-unconfigured",
        connectivity: "unverified",
        evidence: {
          confidence: "high",
          rationale: `Detected MongoDB via dependencies (${matchedDeps.join(", ")})`,
          matchedFiles: pkgRes.valid ? ["package.json"] : pyManifest.sourceFiles,
          matchedDependencies: matchedDeps
        }
      });
    }
  }

  // 4. Redis Inspection
  const hasIoredis = jsDeps.has("ioredis");
  const hasNodeRedis = jsDeps.has("redis");
  const hasPyRedis = pyDeps.has("redis") || pyDeps.has("redis-py");
  const hasGoRedis = Array.from(goDeps).some(d => d.includes("go-redis"));

  if (hasIoredis || hasNodeRedis || hasPyRedis || hasGoRedis) {
    const matchedDeps: string[] = [];
    if (hasIoredis) matchedDeps.push("ioredis");
    if (hasNodeRedis) matchedDeps.push("redis");
    if (hasPyRedis) matchedDeps.push("redis");
    if (hasGoRedis) matchedDeps.push("go-redis");

    components.push({
      id: relPath === "." ? "redis-cache" : `${relPath}-redis-cache`,
      databaseType: "redis",
      ormOrClients: ["redis-client"],
      relativePath: relPath,
      schemaFiles: [],
      configFiles: [],
      envKeyReferences: [],
      configStatus: "configured",
      connectivity: "unverified",
      evidence: {
        confidence: "high",
        rationale: `Detected Redis in-memory datastore via client library (${matchedDeps.join(", ")})`,
        matchedFiles: pkgRes.valid ? ["package.json"] : pyManifest.sourceFiles,
        matchedDependencies: matchedDeps
      }
    });
  }

  // 5. Python SQLAlchemy Inspection
  if (pyDeps.has("sqlalchemy")) {
    let dbType: SupportedDatabaseType = "sqlite"; // Default for standalone SQLAlchemy unless driver found
    const matchedDeps = ["sqlalchemy"];

    if (pyDeps.has("psycopg2") || pyDeps.has("psycopg2-binary") || pyDeps.has("asyncpg")) {
      dbType = "postgresql";
      if (pyDeps.has("psycopg2")) matchedDeps.push("psycopg2");
      if (pyDeps.has("psycopg2-binary")) matchedDeps.push("psycopg2-binary");
      if (pyDeps.has("asyncpg")) matchedDeps.push("asyncpg");
    } else if (pyDeps.has("mysqlclient") || pyDeps.has("pymysql")) {
      dbType = "mysql";
      if (pyDeps.has("mysqlclient")) matchedDeps.push("mysqlclient");
      if (pyDeps.has("pymysql")) matchedDeps.push("pymysql");
    }

    const alreadyRegistered = components.some(c => c.databaseType === dbType && c.ormOrClients.includes("sqlalchemy"));
    if (!alreadyRegistered) {
      components.push({
        id: relPath === "." ? `${dbType}-sqlalchemy` : `${relPath}-${dbType}-sqlalchemy`,
        databaseType: dbType,
        ormOrClients: ["sqlalchemy"],
        relativePath: relPath,
        schemaFiles: [],
        configFiles: [],
        envKeyReferences: [],
        configStatus: "configured",
        connectivity: "unverified",
        evidence: {
          confidence: "high",
          rationale: `Detected ${dbType} using SQLAlchemy ORM in Python manifest`,
          matchedFiles: pyManifest.sourceFiles,
          matchedDependencies: matchedDeps
        }
      });
    }
  }

  // 6. TypeORM / Sequelize Inspection
  if (jsDeps.has("typeorm")) {
    let dbType: SupportedDatabaseType = "postgresql";
    if (jsDeps.has("mysql") || jsDeps.has("mysql2")) dbType = "mysql";
    else if (jsDeps.has("sqlite3") || jsDeps.has("better-sqlite3")) dbType = "sqlite";
    else if (jsDeps.has("mongodb")) dbType = "mongodb";

    // Merge or add
    const existing = components.find(c => c.databaseType === dbType);
    if (existing) {
      if (!existing.ormOrClients.includes("typeorm")) {
        (existing.ormOrClients as SupportedOrmClient[]).push("typeorm");
      }
    } else {
      const ormConfigCandidates = ["ormconfig.json", "ormconfig.ts", "ormconfig.js"];
      const foundOrmConfig = ormConfigCandidates.find(f => safeFileExists(path.join(dirPath, f)));
      components.push({
        id: relPath === "." ? `${dbType}-typeorm` : `${relPath}-${dbType}-typeorm`,
        databaseType: dbType,
        ormOrClients: ["typeorm"],
        relativePath: relPath,
        schemaFiles: [],
        configFiles: foundOrmConfig ? [foundOrmConfig] : [],
        envKeyReferences: [],
        configStatus: foundOrmConfig ? "configured" : "detected-unconfigured",
        connectivity: "unverified",
        evidence: {
          confidence: "high",
          rationale: `Detected ${dbType} using TypeORM in package.json`,
          matchedFiles: ["package.json"],
          matchedDependencies: ["typeorm"]
        }
      });
    }
  }

  if (jsDeps.has("sequelize")) {
    let dbType: SupportedDatabaseType = "postgresql";
    if (jsDeps.has("mysql") || jsDeps.has("mysql2")) dbType = "mysql";
    else if (jsDeps.has("sqlite3")) dbType = "sqlite";

    const existing = components.find(c => c.databaseType === dbType);
    if (existing) {
      if (!existing.ormOrClients.includes("sequelize")) {
        (existing.ormOrClients as SupportedOrmClient[]).push("sequelize");
      }
    } else {
      const sequelizeRc = safeFileExists(path.join(dirPath, ".sequelizerc"));
      components.push({
        id: relPath === "." ? `${dbType}-sequelize` : `${relPath}-${dbType}-sequelize`,
        databaseType: dbType,
        ormOrClients: ["sequelize"],
        relativePath: relPath,
        schemaFiles: [],
        configFiles: sequelizeRc ? [".sequelizerc"] : [],
        envKeyReferences: [],
        configStatus: sequelizeRc ? "configured" : "detected-unconfigured",
        connectivity: "unverified",
        evidence: {
          confidence: "high",
          rationale: `Detected ${dbType} using Sequelize ORM in package.json`,
          matchedFiles: ["package.json"],
          matchedDependencies: ["sequelize"]
        }
      });
    }
  }

  // 7. Standalone Driver Detections (SQLite, PostgreSQL, MySQL)
  if (jsDeps.has("better-sqlite3") || jsDeps.has("sqlite3") || Array.from(goDeps).some(d => d.includes("go-sqlite3"))) {
    const alreadySqlite = components.some(c => c.databaseType === "sqlite");
    if (!alreadySqlite) {
      const matchedDeps: string[] = [];
      if (jsDeps.has("better-sqlite3")) matchedDeps.push("better-sqlite3");
      if (jsDeps.has("sqlite3")) matchedDeps.push("sqlite3");
      if (Array.from(goDeps).some(d => d.includes("go-sqlite3"))) matchedDeps.push("go-sqlite3");

      components.push({
        id: relPath === "." ? "sqlite-embedded" : `${relPath}-sqlite-embedded`,
        databaseType: "sqlite",
        ormOrClients: ["none"],
        relativePath: relPath,
        schemaFiles: [],
        configFiles: [],
        envKeyReferences: [],
        configStatus: "configured",
        connectivity: "unverified",
        evidence: {
          confidence: "high",
          rationale: `Detected SQLite embedded database via driver (${matchedDeps.join(", ")})`,
          matchedFiles: pkgRes.valid ? ["package.json"] : ["go.mod"],
          matchedDependencies: matchedDeps
        }
      });
    }
  }

  if (jsDeps.has("pg") || jsDeps.has("postgres") || jsDeps.has("pg-promise")) {
    const alreadyPg = components.some(c => c.databaseType === "postgresql");
    if (!alreadyPg) {
      const matchedDeps: string[] = [];
      if (jsDeps.has("pg")) matchedDeps.push("pg");
      if (jsDeps.has("postgres")) matchedDeps.push("postgres");
      if (jsDeps.has("pg-promise")) matchedDeps.push("pg-promise");

      components.push({
        id: relPath === "." ? "postgresql-driver" : `${relPath}-postgresql-driver`,
        databaseType: "postgresql",
        ormOrClients: ["none"],
        relativePath: relPath,
        schemaFiles: [],
        configFiles: [],
        envKeyReferences: ["DATABASE_URL", "POSTGRES_URL"],
        configStatus: "configured",
        connectivity: "unverified",
        evidence: {
          confidence: "high",
          rationale: `Detected PostgreSQL database via driver (${matchedDeps.join(", ")})`,
          matchedFiles: pkgRes.valid ? ["package.json"] : [],
          matchedDependencies: matchedDeps
        }
      });
    }
  }

  if (jsDeps.has("mysql") || jsDeps.has("mysql2")) {
    const alreadyMysql = components.some(c => c.databaseType === "mysql");
    if (!alreadyMysql) {
      const matchedDeps: string[] = [];
      if (jsDeps.has("mysql")) matchedDeps.push("mysql");
      if (jsDeps.has("mysql2")) matchedDeps.push("mysql2");

      components.push({
        id: relPath === "." ? "mysql-driver" : `${relPath}-mysql-driver`,
        databaseType: "mysql",
        ormOrClients: ["none"],
        relativePath: relPath,
        schemaFiles: [],
        configFiles: [],
        envKeyReferences: ["DATABASE_URL", "MYSQL_URL"],
        configStatus: "configured",
        connectivity: "unverified",
        evidence: {
          confidence: "high",
          rationale: `Detected MySQL database via driver (${matchedDeps.join(", ")})`,
          matchedFiles: pkgRes.valid ? ["package.json"] : [],
          matchedDependencies: matchedDeps
        }
      });
    }
  }

  return components;
}

/**
 * Inspects a directory for Backend-as-a-Service (Supabase, Firebase).
 */
function inspectDirectoryForBaaS(
  dirPath: string,
  relPath: string
): readonly DetectedBaaSComponent[] {
  const baas: DetectedBaaSComponent[] = [];

  const pkgJsonPath = path.join(dirPath, "package.json");
  const pkgRes = safeReadJsonFile<{
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  }>(pkgJsonPath);

  const jsDeps = new Set<string>();
  if (pkgRes.valid && pkgRes.data) {
    if (pkgRes.data.dependencies) {
      for (const d of Object.keys(pkgRes.data.dependencies)) jsDeps.add(d);
    }
    if (pkgRes.data.devDependencies) {
      for (const d of Object.keys(pkgRes.data.devDependencies)) jsDeps.add(d);
    }
  }

  // Supabase detection
  const hasSupabaseConfig = safeFileExists(path.join(dirPath, "supabase", "config.toml"));
  const hasSupabaseDep = jsDeps.has("@supabase/supabase-js") || jsDeps.has("@supabase/ssr");

  if (hasSupabaseConfig || hasSupabaseDep) {
    const configFiles: string[] = [];
    if (hasSupabaseConfig) configFiles.push("supabase/config.toml");
    const matchedDeps: string[] = [];
    if (jsDeps.has("@supabase/supabase-js")) matchedDeps.push("@supabase/supabase-js");
    if (jsDeps.has("@supabase/ssr")) matchedDeps.push("@supabase/ssr");

    baas.push({
      provider: "supabase",
      configFiles,
      status: hasSupabaseConfig ? "configured" : "detected-unconfigured",
      evidence: {
        confidence: hasSupabaseConfig ? "high" : "medium",
        rationale: hasSupabaseConfig
          ? "Found supabase/config.toml configuration"
          : "Supabase client dependency detected without local supabase/config.toml",
        matchedFiles: configFiles.length > 0 ? configFiles : ["package.json"],
        ...(matchedDeps.length > 0 ? { matchedDependencies: matchedDeps } : {})
      }
    });
  }

  // Firebase detection
  const hasFirebaseJson = safeFileExists(path.join(dirPath, "firebase.json"));
  const hasFirebaserc = safeFileExists(path.join(dirPath, ".firebaserc"));
  const hasFirebaseDep = jsDeps.has("firebase") || jsDeps.has("firebase-admin");

  if (hasFirebaseJson || hasFirebaserc || hasFirebaseDep) {
    const configFiles: string[] = [];
    if (hasFirebaseJson) configFiles.push("firebase.json");
    if (hasFirebaserc) configFiles.push(".firebaserc");
    const matchedDeps: string[] = [];
    if (jsDeps.has("firebase")) matchedDeps.push("firebase");
    if (jsDeps.has("firebase-admin")) matchedDeps.push("firebase-admin");

    baas.push({
      provider: "firebase",
      configFiles,
      status: configFiles.length > 0 ? "configured" : "detected-unconfigured",
      evidence: {
        confidence: configFiles.length > 0 ? "high" : "medium",
        rationale: configFiles.length > 0
          ? `Found Firebase configuration files (${configFiles.join(", ")})`
          : "Firebase SDK dependency detected without firebase.json",
        matchedFiles: configFiles.length > 0 ? configFiles : ["package.json"],
        ...(matchedDeps.length > 0 ? { matchedDependencies: matchedDeps } : {})
      }
    });
  }

  return baas;
}

/**
 * Discovers all database, ORM, and BaaS components across the workspace.
 */
export function discoverDatabases(rootDir: string): DiscoverDatabasesResult {
  const resolvedRoot = path.resolve(rootDir);
  if (!safeDirectoryExists(resolvedRoot)) {
    return { databases: [], baas: [] };
  }

  const allDatabases: DetectedDatabaseComponent[] = [];
  const allBaaS: DetectedBaaSComponent[] = [];
  const visitedDirs = new Set<string>();

  // 1. Root inspection
  visitedDirs.add(resolvedRoot);
  allDatabases.push(...inspectDirectoryForDatabases(resolvedRoot, "."));
  allBaaS.push(...inspectDirectoryForBaaS(resolvedRoot, "."));

  // 2. Multi-component / monorepo subdirectories inspection
  const subCandidateRoots = ["apps", "services", "packages", "workers", "modules"];
  for (const parent of subCandidateRoots) {
    const parentDir = path.join(resolvedRoot, parent);
    if (safeDirectoryExists(parentDir)) {
      try {
        const entries = fs.readdirSync(parentDir, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          if (entry.isDirectory() && !IGNORED_DIRECTORIES.has(entry.name) && !entry.name.startsWith(".")) {
            const subDir = path.join(parentDir, entry.name);
            if (!visitedDirs.has(subDir)) {
              visitedDirs.add(subDir);
              const relPath = normalizeRelativePath(path.relative(resolvedRoot, subDir));
              allDatabases.push(...inspectDirectoryForDatabases(subDir, relPath));
              allBaaS.push(...inspectDirectoryForBaaS(subDir, relPath));
            }
          }
        }
      } catch {
        // Safe fail-closed
      }
    }
  }

  return {
    databases: allDatabases,
    baas: allBaaS
  };
}
