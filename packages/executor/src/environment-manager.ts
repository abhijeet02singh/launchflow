import { LaunchFlowError } from "@launchflow/core";

export const WHITELISTED_SYSTEM_ENV_VARS = [
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "COMSPEC",
  "WINDIR",
  "TEMP",
  "TMP",
  "HOME",
  "USERPROFILE",
  "LANG",
  "LC_ALL",
  "NODE_ENV"
] as const;

export interface BuildEnvironmentOptions {
  readonly requiredEnvVarNames: readonly string[];
  readonly contextEnvironment?: Readonly<Record<string, string | undefined>>;
  readonly systemEnvironment?: Readonly<Record<string, string | undefined>>;
  readonly stepId: string;
}

export interface BuiltProcessEnvironment {
  readonly env: NodeJS.ProcessEnv;
  readonly collectedSecrets: readonly string[];
}

/**
 * Builds a sanitized environment for child-process execution:
 * - Retains safe system variables (PATH, TEMP, SYSTEMROOT, etc.)
 * - Injects required environment variables explicitly requested by the step
 * - Rejects execution if a required environment variable is missing
 * - Returns collected secret values to register with streaming redactors
 */
export function buildProcessEnvironment(
  options: BuildEnvironmentOptions
): BuiltProcessEnvironment {
  const env: NodeJS.ProcessEnv = {};
  const sysEnv = options.systemEnvironment ?? process.env;
  const ctxEnv = options.contextEnvironment ?? {};
  const collectedSecrets: string[] = [];

  // 1. Inherit safe system environment variables
  for (const name of WHITELISTED_SYSTEM_ENV_VARS) {
    // Windows env vars are case-insensitive
    const matchKey = Object.keys(sysEnv).find(
      (k) => k.toUpperCase() === name.toUpperCase()
    );
    if (matchKey && sysEnv[matchKey] !== undefined) {
      env[matchKey] = sysEnv[matchKey];
    }
  }

  // 2. Inject and validate step-declared required variables
  for (const name of options.requiredEnvVarNames) {
    const value = ctxEnv[name] ?? sysEnv[name];
    if (value === undefined || value === "") {
      throw new LaunchFlowError(
        `Step "${options.stepId}" requires environment variable "${name}", but it is not set.`,
        "MISSING_REQUIRED_ENVIRONMENT_VARIABLE",
        `Configure "${name}" in the environment before executing this step.`
      );
    }
    env[name] = value;
    if (value.trim().length >= 4) {
      collectedSecrets.push(value.trim());
    }
  }

  return { env, collectedSecrets };
}

