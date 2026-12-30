import https from "node:https";
import net from "node:net";
import { ProviderError } from "@launchflow/core";
import type { VerificationResult } from "../types.js";
import {
  resolveAndVerifyHostname,
  validateHostname,
  type DnsLookupFn
} from "./ssrf-verifier.js";

export interface PinnedRequestOptions {
  readonly timeoutMs?: number | undefined;
  readonly customDnsLookup?: DnsLookupFn | undefined;
  readonly allowedProviderSuffix?: "vercel" | undefined;
  readonly maxRedirects?: number | undefined;
}

/**
 * Dispatches a single HTTPS request directly to a pinned IP address,
 * preserving TLS SNI and SAN certificate verification against the original hostname.
 */
function dispatchSinglePinnedHttps(
  targetUrl: URL,
  pinnedIp: string,
  timeoutMs: number
): Promise<{ statusCode: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  if (targetUrl.protocol !== "https:") {
    throw new ProviderError(
      "SSRF_BLOCKED",
      `Only HTTPS endpoints are permitted for deployment verification. Received: ${targetUrl.protocol}`,
      { url: targetUrl.toString() },
      "Configure your deployment URL to use HTTPS.",
      "vercel"
    );
  }

  const port = targetUrl.port ? parseInt(targetUrl.port, 10) : 443;

  return new Promise((resolve, reject) => {
    const req = https.request(
      targetUrl,
      {
        method: "GET",
        port,
        headers: {
          Host: targetUrl.hostname,
          Accept: "*/*",
          "User-Agent": "LaunchFlow-HealthCheck/0.1.0"
        },
        // Direct socket connection to the pre-validated pinned IP (prevents TOCTOU DNS rebinding)
        lookup: (_hostname, _opts, callback) => {
          callback(null, pinnedIp, net.isIPv4(pinnedIp) ? 4 : 6);
        },
        // Supply original domain name to TLS for SNI and SAN certificate validation
        servername: targetUrl.hostname,
        timeout: timeoutMs,
        rejectUnauthorized: true
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 500,
            headers: res.headers,
            body
          });
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error(`REQUEST_TIMEOUT: Health check request to ${targetUrl.hostname} timed out after ${timeoutMs}ms.`));
    });

    req.on("error", (err) => {
      reject(err);
    });

    req.end();
  });
}

/**
 * Performs a comprehensive, SSRF-protected, DNS-pinned health verification check
 * on a deployment URL with manual per-hop redirect validation and HTTP 2xx success enforcement.
 */
export async function executePinnedHealthCheck(
  initialUrl: string,
  options: PinnedRequestOptions = {}
): Promise<VerificationResult> {
  const startTime = Date.now();
  const maxRedirects = options.maxRedirects ?? 3;
  const timeoutMs = options.timeoutMs ?? 15_000;

  let currentUrlString = initialUrl;
  let redirectCount = 0;

  while (redirectCount <= maxRedirects) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(currentUrlString);
    } catch {
      throw new ProviderError(
        "HEALTH_CHECK_FAILED",
        `Malformed deployment URL for health check: '${currentUrlString}'.`,
        { url: currentUrlString },
        undefined,
        "vercel"
      );
    }

    // 1. Enforce HTTPS-only
    if (parsedUrl.protocol !== "https:") {
      throw new ProviderError(
        "SSRF_BLOCKED",
        `Deployment URL must use HTTPS. Plain HTTP is rejected: '${currentUrlString}'.`,
        { url: currentUrlString },
        undefined,
        "vercel"
      );
    }

    // 2. Validate hostname label constraints and provider suffix (on initial hop)
    if (redirectCount === 0 && options.allowedProviderSuffix) {
      validateHostname(parsedUrl.hostname, options.allowedProviderSuffix);
    } else {
      validateHostname(parsedUrl.hostname);
    }

    // 3. Resolve DNS and verify all IPs against SSRF blocklist
    const pinnedIp = await resolveAndVerifyHostname(parsedUrl.hostname, options.customDnsLookup);

    // 4. Dispatch pinned request
    let response: { statusCode: number; headers: Record<string, string | string[] | undefined>; body: string };
    try {
      response = await dispatchSinglePinnedHttps(parsedUrl, pinnedIp, timeoutMs);
    } catch (err: unknown) {
      throw new ProviderError(
        "HEALTH_CHECK_FAILED",
        `Health check connection failed for '${currentUrlString}': ${err instanceof Error ? err.message : String(err)}`,
        { url: currentUrlString, error: String(err) },
        "Verify network connectivity and SSL certificates on the deployment domain.",
        "vercel"
      );
    }

    // 5. Handle Redirects (301, 302, 303, 307, 308)
    if (
      response.statusCode === 301 ||
      response.statusCode === 302 ||
      response.statusCode === 303 ||
      response.statusCode === 307 ||
      response.statusCode === 308
    ) {
      redirectCount++;
      if (redirectCount > maxRedirects) {
        throw new ProviderError(
          "HEALTH_CHECK_FAILED",
          `Health check exceeded maximum allowed redirect depth of ${maxRedirects} hops.`,
          { initialUrl, finalUrl: currentUrlString, redirectCount },
          "Check for infinite redirect loops on the deployment.",
          "vercel"
        );
      }

      const locationHeader = response.headers["location"];
      const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader;

      if (!location || location.trim().length === 0) {
        throw new ProviderError(
          "HEALTH_CHECK_FAILED",
          `Received redirect status ${response.statusCode} without a Location header.`,
          { url: currentUrlString },
          undefined,
          "vercel"
        );
      }

      // Resolve redirect URL relative to current URL
      try {
        const nextUrl = new URL(location, parsedUrl);
        currentUrlString = nextUrl.toString();
      } catch {
        throw new ProviderError(
          "HEALTH_CHECK_FAILED",
          `Invalid redirect Location header: '${location}'.`,
          { location, currentUrl: currentUrlString },
          undefined,
          "vercel"
        );
      }

      continue;
    }

    // 6. Enforce final HTTP 2xx success criteria
    if (response.statusCode >= 200 && response.statusCode < 300) {
      return {
        verified: true,
        finalUrl: currentUrlString,
        statusCode: response.statusCode,
        durationMs: Date.now() - startTime,
        redirectCount
      };
    }

    // Any non-2xx status code is an explicit health check failure
    throw new ProviderError(
      "HEALTH_CHECK_FAILED",
      `Deployment health check failed: endpoint '${currentUrlString}' returned HTTP ${response.statusCode}. Expected 2xx status.`,
      {
        url: currentUrlString,
        statusCode: response.statusCode,
        bodyPreview: response.body.slice(0, 200)
      },
      "Ensure the deployment application starts cleanly and returns an HTTP 200-299 status code.",
      "vercel"
    );
  }

  throw new ProviderError(
    "HEALTH_CHECK_FAILED",
    "Health check failed after exhausting redirect hops.",
    { initialUrl },
    undefined,
    "vercel"
  );
}

