import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@launchflow/config": path.resolve(__dirname, "./packages/config/src/index.ts"),
      "@launchflow/core": path.resolve(__dirname, "./packages/core/src/index.ts"),
      "@launchflow/detector": path.resolve(__dirname, "./packages/detector/src/index.ts"),
      "@launchflow/diff-engine": path.resolve(__dirname, "./packages/diff-engine/src/index.ts"),
      "@launchflow/executor": path.resolve(__dirname, "./packages/executor/src/index.ts"),
      "@launchflow/github-adapter": path.resolve(__dirname, "./packages/github-adapter/src/index.ts"),
      "@launchflow/lifecycle": path.resolve(__dirname, "./packages/lifecycle/src/index.ts"),
      "@launchflow/logger": path.resolve(__dirname, "./packages/logger/src/index.ts"),
      "@launchflow/metadata-manager": path.resolve(__dirname, "./packages/metadata-manager/src/index.ts"),
      "@launchflow/permissions": path.resolve(__dirname, "./packages/permissions/src/index.ts"),
      "@launchflow/providers": path.resolve(__dirname, "./packages/providers/src/index.ts"),
      "@launchflow/release-engine": path.resolve(__dirname, "./packages/release-engine/src/index.ts"),
      "@launchflow/setup-engine": path.resolve(__dirname, "./packages/setup-engine/src/index.ts"),
      "@launchflow/snapshot-manager": path.resolve(__dirname, "./packages/snapshot-manager/src/index.ts"),
      "@launchflow/versioning": path.resolve(__dirname, "./packages/versioning/src/index.ts"),
      "@launchflow/netlify-adapter": path.resolve(__dirname, "./packages/netlify-adapter/src/index.ts"),
      "@launchflow/neon-adapter": path.resolve(__dirname, "./packages/neon-adapter/src/index.ts"),
      "@launchflow/supabase-adapter": path.resolve(__dirname, "./packages/supabase-adapter/src/index.ts"),
      "@launchflow/mongodb-atlas-adapter": path.resolve(__dirname, "./packages/mongodb-atlas-adapter/src/index.ts"),
      "@launchflow/vercel-adapter": path.resolve(__dirname, "./packages/vercel-adapter/src/index.ts"),
      "@launchflow/workflow-engine": path.resolve(__dirname, "./packages/workflow-engine/src/index.ts"),
      "@launchflow/cli": path.resolve(__dirname, "./apps/cli/src/index.ts")
    }
  },
  test: {
    globals: false,
    environment: "node",
    include: ["tests/**/*.test.ts", "packages/*/src/**/*.test.ts", "packages/*/tests/**/*.test.ts", "apps/*/src/**/*.test.ts"],
    testTimeout: 15000
  }
});
