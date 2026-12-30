/**
 * LaunchFlow Phase 2 — Milestone 2.5C.2: MongoDB Atlas Setup Adapter Unit Tests
 */

import { describe, expect, it } from "vitest";
import {
  MongoDbAtlasSetupAdapter,
  MONGODB_ATLAS_PROVIDER_CAPABILITIES,
  AtlasRestClient,
  parseMongoConnectionUri,
  buildAuthoritativeMongoUri,
  rfc3986EncodeComponent,
  redactAtlasCredentials
} from "../src/index.js";

describe("packages/mongodb-atlas-adapter: Unit Tests", () => {
  it("exports valid MongoDbAtlasSetupAdapter instance and capability metadata", () => {
    const adapter = new MongoDbAtlasSetupAdapter({
      clientId: "test_client",
      clientSecret: "test_secret"
    });

    expect(adapter.id).toBe("mongodb-atlas");
    expect(adapter.displayName).toBe("MongoDB Atlas");
    expect(adapter.category).toBe("database");
    expect(adapter.capabilities).toEqual(MONGODB_ATLAS_PROVIDER_CAPABILITIES);
    expect(adapter.capabilities.supportsRemoteUnlink).toBe(false);
  });

  it("encodes RFC 3986 sub-delimiters correctly", () => {
    const raw = "p@ss!w'o(r)*d=";
    const encoded = rfc3986EncodeComponent(raw);
    expect(encoded).toContain("%21");
    expect(encoded).toContain("%27");
    expect(encoded).toContain("%28");
    expect(encoded).toContain("%29");
    expect(encoded).toContain("%2A");
    expect(encoded).toContain("%40");
  });

  it("redacts credentials from text and URIs", () => {
    const uri = "mongodb+srv://admin:mySecretPass123@cluster0.abcde.mongodb.net/testdb?retryWrites=true";
    const redacted = redactAtlasCredentials(uri);
    expect(redacted).not.toContain("mySecretPass123");
    expect(redacted).toContain("admin:[REDACTED_PASSWORD]@cluster0.abcde.mongodb.net");
  });

  it("parses and builds a standard MongoDB URI", () => {
    const baseUri = "mongodb+srv://cluster0.abcde.mongodb.net/initialdb?retryWrites=true&w=majority";
    const parsed = parseMongoConnectionUri(baseUri);

    expect(parsed.scheme).toBe("mongodb+srv");
    expect(parsed.hostList).toBe("cluster0.abcde.mongodb.net");
    expect(parsed.rawPath).toBe("initialdb");
    expect(parsed.queryParams.get("retryWrites")).toBe("true");

    const built = buildAuthoritativeMongoUri(
      baseUri,
      "appuser",
      "secretpassword",
      "initialdb",
      { appName: "launchflow-app" }
    );

    expect(built).toContain("mongodb+srv://appuser:secretpassword@cluster0.abcde.mongodb.net/initialdb?");
    expect(built).toContain("appName=launchflow-app");
    expect(built).toContain("retryWrites=true");
  });
});
