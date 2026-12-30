import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { LaunchFlowError } from "@launchflow/core";
import { atomicReplaceTarget } from "@launchflow/snapshot-manager";

export const PACKAGE_NAME = "@launchflow/metadata-manager" as const;
export const IMPLEMENTED = true as const;

export const ReleaseDownloadMetadataSchema = z.object({
  schemaVersion: z.literal("1.0"),
  applicationId: z.string().min(1),
  version: z.string().min(1),
  versionCode: z.number().int().positive(),
  tag: z.string().min(1),
  apkAssetName: z.string().min(1),
  apkUrl: z.string().url().refine((u) => u.startsWith("https://"), {
    message: "apkUrl must use HTTPS"
  }),
  sha256: z.string().regex(/^[a-fA-F0-9]{64}$/, "sha256 must be a 64-char hex digest"),
  byteLength: z.number().int().positive(),
  releasedAt: z.string().min(1)
});

export type ReleaseDownloadMetadata = z.infer<typeof ReleaseDownloadMetadataSchema>;

export interface SyncReleaseMetadataOptions {
  readonly metadataFilePath: string;
  readonly metadata: Omit<ReleaseDownloadMetadata, "schemaVersion">;
  readonly releaseVerified: boolean;
  readonly apkVerified: boolean;
}

/**
 * Validates and atomically writes landing-page ReleaseDownloadMetadata using M1.3 atomicReplaceTarget.
 * Enforces P1 publication ordering: fails closed if APK verification or GitHub Release verification
 * has not succeeded.
 */
export function syncReleaseDownloadMetadata(
  options: SyncReleaseMetadataOptions
): ReleaseDownloadMetadata {
  if (!options.apkVerified) {
    throw new LaunchFlowError(
      "Cannot synchronize release metadata before APK integrity and SHA-256 verification succeed.",
      "METADATA_SYNC_ORDER_VIOLATION"
    );
  }
  if (!options.releaseVerified) {
    throw new LaunchFlowError(
      "Cannot synchronize release metadata before GitHub Release and asset verification succeed.",
      "METADATA_SYNC_ORDER_VIOLATION"
    );
  }

  const parsed = ReleaseDownloadMetadataSchema.safeParse({
    schemaVersion: "1.0",
    ...options.metadata
  });

  if (!parsed.success) {
    throw new LaunchFlowError(
      `Invalid ReleaseDownloadMetadata: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      "INVALID_RELEASE_METADATA"
    );
  }

  const targetPath = path.resolve(options.metadataFilePath);
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });

  const stagedPath = path.join(dir, `.tmp-meta-${process.pid}-${crypto.randomUUID()}.json`);
  try {
    const fd = fs.openSync(stagedPath, "w", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(parsed.data, null, 2) + "\n", "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    atomicReplaceTarget({
      targetPath,
      stagedPath,
      protectDacl: false
    });
  } catch (err: unknown) {
    if (fs.existsSync(stagedPath)) {
      try {
        fs.unlinkSync(stagedPath);
      } catch {
        // best-effort cleanup
      }
    }
    throw err;
  }

  return parsed.data;
}

/**
 * Reads and validates an existing ReleaseDownloadMetadata file, or returns null if absent.
 */
export function readReleaseDownloadMetadata(metadataFilePath: string): ReleaseDownloadMetadata | null {
  const targetPath = path.resolve(metadataFilePath);
  if (!fs.existsSync(targetPath)) {
    return null;
  }
  const raw = JSON.parse(fs.readFileSync(targetPath, "utf8")) as unknown;
  return ReleaseDownloadMetadataSchema.parse(raw);
}
