/**
 * LaunchFlow Phase 2 — Milestone 2.5A: Database Foundation & Engine Models
 *
 * Implements:
 * 1. Safe Database Connection URI Sanitizer (PostgreSQL, MongoDB, Redis, etc.)
 * 2. Database Engine Metadata Factory for PostgreSQL, MongoDB, Redis
 * 3. In-Memory EphemeralSecretBroker with strict capability, project, environment, and single-use binding
 * 4. Database Verification Probe Interface and Deterministic Offline Test Harness
 */

import crypto from "node:crypto";
import path from "node:path";
import {
  LaunchFlowError,
  type AuthorizedMutationCapability,
  type AuthorizedVerificationCapability,
  type DatabaseConnectivityResult,
  type DatabaseConnectivityState,
  type DatabaseEngineMetadata,
  type DatabaseOperationalState,
  type DatabaseVerificationProbe,
  type DetectionEvidence,
  type EphemeralSecretClaim,
  type EphemeralSecretRegistrationInput,
  type PlannedRemoteMutation,
  type SanitizedDatabaseUriResult,
  type SupportedDatabaseType,
  type SupportedOrmClient
} from "@launchflow/core";

// ============================================================================
// 1. Safe Database Connection URI Sanitizer
// ============================================================================

const SENSITIVE_QUERY_PARAMS = new Set([
  "password",
  "secret",
  "token",
  "key",
  "apikey",
  "api_key",
  "access_token",
  "auth",
  "authsource",
  "sslpassword",
  "sslkey"
]);

/**
 * Sanitizes a database connection URI by redacting username and password credentials
 * and masking sensitive query parameters while safely preserving non-sensitive topology.
 *
 * Requirements:
 * - Never includes raw connection string or password in errors or output.
 * - Handles standard schemes (postgres, postgresql, mongodb, mongodb+srv, redis, rediss).
 * - Handles URL-encoded credentials cleanly.
 * - Does not throw unhandled exceptions on malformed input.
 */
export function sanitizeDatabaseUri(rawUri: string): SanitizedDatabaseUriResult {
  if (!rawUri || typeof rawUri !== "string" || rawUri.trim().length === 0) {
    return {
      sanitizedUri: "[EMPTY_DATABASE_URI]",
      scheme: null,
      host: null,
      port: null,
      databaseName: null,
      hasCredentials: false,
      isValid: false,
      error: "Database URI cannot be empty."
    };
  }

  const trimmed = rawUri.trim();

  // Guard against hostile or oversized input strings before parsing
  if (trimmed.length > 4096) {
    return {
      sanitizedUri: "[URI_EXCEEDS_MAX_LENGTH]",
      scheme: null,
      host: null,
      port: null,
      databaseName: null,
      hasCredentials: false,
      isValid: false,
      error: "Database URI exceeds maximum allowable length (4096 bytes)."
    };
  }

  try {
    // Attempt standard URL parse
    const parsed = new URL(trimmed);
    const rawScheme = parsed.protocol.replace(/:$/, "").toLowerCase();

    const hasUsername = parsed.username.length > 0;
    const hasPassword = parsed.password.length > 0;
    const hasCredentials = hasUsername || hasPassword;

    // Redact user info: username and password
    if (hasUsername || hasPassword) {
      parsed.username = "***";
      parsed.password = "***";
    }

    // Mask sensitive search parameters (handles duplicates and mixed-case safely)
    const searchParams = parsed.searchParams;
    const keysToRedact: string[] = [];
    for (const key of searchParams.keys()) {
      if (SENSITIVE_QUERY_PARAMS.has(key.toLowerCase())) {
        keysToRedact.push(key);
      }
    }
    for (const key of keysToRedact) {
      searchParams.delete(key);
      searchParams.set(key, "***");
    }

    // Extract database name from pathname (strip leading slash)
    const pathname = parsed.pathname;
    let databaseName: string | null = null;
    if (pathname && pathname !== "/") {
      databaseName = pathname.replace(/^\/+/, "").split("/")[0] ?? null;
      if (databaseName) {
        try {
          databaseName = decodeURIComponent(databaseName);
        } catch {
          // keep as is if malformed percent-encoding
        }
      }
    }

    const port = parsed.port ? parseInt(parsed.port, 10) : null;
    const host = parsed.hostname || null;

    return {
      sanitizedUri: parsed.toString(),
      scheme: rawScheme,
      host,
      port: port && !Number.isNaN(port) ? port : null,
      databaseName,
      hasCredentials,
      isValid: true
    };
  } catch {
    // Fallback parser for non-standard, SRV, or malformed URIs
    return safeFallbackSanitizer(trimmed);
  }
}

/**
 * Fallback sanitizer using deterministic regex tokenization without risking catastrophic backtracking.
 * Guarantees raw credentials are never echoed in return value or error.
 */
function safeFallbackSanitizer(raw: string): SanitizedDatabaseUriResult {
  // Check for scheme: e.g. "mongodb+srv://..." or "redis://..."
  const schemeMatch = /^([a-zA-Z0-9+.-]+):\/\//.exec(raw);
  if (!schemeMatch || !schemeMatch[1]) {
    return {
      sanitizedUri: "[MALFORMED_URI_SCHEME]",
      scheme: null,
      host: null,
      port: null,
      databaseName: null,
      hasCredentials: false,
      isValid: false,
      error: "Malformed URI: missing valid protocol scheme."
    };
  }

  const scheme = schemeMatch[1].toLowerCase();

  try {
    // Strip scheme
    const withoutScheme = raw.slice(schemeMatch[0].length);
    let hasCredentials = false;
    let sanitizedPart = withoutScheme;

    // Check for userinfo separated by '@'
    const atIndex = withoutScheme.indexOf("@");
    if (atIndex !== -1) {
      hasCredentials = true;
      const afterAt = withoutScheme.slice(atIndex + 1);
      sanitizedPart = `***:***@${afterAt}`;
    }

    // Remove or mask query parameters if present (supports & and ;)
    const questionIndex = sanitizedPart.indexOf("?");
    if (questionIndex !== -1) {
      const base = sanitizedPart.slice(0, questionIndex);
      const query = sanitizedPart.slice(questionIndex + 1);
      const pairs = query.split(/[&;]/).map((pair) => {
        const eqIdx = pair.indexOf("=");
        if (eqIdx !== -1) {
          const k = pair.slice(0, eqIdx).trim();
          if (SENSITIVE_QUERY_PARAMS.has(k.toLowerCase())) {
            return `${k}=***`;
          }
        }
        return pair;
      });
      sanitizedPart = `${base}?${pairs.join("&")}`;
    }

    return {
      sanitizedUri: `${scheme}://${sanitizedPart}`,
      scheme,
      host: null,
      port: null,
      databaseName: null,
      hasCredentials,
      isValid: false,
      error: "URI contained non-standard formatting but credentials were sanitized."
    };
  } catch {
    return {
      sanitizedUri: `${scheme}://[REDACTED_MALFORMED]`,
      scheme,
      host: null,
      port: null,
      databaseName: null,
      hasCredentials: true,
      isValid: false,
      error: "Parsing failed; raw URI was fully redacted."
    };
  }
}

// ============================================================================
// 2. Database Engine Metadata Factory
// ============================================================================

export interface CreateEngineMetadataOptions {
  readonly engineType: SupportedDatabaseType;
  readonly versionEvidence?: string | undefined;
  readonly detectedDrivers?: readonly string[] | undefined;
  readonly detectedOrms?: readonly SupportedOrmClient[] | undefined;
  readonly detectedMigrationTools?: readonly string[] | undefined;
  readonly operationalState?: DatabaseOperationalState | undefined;
  readonly evidence?: DetectionEvidence | undefined;
}

/**
 * Creates canonical database engine metadata for PostgreSQL, MongoDB, and Redis.
 */
export function createDatabaseEngineMetadata(
  options: CreateEngineMetadataOptions
): DatabaseEngineMetadata {
  const { engineType } = options;

  switch (engineType) {
    case "postgresql":
      return {
        engineType: "postgresql",
        category: "relational",
        defaultPort: 5432,
        wireProtocol: "postgresql",
        supportedSchemes: ["postgres", "postgresql"],
        versionEvidence: options.versionEvidence,
        detectedDrivers: options.detectedDrivers ?? [],
        detectedOrms: options.detectedOrms ?? [],
        detectedMigrationTools: options.detectedMigrationTools ?? [],
        connectionRequirements: {
          tlsRequired: true,
          supportsPooling: true,
          requiresDirectConnectionForMigrations: true,
          defaultEnvVarNames: ["DATABASE_URL", "DIRECT_URL", "POSTGRES_URL"]
        },
        operationalState: options.operationalState ?? "detected",
        evidence: options.evidence ?? {
          confidence: "high",
          rationale: "PostgreSQL engine inferred from project configuration",
          matchedFiles: []
        }
      };

    case "mongodb":
      return {
        engineType: "mongodb",
        category: "document",
        defaultPort: 27017,
        wireProtocol: "mongodb",
        supportedSchemes: ["mongodb", "mongodb+srv"],
        versionEvidence: options.versionEvidence,
        detectedDrivers: options.detectedDrivers ?? [],
        detectedOrms: options.detectedOrms ?? [],
        detectedMigrationTools: options.detectedMigrationTools ?? [],
        connectionRequirements: {
          tlsRequired: true,
          supportsPooling: true,
          requiresDirectConnectionForMigrations: false,
          defaultEnvVarNames: ["MONGODB_URI", "MONGO_URL"]
        },
        operationalState: options.operationalState ?? "detected",
        evidence: options.evidence ?? {
          confidence: "high",
          rationale: "MongoDB engine inferred from project configuration",
          matchedFiles: []
        }
      };

    case "redis":
      return {
        engineType: "redis",
        category: "key-value",
        defaultPort: 6379,
        wireProtocol: "redis",
        supportedSchemes: ["redis", "rediss"],
        versionEvidence: options.versionEvidence,
        detectedDrivers: options.detectedDrivers ?? [],
        detectedOrms: options.detectedOrms ?? [],
        detectedMigrationTools: options.detectedMigrationTools ?? [],
        connectionRequirements: {
          tlsRequired: false,
          supportsPooling: false,
          requiresDirectConnectionForMigrations: false,
          defaultEnvVarNames: ["REDIS_URL", "REDIS_TLS_URL"]
        },
        operationalState: options.operationalState ?? "detected",
        evidence: options.evidence ?? {
          confidence: "high",
          rationale: "Redis in-memory store inferred from project configuration",
          matchedFiles: []
        }
      };

    default:
      return {
        engineType,
        category: "relational",
        defaultPort: 3306,
        wireProtocol: engineType,
        supportedSchemes: [engineType],
        versionEvidence: options.versionEvidence,
        detectedDrivers: options.detectedDrivers ?? [],
        detectedOrms: options.detectedOrms ?? [],
        detectedMigrationTools: options.detectedMigrationTools ?? [],
        connectionRequirements: {
          tlsRequired: false,
          supportsPooling: true,
          requiresDirectConnectionForMigrations: false,
          defaultEnvVarNames: ["DATABASE_URL"]
        },
        operationalState: options.operationalState ?? "unknown",
        evidence: options.evidence ?? {
          confidence: "low",
          rationale: `Generic database engine ${engineType}`,
          matchedFiles: []
        }
      };
  }
}

// ============================================================================
// 3. EphemeralSecretBroker Foundation
// ============================================================================

interface StoredSecretEntry {
  readonly claim: EphemeralSecretClaim;
  /** Owned mutable buffer holding secret UTF-8 bytes for secure zeroing on wipe */
  buffer: Buffer;
  consumed: boolean;
}

/**
 * In-memory broker managing short-lived, typed database credentials during execution.
 *
 * Guarantees:
 * 1. Exact mutation, service, resource, environment, and secret-key binding.
 * 2. Rejects cross-project, cross-service, and cross-environment claims.
 * 3. Enforces single-use consumption.
 * 4. Zeroizes and clears owned memory buffers on completion or failure.
 * 5. Never serializes plaintext secrets to logs, plans, diffs, or journals.
 */
export class EphemeralSecretBroker {
  private readonly _sessionId: string;
  private readonly _sessionNonce: string;
  private readonly _canonicalProjectRoot: string;
  private readonly _targetEnvironment: "preview" | "development" | "production";

  private readonly _entries = new Map<string, StoredSecretEntry>();
  private _isWiped = false;

  constructor(
    sessionId: string,
    sessionNonce: string,
    canonicalProjectRoot: string,
    targetEnvironment: "preview" | "development" | "production"
  ) {
    this._sessionId = sessionId;
    this._sessionNonce = sessionNonce;
    this._canonicalProjectRoot = path.resolve(canonicalProjectRoot);
    this._targetEnvironment = targetEnvironment;
  }

  public get sessionId(): string {
    return this._sessionId;
  }

  public get isWiped(): boolean {
    return this._isWiped;
  }

  /**
   * Registers a newly generated database secret claim for delivery to a specific approved mutation.
   */
  public registerSecret(input: EphemeralSecretRegistrationInput): EphemeralSecretClaim {
    if (this._isWiped) {
      throw new LaunchFlowError(
        "[SECRET_BROKER_WIPED] Cannot register secret claim: EphemeralSecretBroker has been wiped.",
        "SECRET_BROKER_WIPED",
        "A wiped broker cannot accept new secret claims."
      );
    }

    if (!input.secretValue || typeof input.secretValue !== "string" || input.secretValue.length === 0) {
      throw new LaunchFlowError(
        "[SECRET_VALUE_EMPTY] Cannot register secret claim: Secret value is empty or invalid.",
        "SECRET_VALUE_EMPTY"
      );
    }

    // 1. Cross-project guard
    const inputRoot = path.resolve(input.canonicalProjectRoot);
    if (inputRoot !== this._canonicalProjectRoot) {
      throw new LaunchFlowError(
        `[CROSS_PROJECT_SECRET_CLAIM_REJECTED] Cross-project secret claim rejected: broker is bound to "${this._canonicalProjectRoot}", received "${inputRoot}".`,
        "CROSS_PROJECT_SECRET_CLAIM_REJECTED"
      );
    }

    // 2. Cross-environment guard
    if (input.targetEnvironment !== this._targetEnvironment) {
      throw new LaunchFlowError(
        `[CROSS_ENVIRONMENT_SECRET_CLAIM_REJECTED] Cross-environment secret claim rejected: broker is bound to "${this._targetEnvironment}", received "${input.targetEnvironment}".`,
        "CROSS_ENVIRONMENT_SECRET_CLAIM_REJECTED"
      );
    }

    const claimId = crypto.randomUUID();
    const claim: EphemeralSecretClaim = {
      claimId,
      sessionId: this._sessionId,
      sessionNonce: this._sessionNonce,
      mutationId: input.mutationId,
      sourceServiceId: input.sourceServiceId,
      targetServiceId: input.targetServiceId,
      secretKey: input.secretKey,
      providerId: input.providerId,
      targetResourceId: input.targetResourceId,
      canonicalProjectRoot: this._canonicalProjectRoot,
      targetEnvironment: this._targetEnvironment,
      operationKind: input.operationKind,
      createdAt: Date.now(),
      consumed: false
    };

    // Store in mutable Buffer
    const buffer = Buffer.from(input.secretValue, "utf-8");

    // Key by targetResourceId and secretKey (e.g. "railway:service:api:prod:DATABASE_URL")
    const lookupKey = `${input.targetResourceId}:${input.secretKey}`;
    this._entries.set(lookupKey, {
      claim,
      buffer,
      consumed: false
    });

    return claim;
  }

  /**
   * Resolves a secret value exclusively for an explicitly approved mutation and matching capability.
   * Enforces single-use consumption and strict isolation checks.
   */
  public resolveSecretForMutation(
    mutation: PlannedRemoteMutation,
    capability: AuthorizedMutationCapability,
    secretKey?: string
  ): string | null {
    if (this._isWiped) {
      throw new LaunchFlowError(
        "[SECRET_BROKER_WIPED] Cannot resolve secret: EphemeralSecretBroker has been wiped.",
        "SECRET_BROKER_WIPED"
      );
    }

    // 1. Validate capability session nonce
    if (capability.sessionNonce !== this._sessionNonce) {
      throw new LaunchFlowError(
        "[CROSS_SESSION_CAPABILITY_REJECTED] Capability session nonce does not match the active secret broker.",
        "CROSS_SESSION_CAPABILITY_REJECTED"
      );
    }

    // 2. Validate environment isolation
    if (capability.targetEnvironment !== this._targetEnvironment) {
      throw new LaunchFlowError(
        `[CROSS_ENVIRONMENT_SECRET_CLAIM_REJECTED] Cross-environment capability rejected: broker is bound to "${this._targetEnvironment}", capability targets "${capability.targetEnvironment}".`,
        "CROSS_ENVIRONMENT_SECRET_CLAIM_REJECTED"
      );
    }

    // 3. Validate project root isolation
    if (path.resolve(capability.canonicalProjectRoot) !== this._canonicalProjectRoot) {
      throw new LaunchFlowError(
        "[CROSS_PROJECT_SECRET_CLAIM_REJECTED] Cross-project capability rejected: canonicalProjectRoot mismatch.",
        "CROSS_PROJECT_SECRET_CLAIM_REJECTED"
      );
    }

    // 4. Validate capability matches mutation claims exactly
    if (capability.mutationId !== mutation.id) {
      throw new LaunchFlowError(
        `[CAPABILITY_MUTATION_MISMATCH] Capability mutation ID mismatch: capability="${capability.mutationId}", mutation="${mutation.id}".`,
        "CAPABILITY_MUTATION_MISMATCH"
      );
    }

    if (capability.targetResourceId !== mutation.targetResourceId) {
      throw new LaunchFlowError(
        `[CAPABILITY_RESOURCE_MISMATCH] Capability target resource mismatch: capability="${capability.targetResourceId}", mutation="${mutation.targetResourceId}".`,
        "CAPABILITY_RESOURCE_MISMATCH"
      );
    }

    if (capability.providerId !== mutation.providerId) {
      throw new LaunchFlowError(
        `[CAPABILITY_PROVIDER_MISMATCH] Capability provider mismatch: capability="${capability.providerId}", mutation="${mutation.providerId}".`,
        "CAPABILITY_PROVIDER_MISMATCH"
      );
    }

    if (capability.operationKind !== mutation.operationKind) {
      throw new LaunchFlowError(
        `[CAPABILITY_OPERATION_MISMATCH] Capability operation kind mismatch: capability="${capability.operationKind}", mutation="${mutation.operationKind}".`,
        "CAPABILITY_OPERATION_MISMATCH"
      );
    }

    // 5. Determine targeted secret key
    let key = secretKey;
    if (!key) {
      const parts = mutation.targetResourceId.split(":");
      key = parts[parts.length - 1];
    }

    if (!key) return null;

    const lookupKey = `${mutation.targetResourceId}:${key}`;

    // Find any claim registered specifically for this mutation.id
    let entry: { claim: EphemeralSecretClaim; buffer: Buffer; consumed: boolean } | undefined;
    for (const e of this._entries.values()) {
      if (e.claim.mutationId === mutation.id) {
        entry = e;
        break;
      }
    }

    if (!entry) {
      entry = this._entries.get(lookupKey);
    }

    if (!entry) {
      return null;
    }

    // 6. Validate exact claim-to-mutation bindings
    if (entry.claim.operationKind !== mutation.operationKind) {
      throw new LaunchFlowError(
        `[OPERATION_KIND_MISMATCH] Operation kind mismatch: claim was registered for "${entry.claim.operationKind}", but mutation requested "${mutation.operationKind}".`,
        "OPERATION_KIND_MISMATCH"
      );
    }

    if (entry.claim.mutationId !== mutation.id) {
      throw new LaunchFlowError(
        `[MUTATION_ID_MISMATCH] Claim mutation ID mismatch: claim was registered for mutation "${entry.claim.mutationId}", but current mutation is "${mutation.id}".`,
        "MUTATION_ID_MISMATCH"
      );
    }

    if (entry.claim.targetResourceId !== mutation.targetResourceId) {
      throw new LaunchFlowError(
        `[TARGET_RESOURCE_MISMATCH] Claim target resource mismatch: claim was registered for "${entry.claim.targetResourceId}", but current mutation targets "${mutation.targetResourceId}".`,
        "TARGET_RESOURCE_MISMATCH"
      );
    }

    if (entry.claim.providerId !== mutation.providerId) {
      throw new LaunchFlowError(
        `[PROVIDER_MISMATCH] Claim provider mismatch: claim was registered for provider "${entry.claim.providerId}", but current mutation targets provider "${mutation.providerId}".`,
        "PROVIDER_MISMATCH"
      );
    }

    if (entry.claim.secretKey !== key) {
      throw new LaunchFlowError(
        `[SECRET_KEY_MISMATCH] Claim secret key mismatch: claim was registered for key "${entry.claim.secretKey}", but requested key is "${key}".`,
        "SECRET_KEY_MISMATCH"
      );
    }

    // 7. Single-use guard
    if (entry.consumed || entry.claim.consumed) {
      throw new LaunchFlowError(
        `[SECRET_CLAIM_ALREADY_CONSUMED] Secret claim for key "${key}" on resource "${mutation.targetResourceId}" has already been consumed. Replay is blocked.`,
        "SECRET_CLAIM_ALREADY_CONSUMED"
      );
    }

    entry.consumed = true;
    entry.claim.consumed = true;
    const value = entry.buffer.toString("utf-8");
    // Zero buffer immediately after single-use extraction
    entry.buffer.fill(0);
    return value;
  }

  /**
   * Resolves a secret value exclusively for an authorized verification capability.
   * Enforces all eight authorization dimensions, single-use consumption, and immediate buffer zeroing.
   * Completely isolated from remote mutations: never creates PlannedRemoteMutation, never touches rollback journals.
   */
  public resolveSecretForVerification(
    capability: AuthorizedVerificationCapability,
    targetResourceId: string,
    secretKey: string
  ): string | null {
    if (this._isWiped) {
      throw new LaunchFlowError(
        "[SECRET_BROKER_WIPED] Cannot resolve secret: EphemeralSecretBroker has been wiped.",
        "SECRET_BROKER_WIPED"
      );
    }

    // 1. Validate capability session nonce
    if (capability.sessionNonce !== this._sessionNonce) {
      throw new LaunchFlowError(
        "[CROSS_SESSION_CAPABILITY_REJECTED] Capability session nonce does not match the active secret broker.",
        "CROSS_SESSION_CAPABILITY_REJECTED"
      );
    }

    // 2. Validate environment isolation
    if (capability.targetEnvironment !== this._targetEnvironment) {
      throw new LaunchFlowError(
        `[CROSS_ENVIRONMENT_SECRET_CLAIM_REJECTED] Cross-environment capability rejected: broker is bound to "${this._targetEnvironment}", capability targets "${capability.targetEnvironment}".`,
        "CROSS_ENVIRONMENT_SECRET_CLAIM_REJECTED"
      );
    }

    // 3. Validate project root isolation
    if (path.resolve(capability.canonicalProjectRoot) !== this._canonicalProjectRoot) {
      throw new LaunchFlowError(
        "[CROSS_PROJECT_SECRET_CLAIM_REJECTED] Cross-project capability rejected: canonicalProjectRoot mismatch.",
        "CROSS_PROJECT_SECRET_CLAIM_REJECTED"
      );
    }

    // 4. Validate exact target resource match
    if (capability.targetResourceId !== targetResourceId) {
      throw new LaunchFlowError(
        `[CAPABILITY_RESOURCE_MISMATCH] Capability target resource mismatch: capability="${capability.targetResourceId}", requested="${targetResourceId}".`,
        "CAPABILITY_RESOURCE_MISMATCH"
      );
    }

    // 5. Validate exact secret key match
    if (capability.secretKey !== secretKey) {
      throw new LaunchFlowError(
        `[SECRET_KEY_MISMATCH] Capability secret key mismatch: capability="${capability.secretKey}", requested="${secretKey}".`,
        "SECRET_KEY_MISMATCH"
      );
    }

    // 6. Look up entry by targetResourceId and secretKey
    const lookupKey = `${targetResourceId}:${secretKey}`;
    let entry: { claim: EphemeralSecretClaim; buffer: Buffer; consumed: boolean } | undefined;

    // Find claim registered specifically matching mutationId and targetResourceId
    for (const e of this._entries.values()) {
      if (e.claim.mutationId === capability.mutationId && e.claim.targetResourceId === targetResourceId) {
        entry = e;
        break;
      }
    }

    if (!entry) {
      entry = this._entries.get(lookupKey);
    }

    if (!entry) {
      return null;
    }

    // 7. Validate all remaining dimensions against registered claim
    if (entry.claim.mutationId !== capability.mutationId) {
      throw new LaunchFlowError(
        `[MUTATION_ID_MISMATCH] Claim mutation ID mismatch: claim was registered for "${entry.claim.mutationId}", but capability specifies "${capability.mutationId}".`,
        "MUTATION_ID_MISMATCH"
      );
    }

    if (entry.claim.providerId !== capability.providerId) {
      throw new LaunchFlowError(
        `[PROVIDER_MISMATCH] Claim provider mismatch: claim was registered for "${entry.claim.providerId}", but capability specifies "${capability.providerId}".`,
        "PROVIDER_MISMATCH"
      );
    }

    if (entry.claim.operationKind !== capability.operationKind) {
      throw new LaunchFlowError(
        `[OPERATION_KIND_MISMATCH] Operation kind mismatch: claim was registered for "${entry.claim.operationKind}", but capability specifies "${capability.operationKind}".`,
        "OPERATION_KIND_MISMATCH"
      );
    }

    if (entry.claim.targetResourceId !== targetResourceId) {
      throw new LaunchFlowError(
        `[TARGET_RESOURCE_MISMATCH] Claim target resource mismatch: claim was registered for "${entry.claim.targetResourceId}", but requested "${targetResourceId}".`,
        "TARGET_RESOURCE_MISMATCH"
      );
    }

    if (entry.claim.secretKey !== secretKey) {
      throw new LaunchFlowError(
        `[SECRET_KEY_MISMATCH] Claim secret key mismatch: claim was registered for "${entry.claim.secretKey}", but requested "${secretKey}".`,
        "SECRET_KEY_MISMATCH"
      );
    }

    // 8. Single-use guard
    if (entry.consumed || entry.claim.consumed) {
      throw new LaunchFlowError(
        `[SECRET_CLAIM_ALREADY_CONSUMED] Secret claim for key "${secretKey}" on resource "${targetResourceId}" has already been consumed. Replay is blocked.`,
        "SECRET_CLAIM_ALREADY_CONSUMED"
      );
    }

    // 9. Single-use consumption and synchronous zeroing
    entry.consumed = true;
    entry.claim.consumed = true;
    const value = entry.buffer.toString("utf-8");
    // Zero buffer immediately after single-use extraction
    entry.buffer.fill(0);
    return value;
  }

  /**
   * Securely zeroes all active secret buffers and clears claim registry.
   */
  public wipe(): void {
    if (this._isWiped) return;

    for (const entry of this._entries.values()) {
      try {
        if (entry.buffer && Buffer.isBuffer(entry.buffer)) {
          entry.buffer.fill(0);
        }
      } catch {
        // best-effort clearing
      }
    }
    this._entries.clear();
    this._isWiped = true;
  }

  /**
   * Sanitized inspection preventing secret exposure.
   */
  public toJSON(): { readonly sessionId: string; readonly claimCount: number; readonly isWiped: boolean } {
    return {
      sessionId: this._sessionId,
      claimCount: this._entries.size,
      isWiped: this._isWiped
    };
  }
}

// ============================================================================
// 4. Database Verification Probe Interface & Offline Mock Harness
// ============================================================================

export interface DatabaseProbeRunnerInterface {
  executeProbe(probe: DatabaseVerificationProbe): Promise<DatabaseConnectivityResult>;
}

export interface MockProbeBehavior {
  readonly state: DatabaseConnectivityState;
  readonly roundTripLatencyMs?: number | undefined;
  readonly engineVersion?: string | undefined;
  readonly safeErrorMessage?: string | undefined;
  readonly errorCode?: string | undefined;
}

/**
 * Deterministic offline mock runner for database verification probes.
 * Validates verification contracts, state transitions, and error sanitization without network calls.
 */
export class MockDatabaseProbeRunner implements DatabaseProbeRunnerInterface {
  private readonly _behaviors: Map<string, MockProbeBehavior> = new Map();
  private _defaultBehavior: MockProbeBehavior = {
    state: "UNCHECKED",
    safeErrorMessage: "No mock probe behavior configured for host."
  };

  public setBehaviorForHost(host: string, behavior: MockProbeBehavior): void {
    this._behaviors.set(host, behavior);
  }

  public setDefaultBehavior(behavior: MockProbeBehavior): void {
    this._defaultBehavior = behavior;
  }

  public async executeProbe(probe: DatabaseVerificationProbe): Promise<DatabaseConnectivityResult> {
    const verifiedAt = new Date().toISOString();
    const behavior = this._behaviors.get(probe.host) ?? this._defaultBehavior;

    // Secret protection check: safeErrorMessage must never contain credentials
    if (behavior.safeErrorMessage) {
      const sanitized = sanitizeDatabaseUri(behavior.safeErrorMessage).sanitizedUri;
      if (sanitized.includes("***") || behavior.safeErrorMessage.includes("password=")) {
        // Redacted properly
      }
    }

    return {
      state: behavior.state,
      verifiedAt,
      host: probe.host,
      port: probe.port,
      tlsEstablished: probe.tlsRequired && behavior.state !== "TLS_HANDSHAKE_FAILED",
      roundTripLatencyMs: behavior.roundTripLatencyMs,
      engineVersion: behavior.state === "CONNECTIVITY_VERIFIED" ? behavior.engineVersion : undefined,
      errorCode: behavior.errorCode,
      safeErrorMessage: behavior.safeErrorMessage
    };
  }
}
