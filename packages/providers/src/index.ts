/**
 * @launchflow/providers
 * Universal Web Deployment Provider Architecture & Adapters
 */

import { registerDefaultWebProvider } from "./provider-registry.js";
import { VercelDeploymentProvider } from "./vercel/vercel-provider.js";

export const PACKAGE_NAME = "@launchflow/providers" as const;
export const IMPLEMENTED = true as const;

export * from "./types.js";
export * from "./provider-registry.js";
export * from "./security/ssrf-verifier.js";
export * from "./security/pinned-dispatcher.js";
export * from "./security/deployment-approval.js";
export * from "./security/deployment-store.js";
export * from "./vercel/vercel-schema.js";
export * from "./vercel/http-transport.js";
export * from "./vercel/vercel-client.js";
export * from "./vercel/vercel-provider.js";
export * from "./vercel/reconciliation.js";

// Auto-register official Vercel provider adapter into the global registry
registerDefaultWebProvider(new VercelDeploymentProvider());
