import { LaunchFlowError } from "@launchflow/core";

/**
 * Phase 5.1 secret guards for workflow plans.
 * Plans reference environment variables by NAME only; these guards detect raw secret
 * values anywhere in a step definition or plan without ever echoing the value.
 */

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\b(?:gh[pousr]_[A-Za-z0-9_]{16,255}|github_pat_[A-Za-z0-9_]{16,255})\b/,
  /\bsk_(?:live|test)_[A-Za-z0-9]{10,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\b(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key)\s*[:=]\s*["']?[^\s"',;]{4,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/
];

export const MIN_CUSTOM_SECRET_LENGTH = 4;

/**
 * Returns true when `text` contains a recognizable secret value or any custom secret.
 */
export function containsSecretValue(text: string, customSecrets: readonly string[] = []): boolean {
  if (!text) {
    return false;
  }
  for (const secret of customSecrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= MIN_CUSTOM_SECRET_LENGTH && text.includes(trimmed)) {
      return true;
    }
  }
  return SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Recursively walks a JSON-like value and returns the dotted path of the first string
 * (or object key) containing a secret value, or `null` when the value is clean.
 */
export function findSecretValuePath(
  value: unknown,
  customSecrets: readonly string[] = [],
  basePath = ""
): string | null {
  if (typeof value === "string") {
    return containsSecretValue(value, customSecrets) ? basePath || "<root>" : null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findSecretValuePath(value[i], customSecrets, `${basePath}[${i}]`);
      if (hit !== null) {
        return hit;
      }
    }
    return null;
  }
  if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value).sort()) {
      const childPath = basePath ? `${basePath}.${key}` : key;
      if (containsSecretValue(key, customSecrets)) {
        return childPath;
      }
      const hit = findSecretValuePath((value as Record<string, unknown>)[key], customSecrets, childPath);
      if (hit !== null) {
        return hit;
      }
    }
  }
  return null;
}

/**
 * Collects the runtime values of the given environment variable NAMES so they can be
 * treated as custom secrets. Values are only used for detection and are never stored.
 */
export function collectEnvironmentSecretValues(
  envVarNames: readonly string[],
  environment: Readonly<Record<string, string | undefined>>
): string[] {
  const values: string[] = [];
  for (const name of envVarNames) {
    const value = environment[name];
    if (typeof value === "string" && value.trim().length >= MIN_CUSTOM_SECRET_LENGTH) {
      values.push(value.trim());
    }
  }
  return values;
}

/**
 * Throws `SECRET_VALUE_IN_PLAN_FORBIDDEN` if `value` contains any secret value.
 * The error identifies the field path only and never includes the secret itself.
 */
export function assertNoSecretValues(
  value: unknown,
  context: { readonly label: string; readonly customSecrets?: readonly string[] }
): void {
  const hit = findSecretValuePath(value, context.customSecrets ?? []);
  if (hit !== null) {
    throw new LaunchFlowError(
      `A raw secret value was detected in ${context.label} at "${hit}". Plans may only reference environment variable NAMES.`,
      "SECRET_VALUE_IN_PLAN_FORBIDDEN",
      "Remove the secret value and reference it via requiredEnvVarNames instead."
    );
  }
}

