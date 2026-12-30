/**
 * LaunchFlow Phase 2 — Milestone 2.5A: Shared Database Foundation Contracts
 *
 * Strongly typed database engine models, component contracts, linkage metadata,
 * connectivity verification result types, and verification probe specifications.
 */

import {
  LaunchFlowError,
  type DetectionEvidence,
  type SetupProviderCapabilities,
  type SupportedDatabaseType,
  type SupportedOrmClient
} from "./index.js";

// ============================================================================
// 1. Database Operational State & Engine Categories
// ============================================================================

export type DatabaseOperationalState =
  | "detected"
  | "configured"
  | "linked"
  | "reachable"
  | "verified"
  | "unknown";

export type DatabaseEngineCategory =
  | "relational"
  | "document"
  | "key-value"
  | "graph"
  | "time-series";

// ============================================================================
// 2. Database Engine Metadata Models
// ============================================================================

export interface DatabaseConnectionRequirementMetadata {
  readonly tlsRequired: boolean;
  readonly supportsPooling: boolean;
  readonly requiresDirectConnectionForMigrations: boolean;
  readonly defaultEnvVarNames: readonly string[];
}

export interface DatabaseEngineMetadata {
  readonly engineType: SupportedDatabaseType;
  readonly category: DatabaseEngineCategory;
  readonly defaultPort: number;
  readonly wireProtocol: string;
  readonly supportedSchemes: readonly string[];
  readonly versionEvidence?: string | undefined;
  readonly detectedDrivers: readonly string[];
  readonly detectedOrms: readonly SupportedOrmClient[];
  readonly detectedMigrationTools: readonly string[];
  readonly connectionRequirements: DatabaseConnectionRequirementMetadata;
  readonly operationalState: DatabaseOperationalState;
  readonly evidence: DetectionEvidence;
}

// ============================================================================
// 3. Database Provider Capabilities & Identity Contracts
// ============================================================================

export interface DatabaseProviderCapabilities extends SetupProviderCapabilities {
  readonly supportedEngines: readonly SupportedDatabaseType[];
  readonly supportsConnectionPooling: boolean;
  readonly supportsBranching: boolean;
  readonly supportsPointInTimeRecovery: boolean;
  readonly supportsIpAllowlisting: boolean;
  readonly supportedRegions: readonly string[];
  readonly requiresExplicitPlanSelection: boolean;
  readonly defaultPlanTier?: string | undefined;
}

export interface DatabaseResourceIdentity {
  readonly engine: SupportedDatabaseType;
  readonly providerId: string;
  readonly resourceId: string;
  readonly resourceName: string;
  readonly environment: "preview" | "development" | "production";
}

export interface DatabaseConnectionConfigMetadata {
  readonly engine: SupportedDatabaseType;
  readonly host: string;
  readonly port: number;
  readonly databaseName: string;
  readonly tlsMode: "disable" | "require" | "verify-ca" | "verify-full";
  readonly isPooled: boolean;
  readonly poolerMode?: "transaction" | "session" | undefined;
  readonly envVarMappings: Readonly<Record<string, string>>;
}

export interface DatabaseLinkageMetadata {
  readonly schemaVersion: "1.0";
  readonly providerId: string;
  readonly engine: SupportedDatabaseType;
  readonly projectId: string;
  readonly databaseName: string;
  readonly environment: "preview" | "development" | "production";
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface DatabaseProvisioningPlan {
  readonly serviceId: string;
  readonly serviceName: string;
  readonly engine: SupportedDatabaseType;
  readonly providerId: string;
  readonly targetEnvironment: "preview" | "development" | "production";
  readonly region: string;
  readonly planTier: string;
  readonly isDestructive: boolean;
}

// ============================================================================
// 4. Database Connectivity Result Contracts
// ============================================================================

export type DatabaseConnectivityState =
  | "UNCHECKED"
  | "HOST_UNREACHABLE"
  | "TLS_HANDSHAKE_FAILED"
  | "AUTH_FAILED"
  | "DATABASE_NOT_FOUND"
  | "READ_ONLY_PROBE_FAILED"
  | "CONNECTIVITY_VERIFIED"
  | "VERIFICATION_CANCELLED"
  | "VERIFICATION_UNCERTAIN"
  | "DRIVER_UNAVAILABLE"
  | "UNKNOWN";

export interface DatabaseConnectivityResult {
  readonly state: DatabaseConnectivityState;
  readonly verifiedAt: string;
  readonly host: string;
  readonly port: number;
  readonly tlsEstablished: boolean;
  readonly roundTripLatencyMs?: number | undefined;
  readonly engineVersion?: string | undefined;
  readonly errorCode?: string | undefined;
  readonly safeErrorMessage?: string | undefined;
}

export interface DatabaseVerificationProbe {
  readonly engine: SupportedDatabaseType;
  readonly host: string;
  readonly port: number;
  readonly databaseName: string;
  readonly tlsRequired: boolean;
  readonly timeoutMs: number;
  readonly probeType: "tcp-reachability" | "tls-handshake" | "auth-handshake" | "read-only-query";
}

export interface PersistedDatabaseVerificationEntry {
  readonly serviceId: string;
  readonly targetEnvironment: string;
  readonly verification: DatabaseConnectivityResult;
}

export interface PersistedDatabaseVerificationDocument {
  readonly schemaVersion: number;
  readonly generation: number;
  readonly updatedAt: string;
  readonly records: Record<string, PersistedDatabaseVerificationEntry>;
}

export type DatabaseLockInspectionStatus =
  | "NO_LOCK_EXISTS"
  | "LIVE_PROCESS_LOCK"
  | "ABANDONED_LOCK_DETECTED"
  | "MALFORMED_LOCK_CONTENT"
  | "UNCERTAIN_PROCESS_IDENTITY";

export interface DatabaseLockPayload {
  readonly pid: number;
  readonly ownerToken: string;
  readonly acquiredAt: string;
  readonly hostname: string;
}

export interface DatabaseLockInspectionResult {
  readonly status: DatabaseLockInspectionStatus;
  readonly lockPath: string;
  readonly exists: boolean;
  readonly pid?: number | undefined;
  readonly hostname?: string | undefined;
  readonly ownerToken?: string | undefined;
  readonly acquiredAt?: string | undefined;
  readonly details?: string | undefined;
}

// ============================================================================
// 5. Ephemeral Secret Broker Data Models
// ============================================================================

export interface EphemeralSecretClaim {
  readonly claimId: string;
  readonly sessionId: string;
  readonly sessionNonce: string;
  readonly mutationId: string;
  readonly sourceServiceId: string;
  readonly targetServiceId: string;
  readonly secretKey: string;
  readonly providerId: string;
  readonly targetResourceId: string;
  readonly canonicalProjectRoot: string;
  readonly targetEnvironment: "preview" | "development" | "production";
  readonly operationKind: string;
  readonly createdAt: number;
  consumed: boolean;
}

export interface EphemeralSecretRegistrationInput {
  readonly mutationId: string;
  readonly sourceServiceId: string;
  readonly targetServiceId: string;
  readonly secretKey: string;
  readonly providerId: string;
  readonly targetResourceId: string;
  readonly canonicalProjectRoot: string;
  readonly targetEnvironment: "preview" | "development" | "production";
  readonly operationKind: string;
  readonly secretValue: string;
}

// ============================================================================
// 6. Sanitized Database URI Result
// ============================================================================

export interface SanitizedDatabaseUriResult {
  readonly sanitizedUri: string;
  readonly scheme: string | null;
  readonly host: string | null;
  readonly port: number | null;
  readonly databaseName: string | null;
  readonly hasCredentials: boolean;
  readonly isValid: boolean;
  readonly error?: string | undefined;
}

// ============================================================================
// 7. Authorized Verification Capability Contract (Milestone 2.5C.3)
// ============================================================================

export interface AuthorizedVerificationCapability {
  readonly actionId: string;
  readonly sessionId: string;
  readonly sessionNonce: string;
  readonly mutationId: string;
  readonly operationKind: "resolve-database-connection-uri";
  readonly actionKind: "verify-database-connectivity";
  readonly providerId: string;
  readonly targetResourceId: string;
  readonly secretKey: "MONGODB_URI";
  readonly canonicalProjectRoot: string;
  readonly targetEnvironment: "preview" | "development" | "production";
  readonly issuedAt: number;
  readonly capabilitySignature: string;
}

// ============================================================================
// 8. MongoDB Transport Driver Contracts
// ============================================================================

export interface MongoTransportOptions {
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface MongoPingResult {
  readonly ok: number;
  readonly serverVersion?: string | undefined;
  readonly roundTripLatencyMs?: number | undefined;
}

export interface MongoTransportDriver {
  connect(uri: string, options?: MongoTransportOptions): Promise<void>;
  ping(options?: MongoTransportOptions): Promise<MongoPingResult>;
  close(force?: boolean): Promise<void>;
}

// ============================================================================
// 9. MongoDB URI Parsing & RFC 3986 Utilities
// ============================================================================

export interface ParsedMongoUri {
  readonly scheme: "mongodb" | "mongodb+srv";
  readonly hostList: string;
  readonly username?: string | undefined;
  readonly password?: string | undefined;
  readonly rawPath?: string | undefined;
  readonly queryParams: Map<string, string | readonly string[]>;
}

/**
 * Encodes URI components strictly conforming to RFC 3986 Section 2.1.
 * Encodes sub-delimiters (!, ', (, ), *) left unencoded by encodeURIComponent.
 */
export function rfc3986EncodeComponent(value: string): string {
  if (!value || typeof value !== "string") {
    return "";
  }
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/**
 * Decodes URI components safely, redacting the raw input on URIError to prevent leakage.
 */
export function safeDecodeUriComponent(raw: string, componentKind: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new LaunchFlowError(
      `[MALFORMED_URI_ENCODING] Malformed percent-encoding detected in connection URI ${componentKind}.`,
      "MALFORMED_URI_ENCODING"
    );
  }
}

/**
 * Dedicated parser for MongoDB connection strings.
 * Preserves multi-host seed lists, IPv6 brackets, raw paths, credentials, and query options.
 * Does NOT use WHATWG URL parser.
 */
export function parseMongoConnectionUri(rawUri: string): ParsedMongoUri {
  if (!rawUri || typeof rawUri !== "string" || !rawUri.trim()) {
    throw new LaunchFlowError("Connection URI must be a non-empty string.", "INVALID_ATLAS_URI");
  }

  // 1. Validate and extract scheme
  const schemeMatch = rawUri.match(/^(mongodb(?:\+srv)?):\/\/(.*)$/);
  if (!schemeMatch) {
    throw new LaunchFlowError(
      "Unsupported URI scheme. Expected 'mongodb://' or 'mongodb+srv://'.",
      "UNSUPPORTED_URI_SCHEME"
    );
  }
  const scheme = schemeMatch[1] as "mongodb" | "mongodb+srv";
  let remainder = schemeMatch[2] ?? "";

  // 2. Extract and strip userinfo if present
  let username: string | undefined = undefined;
  let password: string | undefined = undefined;
  const atIndex = remainder.indexOf("@");
  if (atIndex !== -1) {
    const userInfo = remainder.substring(0, atIndex);
    remainder = remainder.substring(atIndex + 1);
    const colonIndex = userInfo.indexOf(":");
    if (colonIndex !== -1) {
      username = safeDecodeUriComponent(userInfo.substring(0, colonIndex), "username");
      password = safeDecodeUriComponent(userInfo.substring(colonIndex + 1), "password");
    } else {
      username = safeDecodeUriComponent(userInfo, "username");
    }
  }

  // 3. Separate hostList from path and query
  const queryIndex = remainder.indexOf("?");
  let queryPart = "";
  let hostAndPath = remainder;
  if (queryIndex !== -1) {
    queryPart = remainder.substring(queryIndex + 1);
    hostAndPath = remainder.substring(0, queryIndex);
  }

  const slashIndex = hostAndPath.indexOf("/");
  let hostList = hostAndPath;
  let rawPath: string | undefined = undefined;
  if (slashIndex !== -1) {
    hostList = hostAndPath.substring(0, slashIndex);
    const candidatePath = hostAndPath.substring(slashIndex + 1);
    if (candidatePath.length > 0) {
      // Validate path encoding immediately, but preserve rawPath
      safeDecodeUriComponent(candidatePath, "database path");
      rawPath = candidatePath;
    }
  }

  if (!hostList || hostList.trim().length === 0) {
    throw new LaunchFlowError("Connection URI is missing a host list.", "MALFORMED_ATLAS_URI");
  }

  // 4. Validate host list topology
  if (scheme === "mongodb+srv" && hostList.includes(",")) {
    throw new LaunchFlowError(
      "Malformed SRV URI: 'mongodb+srv://' must specify a single hostname, not a comma-separated list.",
      "INVALID_SRV_MULTIHOST"
    );
  }

  // 5. Parse query parameters with duplicate scalar detection
  const queryParams = new Map<string, string | readonly string[]>();
  if (queryPart.length > 0) {
    const pairs = queryPart.split("&");
    for (const pair of pairs) {
      if (!pair) continue;

      // Preserve complete query values containing '=' characters
      const eqIndex = pair.indexOf("=");
      const rawKey = eqIndex === -1 ? pair : pair.slice(0, eqIndex);
      const rawVal = eqIndex === -1 ? "" : pair.slice(eqIndex + 1);

      const key = safeDecodeUriComponent(rawKey, "query key");
      const val = safeDecodeUriComponent(rawVal, "query value");

      if (key === "readPreferenceTags") {
        const existing = queryParams.get(key);
        if (Array.isArray(existing)) {
          queryParams.set(key, [...existing, val]);
        } else if (typeof existing === "string") {
          queryParams.set(key, [existing, val]);
        } else {
          queryParams.set(key, [val]);
        }
      } else {
        // Reject duplicate scalar parameters
        if (queryParams.has(key)) {
          throw new LaunchFlowError(
            `[DUPLICATE_QUERY_PARAMETER] Ambiguous duplicate scalar query parameter '${key}' detected in connection URI.`,
            "DUPLICATE_QUERY_PARAMETER"
          );
        }
        queryParams.set(key, val);
      }
    }
  }

  return { scheme, hostList, username, password, rawPath, queryParams };
}

