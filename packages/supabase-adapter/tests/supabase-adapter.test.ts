/**
 * LaunchFlow Phase 2 — Milestone 2.5B.4: Supabase PostgreSQL Setup Adapter Tests
 */

import { describe, expect, it } from "vitest";
import {
  isValidSupabasePoolerHost,
  validatePoolerConfig,
  classifySupabaseWorkload,
  buildSupabaseConnectionConfig,
  SUPABASE_POOLER_HOST_REGEX,
  SupabaseSetupAdapter
} from "../src/index.js";

describe("packages/supabase-adapter: Unit Tests", () => {
  it("exports valid SupabaseSetupAdapter instance and metadata", () => {
    const adapter = new SupabaseSetupAdapter({ accessToken: "sbp_test" });
    expect(adapter.id).toBe("supabase");
    expect(adapter.displayName).toBe("Supabase PostgreSQL");
    expect(adapter.category).toBe("database");
  });

  it("validates pooler host regex", () => {
    expect(SUPABASE_POOLER_HOST_REGEX.test("aws-0-us-east-1.pooler.supabase.com")).toBe(true);
    expect(SUPABASE_POOLER_HOST_REGEX.test("tenant-1.pooler.supabase.com")).toBe(true);
    expect(SUPABASE_POOLER_HOST_REGEX.test("evil.com")).toBe(false);
  });
});

