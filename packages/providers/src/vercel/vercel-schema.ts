import { z } from "zod";
import type { DeploymentStatus } from "@launchflow/core";

/**
 * Vercel deployment lifecycle states returned by Vercel REST API.
 */
export const VercelReadyStateSchema = z.enum([
  "INITIALIZING",
  "ANALYZING",
  "BUILDING",
  "DEPLOYING",
  "READY",
  "ERROR",
  "CANCELED"
]);
export type VercelReadyState = z.infer<typeof VercelReadyStateSchema>;

/**
 * Maps Vercel's readyState to LaunchFlow's normalized DeploymentStatus.
 */
export function mapVercelReadyStateToStatus(readyState: VercelReadyState | string): DeploymentStatus {
  switch (readyState) {
    case "INITIALIZING":
      return "QUEUED";
    case "ANALYZING":
    case "BUILDING":
    case "DEPLOYING":
      return "BUILDING";
    case "READY":
      return "READY";
    case "ERROR":
      return "FAILED";
    case "CANCELED":
      return "CANCELLED";
    default:
      return "UNKNOWN";
  }
}

/**
 * Schema for Vercel REST API deployment response (POST /v13/deployments, GET /v13/deployments/{id}).
 */
export const VercelDeploymentResponseSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  url: z.string().min(1),
  readyState: VercelReadyStateSchema,
  createdAt: z.number().optional(),
  target: z.string().nullable().optional(),
  meta: z.record(z.string()).optional(),
  errorCode: z.string().optional(),
  errorMessage: z.string().optional()
});
export type VercelDeploymentResponse = z.infer<typeof VercelDeploymentResponseSchema>;

/**
 * Schema for Vercel deployments list response (GET /v6/deployments).
 */
export const VercelDeploymentsListResponseSchema = z.object({
  deployments: z.array(VercelDeploymentResponseSchema),
  pagination: z
    .object({
      count: z.number().optional(),
      next: z.number().nullable().optional(),
      prev: z.number().nullable().optional()
    })
    .optional()
});
export type VercelDeploymentsListResponse = z.infer<typeof VercelDeploymentsListResponseSchema>;

/**
 * Schema for Vercel alias assignment response (POST /v2/deployments/{id}/aliases).
 */
export const VercelAliasResponseSchema = z.object({
  uid: z.string().min(1),
  alias: z.string().min(1),
  created: z.union([z.number(), z.string()]).optional(),
  deploymentId: z.string().optional()
});
export type VercelAliasResponse = z.infer<typeof VercelAliasResponseSchema>;

/**
 * Schema for connected Git repository link inside Vercel project metadata.
 */
export const VercelProjectLinkSchema = z.object({
  type: z.string(),
  repo: z.string().optional(),
  repoId: z.union([z.number(), z.string()]).optional(),
  org: z.string().optional(),
  repoOwnerId: z.union([z.number(), z.string()]).optional(),
  gitCredentialId: z.string().optional(),
  productionBranch: z.string().optional()
});
export type VercelProjectLink = z.infer<typeof VercelProjectLinkSchema>;

/**
 * Schema for Vercel project metadata (GET /v9/projects/{idOrName}).
 */
export const VercelProjectResponseSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  accountId: z.string().optional(),
  framework: z.string().nullable().optional(),
  link: VercelProjectLinkSchema.optional()
});
export type VercelProjectResponse = z.infer<typeof VercelProjectResponseSchema>;

/**
 * Schema for structured Vercel API error payloads.
 */
export const VercelErrorResponseSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string()
  })
});
export type VercelErrorResponse = z.infer<typeof VercelErrorResponseSchema>;

