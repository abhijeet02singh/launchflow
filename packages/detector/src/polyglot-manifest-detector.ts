import path from "node:path";
import { safeFileExists, safeReadTextFile } from "./file-scanner.js";

export interface PythonManifestInfo {
  readonly hasPythonManifest: boolean;
  readonly name: string | null;
  readonly dependencies: readonly string[];
  readonly dependencyVersions: Readonly<Record<string, string>>;
  readonly pythonVersion: string | null;
  readonly sourceFiles: readonly string[];
}

export interface JavaManifestInfo {
  readonly hasJavaManifest: boolean;
  readonly name: string | null;
  readonly isSpringBoot: boolean;
  readonly springBootVersion: string | null;
  readonly javaVersion: string | null;
  readonly isKotlin: boolean;
  readonly sourceFiles: readonly string[];
}

export interface GoManifestInfo {
  readonly hasGoManifest: boolean;
  readonly moduleName: string | null;
  readonly goVersion: string | null;
  readonly dependencies: readonly string[];
  readonly dependencyVersions: Readonly<Record<string, string>>;
  readonly sourceFiles: readonly string[];
}

/**
 * Parses a requirements.txt file line by line without evaluating scripts.
 */
export function parseRequirementsTxt(content: string): {
  readonly dependencies: readonly string[];
  readonly versions: Readonly<Record<string, string>>;
} {
  const dependencies: string[] = [];
  const versions: Record<string, string> = {};

  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    let line = rawLine.trim();
    // Strip trailing comment
    const commentIdx = line.indexOf("#");
    if (commentIdx >= 0) {
      line = line.substring(0, commentIdx).trim();
    }
    if (!line || line.startsWith("-") || line.startsWith("--")) {
      continue;
    }

    // Match package name and optional version specifier
    // e.g. fastapi>=0.100.0, django==4.2.1, flask~=3.0, uvicorn[standard]>=0.20
    const match = /^([a-zA-Z0-9_\-]+)(?:\[[^\]]*\])?\s*(?:([=><~!^]{1,2})\s*([a-zA-Z0-9_.\-]+))?/.exec(
      line
    );
    if (match && match[1]) {
      const pkgName = match[1].toLowerCase();
      dependencies.push(pkgName);
      if (match[2] && match[3]) {
        versions[pkgName] = `${match[2]}${match[3]}`;
      }
    }
  }

  return { dependencies, versions };
}

/**
 * Safely extracts package metadata and dependencies from a pyproject.toml file.
 */
export function parsePyprojectToml(content: string): {
  readonly name: string | null;
  readonly dependencies: readonly string[];
  readonly versions: Readonly<Record<string, string>>;
  readonly pythonVersion: string | null;
} {
  let name: string | null = null;
  let pythonVersion: string | null = null;
  const dependencies: string[] = [];
  const versions: Record<string, string> = {};

  const lines = content.split(/\r?\n/);
  let currentSection = "";
  let inDependenciesArray = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const sectionMatch = /^\[([a-zA-Z0-9_.-]+)\]$/.exec(trimmed);
    if (sectionMatch && sectionMatch[1]) {
      currentSection = sectionMatch[1].toLowerCase();
      inDependenciesArray = false;
      continue;
    }

    // Project name extraction
    if (
      (currentSection === "project" || currentSection === "tool.poetry") &&
      !name
    ) {
      const nameMatch = /^name\s*=\s*["']([^"']+)["']/.exec(trimmed);
      if (nameMatch && nameMatch[1]) {
        name = nameMatch[1];
      }
    }

    // Python version hint
    if (currentSection === "project" && !pythonVersion) {
      const pyMatch = /^requires-python\s*=\s*["']([^"']+)["']/.exec(trimmed);
      if (pyMatch && pyMatch[1]) {
        pythonVersion = pyMatch[1];
      }
    }

    // Standard PEP 621 dependencies array: dependencies = [ "fastapi>=0.100.0", ... ]
    if (currentSection === "project") {
      if (trimmed.startsWith("dependencies") && trimmed.includes("=")) {
        inDependenciesArray = true;
        const inlineArrayMatch = /dependencies\s*=\s*\[(.*)\]/.exec(trimmed);
        if (inlineArrayMatch && inlineArrayMatch[1]) {
          const items = inlineArrayMatch[1].split(",");
          for (const item of items) {
            extractDependencyItem(item.trim(), dependencies, versions);
          }
          inDependenciesArray = false;
          continue;
        }
      }

      if (inDependenciesArray) {
        if (trimmed.startsWith("]")) {
          inDependenciesArray = false;
        } else {
          extractDependencyItem(trimmed, dependencies, versions);
        }
        continue;
      }
    }

    // Poetry dependencies: [tool.poetry.dependencies]
    if (currentSection === "tool.poetry.dependencies") {
      const kvMatch = /^([a-zA-Z0-9_\-]+)\s*=\s*(?:["']([^"']+)["']|\{([^}]+)\})/.exec(
        trimmed
      );
      if (kvMatch && kvMatch[1]) {
        const pkg = kvMatch[1].toLowerCase();
        if (pkg === "python") {
          if (kvMatch[2]) {
            pythonVersion = kvMatch[2];
          }
        } else {
          dependencies.push(pkg);
          if (kvMatch[2]) {
            versions[pkg] = kvMatch[2];
          } else if (kvMatch[3]) {
            const verSubMatch = /version\s*=\s*["']([^"']+)["']/.exec(kvMatch[3]);
            if (verSubMatch && verSubMatch[1]) {
              versions[pkg] = verSubMatch[1];
            }
          }
        }
      }
    }
  }

  return { name, dependencies, versions, pythonVersion };
}

function extractDependencyItem(
  rawItem: string,
  dependencies: string[],
  versions: Record<string, string>
): void {
  const clean = rawItem.replace(/^["']/, "").replace(/["',]+$/, "").trim();
  if (!clean) return;
  const match = /^([a-zA-Z0-9_\-]+)(?:\[[^\]]*\])?\s*(?:([=><~!^]{1,2})\s*([a-zA-Z0-9_.\-]+))?/.exec(
    clean
  );
  if (match && match[1]) {
    const pkgName = match[1].toLowerCase();
    dependencies.push(pkgName);
    if (match[2] && match[3]) {
      versions[pkgName] = `${match[2]}${match[3]}`;
    }
  }
}

/**
 * Parses Pipfile packages section.
 */
export function parsePipfile(content: string): {
  readonly dependencies: readonly string[];
  readonly versions: Readonly<Record<string, string>>;
} {
  const dependencies: string[] = [];
  const versions: Record<string, string> = {};

  const lines = content.split(/\r?\n/);
  let inPackages = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (trimmed.startsWith("[")) {
      inPackages = /^\[packages\]/i.test(trimmed);
      continue;
    }

    if (inPackages) {
      const match = /^([a-zA-Z0-9_\-]+)\s*=\s*["']?([^"'\s#]+)["']?/.exec(trimmed);
      if (match && match[1]) {
        const pkg = match[1].toLowerCase();
        dependencies.push(pkg);
        if (match[2] && match[2] !== "*") {
          versions[pkg] = match[2];
        }
      }
    }
  }

  return { dependencies, versions };
}

/**
 * Inspects a directory for Python project manifests (pyproject.toml, requirements.txt, Pipfile).
 */
export function inspectPythonManifest(dirPath: string): PythonManifestInfo {
  let hasPython = false;
  let name: string | null = null;
  let pythonVersion: string | null = null;
  const depsSet = new Set<string>();
  const versionsMap: Record<string, string> = {};
  const sourceFiles: string[] = [];

  const pyprojectPath = path.join(dirPath, "pyproject.toml");
  if (safeFileExists(pyprojectPath)) {
    const read = safeReadTextFile(pyprojectPath);
    if (read.ok && read.content) {
      hasPython = true;
      sourceFiles.push("pyproject.toml");
      const parsed = parsePyprojectToml(read.content);
      if (parsed.name) name = parsed.name;
      if (parsed.pythonVersion) pythonVersion = parsed.pythonVersion;
      for (const d of parsed.dependencies) depsSet.add(d);
      Object.assign(versionsMap, parsed.versions);
    }
  }

  const reqPath = path.join(dirPath, "requirements.txt");
  if (safeFileExists(reqPath)) {
    const read = safeReadTextFile(reqPath);
    if (read.ok && read.content) {
      hasPython = true;
      sourceFiles.push("requirements.txt");
      const parsed = parseRequirementsTxt(read.content);
      for (const d of parsed.dependencies) depsSet.add(d);
      for (const [k, v] of Object.entries(parsed.versions)) {
        if (!versionsMap[k]) versionsMap[k] = v;
      }
    }
  }

  const pipfilePath = path.join(dirPath, "Pipfile");
  if (safeFileExists(pipfilePath)) {
    const read = safeReadTextFile(pipfilePath);
    if (read.ok && read.content) {
      hasPython = true;
      sourceFiles.push("Pipfile");
      const parsed = parsePipfile(read.content);
      for (const d of parsed.dependencies) depsSet.add(d);
      for (const [k, v] of Object.entries(parsed.versions)) {
        if (!versionsMap[k]) versionsMap[k] = v;
      }
    }
  }

  return {
    hasPythonManifest: hasPython,
    name,
    dependencies: Array.from(depsSet).sort(),
    dependencyVersions: versionsMap,
    pythonVersion,
    sourceFiles
  };
}

/**
 * Inspects a directory for Java/Kotlin manifests (pom.xml, build.gradle, build.gradle.kts).
 */
export function inspectJavaManifest(dirPath: string): JavaManifestInfo {
  let hasJava = false;
  let name: string | null = null;
  let isSpringBoot = false;
  let springBootVersion: string | null = null;
  let javaVersion: string | null = null;
  let isKotlin = false;
  const sourceFiles: string[] = [];

  const pomPath = path.join(dirPath, "pom.xml");
  if (safeFileExists(pomPath)) {
    const read = safeReadTextFile(pomPath);
    if (read.ok && read.content) {
      hasJava = true;
      sourceFiles.push("pom.xml");
      const content = read.content;

      // Extract artifactId
      const artMatch = /<artifactId>([^<]+)<\/artifactId>/.exec(content);
      if (artMatch && artMatch[1]) {
        name = artMatch[1].trim();
      }

      // Check Spring Boot parent or dependency
      if (content.includes("spring-boot-starter") || content.includes("org.springframework.boot")) {
        isSpringBoot = true;
        const parentVersionMatch = /<groupId>org\.springframework\.boot<\/groupId>\s*<artifactId>spring-boot-starter-parent<\/artifactId>\s*<version>([^<]+)<\/version>/m.exec(
          content
        );
        if (parentVersionMatch && parentVersionMatch[1]) {
          springBootVersion = parentVersionMatch[1].trim();
        }
      }

      // Java version
      const jvMatch = /<(?:java\.version|maven\.compiler\.source|maven\.compiler\.target)>([^<]+)<\//.exec(
        content
      );
      if (jvMatch && jvMatch[1]) {
        javaVersion = jvMatch[1].trim();
      }
    }
  }

  const gradleFiles = ["build.gradle", "build.gradle.kts"];
  for (const gf of gradleFiles) {
    const gPath = path.join(dirPath, gf);
    if (safeFileExists(gPath)) {
      const read = safeReadTextFile(gPath);
      if (read.ok && read.content) {
        hasJava = true;
        sourceFiles.push(gf);
        if (gf.endsWith(".kts")) isKotlin = true;
        const content = read.content;

        if (
          content.includes("org.springframework.boot") ||
          content.includes("spring-boot-starter")
        ) {
          isSpringBoot = true;
          const sbVerMatch = /id\s*\(?['"]org\.springframework\.boot['"]\)?\s*version\s*['"]([^'"]+)['"]/.exec(
            content
          );
          if (sbVerMatch && sbVerMatch[1]) {
            springBootVersion = sbVerMatch[1].trim();
          }
        }

        // Java version
        const jvMatch = /(?:sourceCompatibility|jvmTarget)\s*=\s*(?:JavaVersion\.VERSION_)?['"]?([0-9._]+)['"]?/.exec(
          content
        );
        if (jvMatch && jvMatch[1]) {
          javaVersion = jvMatch[1].trim();
        }
      }
    }
  }

  return {
    hasJavaManifest: hasJava,
    name,
    isSpringBoot,
    springBootVersion,
    javaVersion,
    isKotlin,
    sourceFiles
  };
}

/**
 * Inspects a directory for Go manifests (go.mod).
 */
export function inspectGoManifest(dirPath: string): GoManifestInfo {
  const goModPath = path.join(dirPath, "go.mod");
  if (!safeFileExists(goModPath)) {
    return {
      hasGoManifest: false,
      moduleName: null,
      goVersion: null,
      dependencies: [],
      dependencyVersions: {},
      sourceFiles: []
    };
  }

  const read = safeReadTextFile(goModPath);
  if (!read.ok || !read.content) {
    return {
      hasGoManifest: true,
      moduleName: null,
      goVersion: null,
      dependencies: [],
      dependencyVersions: {},
      sourceFiles: ["go.mod"]
    };
  }

  let moduleName: string | null = null;
  let goVersion: string | null = null;
  const dependencies: string[] = [];
  const dependencyVersions: Record<string, string> = {};

  const lines = read.content.split(/\r?\n/);
  let inRequireBlock = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("//")) continue;

    if (trimmed.startsWith("module ")) {
      moduleName = trimmed.substring(7).trim();
      continue;
    }

    if (trimmed.startsWith("go ")) {
      goVersion = trimmed.substring(3).trim();
      continue;
    }

    if (trimmed.startsWith("require (")) {
      inRequireBlock = true;
      continue;
    }

    if (inRequireBlock) {
      if (trimmed === ")") {
        inRequireBlock = false;
      } else {
        const parts = trimmed.split(/\s+/);
        if (parts[0]) {
          dependencies.push(parts[0]);
          if (parts[1]) {
            dependencyVersions[parts[0]] = parts[1];
          }
        }
      }
      continue;
    }

    if (trimmed.startsWith("require ")) {
      const parts = trimmed.substring(8).trim().split(/\s+/);
      if (parts[0]) {
        dependencies.push(parts[0]);
        if (parts[1]) {
          dependencyVersions[parts[0]] = parts[1];
        }
      }
    }
  }

  return {
    hasGoManifest: true,
    moduleName,
    goVersion,
    dependencies,
    dependencyVersions,
    sourceFiles: ["go.mod"]
  };
}

