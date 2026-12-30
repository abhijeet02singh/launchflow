/**
 * LaunchFlow Phase 2 — Milestone 2.5C.2: MongoDB Connection Resolver
 *
 * Implements the approved Milestone 2.5C.1 specification for MongoDB connection
 * string parsing, strict RFC 3986 encoding, multi-host topology preservation,
 * duplicate scalar parameter rejection, and verbatim path retention.
 */

import {
  LaunchFlowError,
  parseMongoConnectionUri,
  rfc3986EncodeComponent,
  safeDecodeUriComponent,
  type ParsedMongoUri
} from "@launchflow/core";

export {
  parseMongoConnectionUri,
  rfc3986EncodeComponent,
  safeDecodeUriComponent,
  type ParsedMongoUri
};

/**
 * Builds a complete, credentialed connection URI adhering to safe merge and path preservation rules.
 */
export function buildAuthoritativeMongoUri(
  rawAtlasUri: string,
  username: string,
  password: string,
  requestedDatabaseName?: string | undefined,
  additionalOptions?: Record<string, string | readonly string[]> | undefined
): string {
  const parsed = parseMongoConnectionUri(rawAtlasUri);

  // 1. Path & Database Conflict Resolution (Verbatim Preservation)
  let finalPathString = "";
  const requestedDb = requestedDatabaseName?.trim();

  if (parsed.rawPath && requestedDb) {
    const decodedExisting = safeDecodeUriComponent(parsed.rawPath, "database path");
    if (decodedExisting !== requestedDb) {
      throw new LaunchFlowError(
        `[DATABASE_NAME_CONFLICT] The Atlas connection URI specifies default database '${decodedExisting}', which conflicts with requested database '${requestedDb}'.`,
        "DATABASE_NAME_CONFLICT"
      );
    }
    // Match confirmed: preserve original encoded representation verbatim
    finalPathString = `/${parsed.rawPath}`;
  } else if (parsed.rawPath) {
    // Preserve existing encoded path verbatim
    finalPathString = `/${parsed.rawPath}`;
  } else if (requestedDb) {
    // Encode newly requested database name strictly once
    finalPathString = `/${rfc3986EncodeComponent(requestedDb)}`;
  }

  // 2. Type-Aware Query Parameter Merging
  const mergedParams = new Map<string, string | readonly string[]>();
  for (const [k, v] of parsed.queryParams.entries()) {
    mergedParams.set(k, Array.isArray(v) ? [...v] : v);
  }

  if (additionalOptions) {
    for (const [k, requestedVal] of Object.entries(additionalOptions)) {
      if (mergedParams.has(k)) {
        const existingVal = mergedParams.get(k);

        // Disallow scalar vs array type mismatches
        const isExistingArray = Array.isArray(existingVal);
        const isRequestedArray = Array.isArray(requestedVal);

        if (isExistingArray !== isRequestedArray) {
          throw new LaunchFlowError(
            `[ATLAS_URI_PARAMETER_CONFLICT] Incompatible parameter types for '${k}': cannot combine scalar and multi-value options.`,
            "ATLAS_URI_PARAMETER_CONFLICT"
          );
        }

        if (typeof existingVal === "string" && typeof requestedVal === "string") {
          if (existingVal !== requestedVal) {
            throw new LaunchFlowError(
              `[ATLAS_URI_PARAMETER_CONFLICT] Conflicting value for parameter '${k}': Atlas provided '${existingVal}', but configuration requested '${requestedVal}'.`,
              "ATLAS_URI_PARAMETER_CONFLICT"
            );
          }
        } else if (Array.isArray(existingVal) && Array.isArray(requestedVal)) {
          // Merge multi-value tags without duplicates
          const updated = [...existingVal];
          for (const item of requestedVal) {
            if (!updated.includes(item)) {
              updated.push(item);
            }
          }
          mergedParams.set(k, updated);
        }
      } else {
        mergedParams.set(k, Array.isArray(requestedVal) ? [...requestedVal] : requestedVal);
      }
    }
  }

  // 3. Query String Serialization
  const queryParts: string[] = [];
  for (const [k, v] of mergedParams.entries()) {
    const encKey = rfc3986EncodeComponent(k);
    if (Array.isArray(v)) {
      for (const item of v) {
        queryParts.push(`${encKey}=${rfc3986EncodeComponent(item)}`);
      }
    } else if (typeof v === "string") {
      queryParts.push(`${encKey}=${rfc3986EncodeComponent(v)}`);
    }
  }

  // 4. Encode Credentials Exactly Once
  const encUser = rfc3986EncodeComponent(username);
  const encPass = rfc3986EncodeComponent(password);
  const queryString = queryParts.length > 0 ? `?${queryParts.join("&")}` : "";

  return `${parsed.scheme}://${encUser}:${encPass}@${parsed.hostList}${finalPathString}${queryString}`;
}
