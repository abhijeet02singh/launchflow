import { LaunchFlowError } from "@launchflow/core";

export interface SecretMatchInterval {
  readonly start: number;
  readonly end: number;
}

/**
 * Bounded built-in secret patterns with provable maximum match lengths in UTF-16 code units.
 * Every quantifier is explicitly bounded; zero unbounded quantifiers (+, *, {n,}).
 */
export interface BoundedPatternSpec {
  readonly pattern: RegExp;
  readonly maxMatchLength: number;
  readonly description: string;
}

export const BOUNDED_PATTERN_SPECS: readonly BoundedPatternSpec[] = [
  {
    pattern: /\bgh[pousr]_[A-Za-z0-9_]{16,255}\b/g,
    maxMatchLength: 259,
    description: "Classic GitHub token"
  },
  {
    pattern: /\bgithub_pat_[A-Za-z0-9_]{16,255}\b/g,
    maxMatchLength: 266,
    description: "Fine-grained GitHub PAT"
  },
  {
    pattern: /\bsk_(?:live|test)_[A-Za-z0-9]{10,255}\b/g,
    maxMatchLength: 263,
    description: "Stripe live/test secret key"
  },
  {
    pattern: /Bearer\s{1,8}[A-Za-z0-9._~+/=-]{8,1024}/gi,
    maxMatchLength: 1038,
    description: "HTTP Bearer authorization token"
  },
  {
    pattern:
      /((?:token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|keystore[_-]?password|expo[_-]?token|vercel[_-]?token|netlify[_-]?auth[_-]?token)\s{0,8}[:=]\s{0,8}["']?)([^"'\s,;]{4,1024})(["']?)/gi,
    maxMatchLength: 1068,
    description: "Key-value credential assignment"
  },
  {
    pattern: /-----BEGIN\s{1,4}[A-Z ]{1,40}\s{1,4}PRIVATE KEY-----/g,
    maxMatchLength: 69,
    description: "PEM private key header"
  }
];

export const BOUNDED_BUILTIN_SECRET_PATTERNS: readonly RegExp[] = BOUNDED_PATTERN_SPECS.map(
  (s) => s.pattern
);

export class StreamingSecretRedactor {
  public static readonly REDACTED_TOKEN = "[REDACTED]";
  public static readonly MIN_CUSTOM_SECRET_LENGTH = 4;
  public static readonly MAX_BUILTIN_BOUND = 4096;
  public static readonly MAX_SINGLE_CUSTOM_SECRET_LIMIT = 1048576; // 1 MB in UTF-16 code units
  public static readonly MAX_TOTAL_CUSTOM_SECRETS_LIMIT = 4194304; // 4 MB in UTF-16 code units
  public static readonly MAX_REGISTERED_SECRETS_COUNT = 10000;

  private buffer = "";
  private maxMatchLength: number;
  private customSecrets: readonly string[];

  constructor(customSecrets: readonly string[] = []) {
    if (customSecrets.length > StreamingSecretRedactor.MAX_REGISTERED_SECRETS_COUNT) {
      throw new LaunchFlowError(
        `Registered secret count (${customSecrets.length}) exceeds maximum allowed (${StreamingSecretRedactor.MAX_REGISTERED_SECRETS_COUNT}).`,
        "SECRET_REGISTRATION_LIMIT_EXCEEDED"
      );
    }

    let totalLength = 0;
    const validated: string[] = [];

    for (const secret of customSecrets) {
      if (typeof secret !== "string") {
        throw new LaunchFlowError(
          "Custom secret must be a string.",
          "INVALID_SECRET_REGISTRATION"
        );
      }
      const trimmed = secret.trim();
      // Validate non-whitespace length without echoing the secret value in the error
      if (trimmed.length < StreamingSecretRedactor.MIN_CUSTOM_SECRET_LENGTH) {
        throw new LaunchFlowError(
          `Cannot register secret (trimmed length ${trimmed.length} < ${StreamingSecretRedactor.MIN_CUSTOM_SECRET_LENGTH}). Secrets must contain at least 4 non-whitespace characters to prevent accidental redaction of normal text.`,
          "INVALID_SECRET_REGISTRATION",
          "Ensure secret tokens have at least 4 non-whitespace characters."
        );
      }
      if (secret.length > StreamingSecretRedactor.MAX_SINGLE_CUSTOM_SECRET_LIMIT) {
        throw new LaunchFlowError(
          `Custom secret exceeds maximum allowed length of ${StreamingSecretRedactor.MAX_SINGLE_CUSTOM_SECRET_LIMIT} UTF-16 code units.`,
          "SECRET_REGISTRATION_LIMIT_EXCEEDED"
        );
      }
      totalLength += secret.length;
      if (totalLength > StreamingSecretRedactor.MAX_TOTAL_CUSTOM_SECRETS_LIMIT) {
        throw new LaunchFlowError(
          `Total custom secret storage exceeds aggregate limit of ${StreamingSecretRedactor.MAX_TOTAL_CUSTOM_SECRETS_LIMIT} UTF-16 code units.`,
          "SECRET_REGISTRATION_LIMIT_EXCEEDED"
        );
      }
      // Preserve exact original secret string (including intentional leading/trailing whitespace)
      validated.push(secret);
    }

    this.customSecrets = Object.freeze(validated);
    const longestCustom = Math.max(0, ...this.customSecrets.map((s) => s.length));
    this.maxMatchLength = Math.max(StreamingSecretRedactor.MAX_BUILTIN_BOUND, longestCustom);
  }

  public registerSecret(secret: string): void {
    if (typeof secret !== "string") {
      throw new LaunchFlowError(
        "Custom secret must be a string.",
        "INVALID_SECRET_REGISTRATION"
      );
    }
    const trimmed = secret.trim();
    if (trimmed.length < StreamingSecretRedactor.MIN_CUSTOM_SECRET_LENGTH) {
      throw new LaunchFlowError(
        `Cannot register secret (trimmed length ${trimmed.length} < ${StreamingSecretRedactor.MIN_CUSTOM_SECRET_LENGTH}). Secrets must contain at least 4 non-whitespace characters to prevent accidental redaction of normal text.`,
        "INVALID_SECRET_REGISTRATION",
        "Ensure secret tokens have at least 4 non-whitespace characters."
      );
    }
    if (secret.length > StreamingSecretRedactor.MAX_SINGLE_CUSTOM_SECRET_LIMIT) {
      throw new LaunchFlowError(
        `Custom secret exceeds maximum allowed length of ${StreamingSecretRedactor.MAX_SINGLE_CUSTOM_SECRET_LIMIT} UTF-16 code units.`,
        "SECRET_REGISTRATION_LIMIT_EXCEEDED"
      );
    }
    const currentTotal = this.customSecrets.reduce((acc, s) => acc + s.length, 0);
    if (currentTotal + secret.length > StreamingSecretRedactor.MAX_TOTAL_CUSTOM_SECRETS_LIMIT) {
      throw new LaunchFlowError(
        `Total custom secret storage exceeds aggregate limit of ${StreamingSecretRedactor.MAX_TOTAL_CUSTOM_SECRETS_LIMIT} UTF-16 code units.`,
        "SECRET_REGISTRATION_LIMIT_EXCEEDED"
      );
    }
    if (this.customSecrets.length + 1 > StreamingSecretRedactor.MAX_REGISTERED_SECRETS_COUNT) {
      throw new LaunchFlowError(
        `Registered secret count exceeds maximum allowed (${StreamingSecretRedactor.MAX_REGISTERED_SECRETS_COUNT}).`,
        "SECRET_REGISTRATION_LIMIT_EXCEEDED"
      );
    }
    this.customSecrets = Object.freeze([...this.customSecrets, secret]);
    const longestCustom = Math.max(0, ...this.customSecrets.map((s) => s.length));
    this.maxMatchLength = Math.max(StreamingSecretRedactor.MAX_BUILTIN_BOUND, longestCustom);
  }

  public get windowSize(): number {
    return this.maxMatchLength;
  }

  /**
   * Finds all non-overlapping, merged match intervals in `text`.
   * Advances literal search by one code unit after each match to catch overlapping occurrences.
   */
  public findMergedMatchIntervals(text: string): SecretMatchInterval[] {
    const rawIntervals: SecretMatchInterval[] = [];

    // 1. Literal custom secrets (advancing by 1 code unit to find all overlapping occurrences)
    for (const secret of this.customSecrets) {
      let startIndex = 0;
      while ((startIndex = text.indexOf(secret, startIndex)) !== -1) {
        rawIntervals.push({ start: startIndex, end: startIndex + secret.length });
        startIndex += 1;
      }
    }

    // 2. Built-in bounded regex patterns
    for (const pattern of BOUNDED_BUILTIN_SECRET_PATTERNS) {
      pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(text)) !== null) {
        if (match[0].length > 0) {
          rawIntervals.push({ start: match.index, end: match.index + match[0].length });
        }
      }
    }

    if (rawIntervals.length === 0) {
      return [];
    }

    // Sort intervals by start ascending, then by end descending
    rawIntervals.sort((a, b) => a.start - b.start || b.end - a.end);

    // Merge overlapping or adjacent intervals into single disjoint intervals
    const merged: SecretMatchInterval[] = [rawIntervals[0]!];
    for (let i = 1; i < rawIntervals.length; i++) {
      const current = rawIntervals[i]!;
      const prev = merged[merged.length - 1]!;
      if (current.start <= prev.end) {
        merged[merged.length - 1] = {
          start: prev.start,
          end: Math.max(prev.end, current.end)
        };
      } else {
        merged.push(current);
      }
    }
    return merged;
  }

  private applyRedaction(text: string, intervals: readonly SecretMatchInterval[]): string {
    if (intervals.length === 0) {
      return text;
    }
    let result = "";
    let lastIndex = 0;
    for (const interval of intervals) {
      result += text.slice(lastIndex, interval.start);
      result += StreamingSecretRedactor.REDACTED_TOKEN;
      lastIndex = interval.end;
    }
    result += text.slice(lastIndex);
    return result;
  }

  /**
   * Pushes a new stream chunk, emits safe text up to the safe cutoff,
   * and retains the overlap window in the internal buffer.
   */
  public push(chunk: string): string {
    if (!chunk) {
      return "";
    }
    this.buffer += chunk;

    const safeLimit = this.buffer.length - this.maxMatchLength;
    if (safeLimit <= 0) {
      return "";
    }

    // Match across the entire accumulated buffer
    const intervals = this.findMergedMatchIntervals(this.buffer);

    // If any interval crosses safeLimit (starts before safeLimit but ends after it),
    // clamp emitCutoff to the start of that interval so no partial secret is emitted.
    let emitCutoff = safeLimit;
    const crossing = intervals.find((inv) => inv.start < safeLimit && inv.end > safeLimit);
    if (crossing) {
      emitCutoff = crossing.start;
    }

    if (emitCutoff <= 0) {
      return "";
    }

    const portionToEmit = this.buffer.slice(0, emitCutoff);
    this.buffer = this.buffer.slice(emitCutoff);

    const intervalsToEmit = intervals
      .filter((inv) => inv.end <= emitCutoff)
      .map((inv) => ({ start: inv.start, end: inv.end }));

    return this.applyRedaction(portionToEmit, intervalsToEmit);
  }

  /**
   * Flushes any remaining buffer at stream end, redacting all remaining secrets.
   */
  public flush(): string {
    if (this.buffer.length === 0) {
      return "";
    }
    const finalBuffer = this.buffer;
    this.buffer = "";
    const intervals = this.findMergedMatchIntervals(finalBuffer);
    return this.applyRedaction(finalBuffer, intervals);
  }
}
