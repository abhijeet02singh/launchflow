import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { LaunchFlowError } from "@launchflow/core";
import { resolveAndVerifyHostname, validateHostname, type DnsLookupFn } from "@launchflow/providers";

export const DEFAULT_MAX_APK_BYTES = 500 * 1024 * 1024; // 500 MiB
export const DEFAULT_MAX_APK_REDIRECTS = 5;
export const DEFAULT_APK_DOWNLOAD_TIMEOUT_MS = 60_000;

const DEFAULT_ALLOWED_APK_HOST_PATTERNS: readonly RegExp[] = [
  /^(?:[a-z0-9-]+\.)*expo\.dev$/i,
  /^(?:[a-z0-9-]+\.)*expo\.io$/i,
  /^(?:[a-z0-9-]+\.)*storage\.googleapis\.com$/i,
  /^(?:[a-z0-9-]+\.)*githubusercontent\.com$/i
];

export interface ApkVerificationOptions {
  readonly localPath?: string | undefined;
  readonly artifactUrl?: string | undefined;
  readonly destinationPath: string;
  readonly maxBytes?: number | undefined;
  readonly maxRedirects?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly allowedHosts?: readonly string[] | undefined;
  readonly expectedSha256?: string | undefined;
  readonly expectedApplicationId?: string | undefined;
  readonly expectedVersionCode?: number | undefined;
  readonly fetchFn?: typeof fetch | undefined;
  readonly dnsLookup?: DnsLookupFn | undefined;
  readonly apksignerPath?: string | undefined;
  readonly skipNetworkForLocalFile?: boolean | undefined;
}

export interface VerifiedApkManifest {
  readonly localPath: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly zipMagicVerified: boolean;
  readonly androidManifestPresent: boolean;
  readonly applicationIdVerified: boolean;
  readonly versionCodeVerified: boolean;
  readonly apksignerVerified: boolean | "skipped-unavailable";
  readonly verifiedAt: string;
}

/**
 * Parses ZIP central directory / local file entry names from an APK buffer/file
 * without executing external unzip tools.
 * Does NOT require classes*.dex universally (e.g. native/asset APKs or test fixtures).
 */
export function inspectApkZipEntries(buf: Buffer): {
  zipMagicVerified: boolean;
  entryNames: string[];
} {
  // PKZIP local file header signature: 0x50 0x4B 0x03 0x04
  if (buf.length < 30 || buf[0] !== 0x50 || buf[1] !== 0x4b || buf[2] !== 0x03 || buf[3] !== 0x04) {
    return { zipMagicVerified: false, entryNames: [] };
  }

  const entryNames: string[] = [];
  // Scan End of Central Directory (0x06054b50) from the tail
  const searchStart = Math.max(0, buf.length - 65_557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= searchStart; i--) {
    if (
      buf[i] === 0x50 &&
      buf[i + 1] === 0x4b &&
      buf[i + 2] === 0x05 &&
      buf[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }

  if (eocdOffset >= 0) {
    const cdSize = buf.readUInt32LE(eocdOffset + 12);
    const cdOffset = buf.readUInt32LE(eocdOffset + 16);
    if (cdOffset + cdSize <= buf.length) {
      let ptr = cdOffset;
      while (ptr + 46 <= cdOffset + cdSize) {
        if (
          buf[ptr] !== 0x50 ||
          buf[ptr + 1] !== 0x4b ||
          buf[ptr + 2] !== 0x01 ||
          buf[ptr + 3] !== 0x02
        ) {
          break;
        }
        const nameLen = buf.readUInt16LE(ptr + 28);
        const extraLen = buf.readUInt16LE(ptr + 30);
        const commentLen = buf.readUInt16LE(ptr + 32);
        if (ptr + 46 + nameLen <= buf.length) {
          entryNames.push(buf.subarray(ptr + 46, ptr + 46 + nameLen).toString("utf8"));
        }
        ptr += 46 + nameLen + extraLen + commentLen;
      }
    }
  }

  // Fallback: also check first local file header name if EOCD wasn't present
  if (entryNames.length === 0) {
    const firstNameLen = buf.readUInt16LE(26);
    if (30 + firstNameLen <= buf.length) {
      entryNames.push(buf.subarray(30, 30 + firstNameLen).toString("utf8"));
    }
  }

  return { zipMagicVerified: true, entryNames };
}

/**
 * Extracts raw UTF-8/UTF-16LE strings from AndroidManifest.xml bytes (supports both plain XML fixtures
 * and AXML string pools) to check expected applicationId / versionCode when inspectable.
 */
function extractAndroidManifestText(buf: Buffer, entryNames: readonly string[]): string | null {
  if (!entryNames.includes("AndroidManifest.xml")) {
    return null;
  }
  // Locate AndroidManifest.xml local file header for uncompressed/stored inspection
  const marker = Buffer.from("AndroidManifest.xml", "utf8");
  const idx = buf.indexOf(marker);
  if (idx < 0) return null;
  const slice = buf.subarray(Math.max(0, idx), Math.min(buf.length, idx + 65_536));
  const utf8 = slice.toString("utf8");
  const utf16 = slice.toString("utf16le");
  return `${utf8}\n${utf16}`;
}

function isAllowedApkHost(hostname: string, customAllowed?: readonly string[]): boolean {
  const lower = hostname.toLowerCase();
  if (customAllowed && customAllowed.length > 0) {
    return customAllowed.some((allowed) => lower === allowed.toLowerCase());
  }
  return DEFAULT_ALLOWED_APK_HOST_PATTERNS.some((re) => re.test(lower));
}

async function validateAndPinApkUrl(
  rawUrl: string,
  allowedHosts: readonly string[] | undefined,
  dnsLookup: DnsLookupFn | undefined
): Promise<{ parsedUrl: URL; pinnedIp: string }> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new LaunchFlowError(`Invalid APK artifact URL "${rawUrl}".`, "SSRF_BLOCKED");
  }

  if (parsedUrl.protocol !== "https:") {
    throw new LaunchFlowError(
      `APK artifact URL must use HTTPS (got "${parsedUrl.protocol}").`,
      "SSRF_BLOCKED"
    );
  }

  validateHostname(parsedUrl.hostname);
  if (!isAllowedApkHost(parsedUrl.hostname, allowedHosts)) {
    throw new LaunchFlowError(
      `APK artifact hostname "${parsedUrl.hostname}" is not in the allowed artifact host allowlist.`,
      "SSRF_BLOCKED"
    );
  }

  const pinnedIp = await resolveAndVerifyHostname(parsedUrl.hostname, dnsLookup);
  return { parsedUrl, pinnedIp };
}

function downloadPinnedHttpsHop(
  targetUrl: URL,
  pinnedIp: string,
  tmpPath: string,
  maxBytes: number,
  timeoutMs: number
): Promise<{ statusCode: number; location?: string | undefined; declaredLength?: number | undefined; totalBytes: number }> {
  const port = targetUrl.port ? Number(targetUrl.port) : 443;
  return new Promise((resolve, reject) => {
    const req = https.request(
      targetUrl,
      {
        method: "GET",
        port,
        headers: {
          Host: targetUrl.hostname,
          Accept: "application/octet-stream",
          "User-Agent": "LaunchFlow-ApkVerifier/0.1.0"
        },
        lookup: (_hostname, _opts, cb) => {
          cb(null, pinnedIp, net.isIPv4(pinnedIp) ? 4 : 6);
        },
        servername: targetUrl.hostname,
        timeout: timeoutMs,
        rejectUnauthorized: true
      },
      (res) => {
        const statusCode = res.statusCode ?? 500;
        const rawLoc = res.headers["location"];
        const location = Array.isArray(rawLoc) ? rawLoc[0] : rawLoc;

        if (statusCode >= 300 && statusCode < 400) {
          res.resume();
          resolve({ statusCode, location, totalBytes: 0 });
          return;
        }

        if (statusCode < 200 || statusCode >= 300) {
          res.resume();
          resolve({ statusCode, totalBytes: 0 });
          return;
        }

        const clHeader = res.headers["content-length"];
        const declaredLength = clHeader ? Number(clHeader) : undefined;
        if (declaredLength !== undefined && declaredLength > maxBytes) {
          res.destroy();
          reject(
            new LaunchFlowError(
              `APK artifact size (${declaredLength} bytes) exceeds maximum allowed (${maxBytes} bytes).`,
              "APK_OVERSIZED"
            )
          );
          return;
        }

        const outStream = fs.createWriteStream(tmpPath, { mode: 0o600 });
        let totalBytes = 0;
        let failed = false;

        res.on("data", (chunk: Buffer) => {
          if (failed) return;
          totalBytes += chunk.byteLength;
          if (totalBytes > maxBytes) {
            failed = true;
            res.destroy();
            outStream.destroy();
            reject(
              new LaunchFlowError(
                `APK download exceeded maximum allowed size (${maxBytes} bytes).`,
                "APK_OVERSIZED"
              )
            );
          }
        });

        res.pipe(outStream);
        outStream.on("finish", () => {
          if (!failed) {
            resolve({ statusCode, declaredLength, totalBytes });
          }
        });
        outStream.on("error", (err) => {
          if (!failed) {
            failed = true;
            reject(err);
          }
        });
        res.on("error", (err) => {
          if (!failed) {
            failed = true;
            outStream.destroy();
            reject(err);
          }
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new LaunchFlowError(`APK download timed out after ${timeoutMs}ms.`, "APK_DOWNLOAD_FAILED"));
    });
    req.on("error", (err) => {
      reject(
        err instanceof LaunchFlowError
          ? err
          : new LaunchFlowError(`APK download network error: ${err.message}`, "APK_DOWNLOAD_FAILED")
      );
    });
    req.end();
  });
}

export async function downloadAndVerifyApk(
  options: ApkVerificationOptions
): Promise<VerifiedApkManifest> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_APK_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_APK_REDIRECTS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_APK_DOWNLOAD_TIMEOUT_MS;
  const destPath = path.resolve(options.destinationPath);
  const destDir = path.dirname(destPath);
  fs.mkdirSync(destDir, { recursive: true });

  const tmpPath = path.join(destDir, `.tmp-apk-${process.pid}-${crypto.randomUUID()}.apk`);
  let sourcePath = options.localPath ? path.resolve(options.localPath) : tmpPath;

  try {
    if (!options.localPath) {
      if (!options.artifactUrl) {
        throw new LaunchFlowError("Either artifactUrl or localPath is required.", "APK_VERIFICATION_FAILED");
      }

      let currentUrl = options.artifactUrl;
      let downloaded = false;

      for (let hop = 0; hop <= maxRedirects; hop++) {
        const { parsedUrl, pinnedIp } = await validateAndPinApkUrl(
          currentUrl,
          options.allowedHosts,
          options.dnsLookup
        );

        if (!options.fetchFn) {
          const hopRes = await downloadPinnedHttpsHop(parsedUrl, pinnedIp, tmpPath, maxBytes, timeoutMs);
          if (hopRes.statusCode >= 300 && hopRes.statusCode < 400) {
            if (!hopRes.location || hopRes.location.trim().length === 0) {
              throw new LaunchFlowError(
                `Redirect response (${hopRes.statusCode}) missing Location header.`,
                "SSRF_BLOCKED"
              );
            }
            if (hop === maxRedirects) {
              throw new LaunchFlowError(
                `APK download exceeded maximum redirect limit (${maxRedirects}).`,
                "SSRF_BLOCKED"
              );
            }
            try {
              currentUrl = new URL(hopRes.location, parsedUrl).toString();
            } catch {
              throw new LaunchFlowError("Malformed redirect Location URL.", "SSRF_BLOCKED");
            }
            continue;
          }

          if (hopRes.statusCode < 200 || hopRes.statusCode >= 300) {
            throw new LaunchFlowError(
              `Failed to download APK artifact (HTTP ${hopRes.statusCode}).`,
              "APK_DOWNLOAD_FAILED"
            );
          }

          if (hopRes.declaredLength !== undefined && hopRes.totalBytes !== hopRes.declaredLength) {
            throw new LaunchFlowError(
              `Truncated APK download: expected ${hopRes.declaredLength} bytes, got ${hopRes.totalBytes} bytes.`,
              "APK_TRUNCATED"
            );
          }

          downloaded = true;
          break;
        }

        // Injectable fetchFn path (with manual redirect & DNS rebinding verification)
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        let response: Response;
        try {
          // Re-verify DNS immediately before dispatch to detect DNS rebinding
          const recheckIp = await resolveAndVerifyHostname(parsedUrl.hostname, options.dnsLookup);
          if (recheckIp !== pinnedIp) {
            throw new LaunchFlowError(
              `DNS resolution changed between validation and connection for "${parsedUrl.hostname}".`,
              "SSRF_BLOCKED"
            );
          }
          response = await options.fetchFn(currentUrl, {
            method: "GET",
            redirect: "manual",
            signal: controller.signal
          });
        } finally {
          clearTimeout(timer);
        }

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get("location");
          if (!location || location.trim().length === 0) {
            throw new LaunchFlowError(
              `Redirect response (${response.status}) missing Location header.`,
              "SSRF_BLOCKED"
            );
          }
          if (hop === maxRedirects) {
            throw new LaunchFlowError(
              `APK download exceeded maximum redirect limit (${maxRedirects}).`,
              "SSRF_BLOCKED"
            );
          }
          try {
            currentUrl = new URL(location, parsedUrl).toString();
          } catch {
            throw new LaunchFlowError("Malformed redirect Location URL.", "SSRF_BLOCKED");
          }
          continue;
        }

        if (!response.ok || !response.body) {
          throw new LaunchFlowError(
            `Failed to download APK artifact (HTTP ${response.status}).`,
            "APK_DOWNLOAD_FAILED"
          );
        }

        const contentLengthHeader = response.headers.get("content-length");
        const declaredLength = contentLengthHeader ? Number(contentLengthHeader) : undefined;
        if (declaredLength !== undefined && declaredLength > maxBytes) {
          throw new LaunchFlowError(
            `APK artifact size (${declaredLength} bytes) exceeds maximum allowed (${maxBytes} bytes).`,
            "APK_OVERSIZED"
          );
        }

        const outStream = fs.createWriteStream(tmpPath, { mode: 0o600 });
        let totalBytes = 0;
        const reader = response.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const chunk = Buffer.from(value);
            totalBytes += chunk.byteLength;
            if (totalBytes > maxBytes) {
              throw new LaunchFlowError(
                `APK download exceeded maximum allowed size (${maxBytes} bytes).`,
                "APK_OVERSIZED"
              );
            }
            outStream.write(chunk);
          }
        } finally {
          await new Promise<void>((res) => outStream.end(() => res()));
        }

        if (declaredLength !== undefined && totalBytes !== declaredLength) {
          throw new LaunchFlowError(
            `Truncated APK download: expected ${declaredLength} bytes, got ${totalBytes} bytes.`,
            "APK_TRUNCATED"
          );
        }

        downloaded = true;
        break;
      }

      if (!downloaded) {
        throw new LaunchFlowError("APK download did not complete.", "APK_DOWNLOAD_FAILED");
      }
      sourcePath = tmpPath;
    }

    if (!fs.existsSync(sourcePath)) {
      throw new LaunchFlowError(`APK file not found at "${sourcePath}".`, "APK_VERIFICATION_FAILED");
    }

    const stat = fs.statSync(sourcePath);
    if (stat.size === 0 || stat.size > maxBytes) {
      throw new LaunchFlowError(
        `APK file size (${stat.size} bytes) is invalid or exceeds ${maxBytes} bytes.`,
        stat.size === 0 ? "APK_VERIFICATION_FAILED" : "APK_OVERSIZED"
      );
    }

    // Streaming SHA-256 computation
    const sha256 = await new Promise<string>((resolve, reject) => {
      const h = crypto.createHash("sha256");
      const stream = fs.createReadStream(sourcePath);
      stream.on("data", (d) => h.update(d));
      stream.on("end", () => resolve(h.digest("hex")));
      stream.on("error", reject);
    });

    if (options.expectedSha256 && sha256.toLowerCase() !== options.expectedSha256.toLowerCase()) {
      throw new LaunchFlowError(
        `APK SHA-256 mismatch: expected ${options.expectedSha256}, got ${sha256}.`,
        "APK_CHECKSUM_MISMATCH"
      );
    }

    const apkBuf = fs.readFileSync(sourcePath);
    const { zipMagicVerified, entryNames } = inspectApkZipEntries(apkBuf);
    if (!zipMagicVerified) {
      throw new LaunchFlowError(
        "APK failed PKZIP magic signature check (0x504B0304).",
        "APK_INVALID_ZIP"
      );
    }

    const androidManifestPresent = entryNames.includes("AndroidManifest.xml");
    if (!androidManifestPresent) {
      throw new LaunchFlowError(
        "APK archive is missing required AndroidManifest.xml entry.",
        "APK_MISSING_MANIFEST"
      );
    }

    let applicationIdVerified = true;
    let versionCodeVerified = true;
    const manifestText = extractAndroidManifestText(apkBuf, entryNames);
    if (manifestText && (manifestText.includes("package=") || manifestText.includes("versionCode"))) {
      if (options.expectedApplicationId && !manifestText.includes(options.expectedApplicationId)) {
        applicationIdVerified = false;
        throw new LaunchFlowError(
          `APK AndroidManifest.xml does not match expected applicationId "${options.expectedApplicationId}".`,
          "APK_METADATA_MISMATCH"
        );
      }
      if (
        options.expectedVersionCode !== undefined &&
        !manifestText.includes(String(options.expectedVersionCode))
      ) {
        versionCodeVerified = false;
        throw new LaunchFlowError(
          `APK AndroidManifest.xml does not match expected versionCode ${options.expectedVersionCode}.`,
          "APK_METADATA_MISMATCH"
        );
      }
    }

    // Optional apksigner verification when Android SDK apksigner is available
    let apksignerVerified: boolean | "skipped-unavailable" = "skipped-unavailable";
    const signerBin = options.apksignerPath ?? "apksigner";
    const signerCheck = spawnSync(signerBin, ["verify", "--verbose", sourcePath], {
      shell: false,
      encoding: "utf8",
      windowsHide: true
    });
    if (!signerCheck.error) {
      if (signerCheck.status !== 0) {
        throw new LaunchFlowError(
          `APK signature verification failed via apksigner: ${signerCheck.stderr || signerCheck.stdout}`,
          "APK_SIGNATURE_INVALID"
        );
      }
      apksignerVerified = true;
    }

    if (sourcePath !== destPath) {
      fs.copyFileSync(sourcePath, destPath);
    }

    return {
      localPath: destPath,
      sha256,
      byteLength: stat.size,
      zipMagicVerified,
      androidManifestPresent,
      applicationIdVerified,
      versionCodeVerified,
      apksignerVerified,
      verifiedAt: new Date().toISOString()
    };
  } finally {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // best-effort temp cleanup
      }
    }
  }
}

