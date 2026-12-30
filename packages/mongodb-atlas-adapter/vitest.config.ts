import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@launchflow/core": path.resolve(__dirname, "../core/src/index.ts"),
      "@launchflow/logger": path.resolve(__dirname, "../logger/src/index.ts"),
      "@launchflow/setup-engine": path.resolve(__dirname, "../setup-engine/src/index.ts")
    }
  },
  test: {
    globals: false,
    environment: "node",
    include: ["tests/**/*.test.ts"]
  }
});

