export type LogLevel = "debug" | "info" | "step" | "success" | "warn" | "error";

export interface LogEntry {
  readonly timestamp: string;
  readonly level: LogLevel;
  readonly message: string;
  readonly context?: Record<string, unknown>;
}

export interface LoggerOptions {
  readonly verbose?: boolean;
  readonly silent?: boolean;
  readonly json?: boolean;
  readonly secrets?: readonly string[];
  readonly writer?: {
    stdout: (text: string) => void;
    stderr: (text: string) => void;
  };
}

const BUILTIN_SECRET_PATTERNS: readonly RegExp[] = [
  // GitHub tokens (ghp_, gho_, ghu_, ghs_, ghr_, github_pat_)
  /\b(?:gh[pousr]_[A-Za-z0-9_]{16,255}|github_pat_[A-Za-z0-9_]{16,255})\b/g,
  // Bearer tokens in strings
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  // Common key=value or token: value patterns for sensitive credentials
  /((?:token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|keystore[_-]?password|expo[_-]?token|vercel[_-]?token|netlify[_-]?auth[_-]?token)\s*[:=]\s*["']?)([^"'\s,;]+)(["']?)/gi
];

export const REDACTED_PLACEHOLDER = "[REDACTED]";

/**
 * Redacts sensitive tokens, secrets, passwords, and custom secret values from any string.
 */
export function redactSecrets(input: string, customSecrets: readonly string[] = []): string {
  if (!input) {
    return input;
  }

  let sanitized = input;

  for (const secret of customSecrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= 4) {
      sanitized = sanitized.split(trimmed).join(REDACTED_PLACEHOLDER);
    }
  }

  // Pattern 1: GitHub tokens
  sanitized = sanitized.replace(BUILTIN_SECRET_PATTERNS[0]!, REDACTED_PLACEHOLDER);

  // Pattern 2: Bearer tokens
  sanitized = sanitized.replace(BUILTIN_SECRET_PATTERNS[1]!, `$1${REDACTED_PLACEHOLDER}`);

  // Pattern 3: Key-value credential patterns (preserving GitHub Actions `${{ secrets.* }}` references)
  sanitized = sanitized.replace(
    BUILTIN_SECRET_PATTERNS[2]!,
    (fullMatch: string, prefix: string, _val: string, suffix: string, offset: number, source: string) => {
      const valueStartOffset = offset + prefix.length;
      const remaining = source.slice(valueStartOffset);
      if (/^\$\{\{\s*secrets\.[A-Za-z0-9_]+\s*\}\}/.test(remaining)) {
        return fullMatch;
      }
      return `${prefix}${REDACTED_PLACEHOLDER}${suffix}`;
    }
  );

  return sanitized;
}

/**
 * Deeply redacts secrets from structured metadata objects safely.
 */
export function redactObject(value: unknown, customSecrets: readonly string[] = []): unknown {
  if (typeof value === "string") {
    return redactSecrets(value, customSecrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactObject(item, customSecrets));
  }
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      if (/token|secret|password|passwd|apikey|api_key|private_key|credential/i.test(key)) {
        result[key] = REDACTED_PLACEHOLDER;
      } else {
        result[key] = redactObject(val, customSecrets);
      }
    }
    return result;
  }
  return value;
}

/**
 * Structured logger with automatic secret redaction and in-memory history for testing and audit trails.
 */
export class Logger {
  private readonly verboseEnabled: boolean;
  private readonly silentEnabled: boolean;
  private readonly jsonEnabled: boolean;
  private readonly registeredSecrets: Set<string>;
  private readonly entries: LogEntry[] = [];
  private readonly writer: {
    stdout: (text: string) => void;
    stderr: (text: string) => void;
  };

  constructor(options: LoggerOptions = {}) {
    this.verboseEnabled = options.verbose ?? false;
    this.silentEnabled = options.silent ?? false;
    this.jsonEnabled = options.json ?? false;
    this.registeredSecrets = new Set(options.secrets ?? []);
    this.writer = options.writer ?? {
      stdout: (text: string) => process.stdout.write(`${text}\n`),
      stderr: (text: string) => process.stderr.write(`${text}\n`)
    };
  }

  public registerSecret(secret: string): void {
    if (secret && secret.trim().length >= 4) {
      this.registeredSecrets.add(secret.trim());
    }
  }

  public getEntries(): readonly LogEntry[] {
    return this.entries;
  }

  public debug(message: string, context?: Record<string, unknown>): void {
    this.write("debug", message, context);
  }

  public info(message: string, context?: Record<string, unknown>): void {
    this.write("info", message, context);
  }

  public step(message: string, context?: Record<string, unknown>): void {
    this.write("step", message, context);
  }

  public success(message: string, context?: Record<string, unknown>): void {
    this.write("success", message, context);
  }

  public warn(message: string, context?: Record<string, unknown>): void {
    this.write("warn", message, context);
  }

  public error(message: string, errorOrContext?: unknown): void {
    if (errorOrContext instanceof Error) {
      this.write("error", `${message}: ${errorOrContext.message}`, {
        name: errorOrContext.name,
        ...(this.verboseEnabled && errorOrContext.stack ? { stack: errorOrContext.stack } : {})
      });
      return;
    }
    const context =
      errorOrContext !== null && typeof errorOrContext === "object"
        ? (errorOrContext as Record<string, unknown>)
        : undefined;
    this.write("error", message, context);
  }

  public divider(): void {
    if (!this.silentEnabled && !this.jsonEnabled) {
      this.writer.stdout("────────────────────────────────────────────────────────────");
    }
  }

  private write(level: LogLevel, rawMessage: string, rawContext?: Record<string, unknown>): void {
    const customSecrets = Array.from(this.registeredSecrets);
    const safeMessage = redactSecrets(rawMessage, customSecrets);
    const safeContext = rawContext
      ? (redactObject(rawContext, customSecrets) as Record<string, unknown>)
      : undefined;

    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      level,
      message: safeMessage,
      ...(safeContext ? { context: safeContext } : {})
    };

    this.entries.push(entry);

    if (this.silentEnabled) {
      return;
    }

    if (level === "debug" && !this.verboseEnabled) {
      return;
    }

    if (this.jsonEnabled) {
      const target = level === "error" ? this.writer.stderr : this.writer.stdout;
      target(JSON.stringify(entry));
      return;
    }

    const prefix = this.formatPrefix(level);
    const contextSuffix =
      safeContext && Object.keys(safeContext).length > 0
        ? ` ${JSON.stringify(safeContext)}`
        : "";
    const formatted = `${prefix} ${safeMessage}${contextSuffix}`;

    if (level === "error" || level === "warn") {
      this.writer.stderr(formatted);
    } else {
      this.writer.stdout(formatted);
    }
  }

  private formatPrefix(level: LogLevel): string {
    switch (level) {
      case "debug":
        return "[DEBUG]";
      case "info":
        return "[INFO] ";
      case "step":
        return "[STEP] ";
      case "success":
        return "[OK]   ";
      case "warn":
        return "[WARN] ";
      case "error":
        return "[ERROR]";
    }
  }
}

export function createLogger(options?: LoggerOptions): Logger {
  return new Logger(options);
}

