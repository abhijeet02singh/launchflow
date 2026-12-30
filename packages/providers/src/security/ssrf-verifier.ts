import dns from "node:dns";
import net from "node:net";
import { ProviderError } from "@launchflow/core";

export const VERCEL_DOMAIN_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.vercel\.app$/i;
export const RFC_LABEL_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/**
 * Validates a hostname against RFC 1035 / RFC 1123 label rules and provider domain suffix rules.
 */
export function validateHostname(hostname: string, allowedProviderSuffix?: "vercel"): void {
  if (!hostname || typeof hostname !== "string") {
    throw new ProviderError(
      "SSRF_BLOCKED",
      "Hostname is required for deployment verification.",
      {},
      undefined,
      "vercel"
    );
  }

  const cleanHost = hostname.trim().toLowerCase();

  // Explicit check for cloud metadata hostnames
  if (cleanHost === "metadata.google.internal" || cleanHost.endsWith(".internal")) {
    throw new ProviderError(
      "SSRF_BLOCKED",
      `Access to internal/metadata hostname '${cleanHost}' is strictly blocked.`,
      { hostname: cleanHost },
      undefined,
      "vercel"
    );
  }

  // If vercel provider suffix is enforced
  if (allowedProviderSuffix === "vercel") {
    if (!VERCEL_DOMAIN_REGEX.test(cleanHost)) {
      throw new ProviderError(
        "SSRF_BLOCKED",
        `Deployment hostname '${cleanHost}' does not match the strict Vercel domain pattern (*.vercel.app).`,
        { hostname: cleanHost },
        "Ensure deployment URL is an official vercel.app domain.",
        "vercel"
      );
    }
  }

  // Validate every label in the hostname
  const labels = cleanHost.split(".");
  if (labels.length < 2) {
    throw new ProviderError(
      "SSRF_BLOCKED",
      `Hostname '${cleanHost}' must contain at least two labels (e.g. domain.com).`,
      { hostname: cleanHost },
      undefined,
      "vercel"
    );
  }

  for (const label of labels) {
    if (!RFC_LABEL_REGEX.test(label)) {
      throw new ProviderError(
        "SSRF_BLOCKED",
        `Hostname label '${label}' in '${cleanHost}' violates RFC 1035/1123 rules (must start and end with alphanumeric, no trailing hyphens, 1-63 chars).`,
        { hostname: cleanHost, invalidLabel: label },
        undefined,
        "vercel"
      );
    }
  }
}

/**
 * Checks whether an IPv4 address string falls within a blocked CIDR range.
 */
export function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => parseInt(p, 10));
  if (parts.length !== 4 || parts.some((p) => isNaN(p) || p < 0 || p > 255)) {
    return true; // Malformed IP: block
  }

  const b0 = parts[0];
  const b1 = parts[1];
  if (b0 === undefined || b1 === undefined) return true;

  // 0.0.0.0/8 (Current network / Unspecified)
  if (b0 === 0) return true;

  // 127.0.0.0/8 (Loopback)
  if (b0 === 127) return true;

  // 10.0.0.0/8 (Private RFC 1918)
  if (b0 === 10) return true;

  // 172.16.0.0/12 (Private RFC 1918: 172.16.x.x - 172.31.x.x)
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return true;

  // 192.168.0.0/16 (Private RFC 1918)
  if (b0 === 192 && b1 === 168) return true;

  // 169.254.0.0/16 (Link-Local & Cloud Metadata 169.254.169.254)
  if (b0 === 169 && b1 === 254) return true;

  // 100.64.0.0/10 (Carrier-Grade NAT / RFC 6598: 100.64.x.x - 100.127.x.x)
  if (b0 === 100 && b1 >= 64 && b1 <= 127) return true;

  // 224.0.0.0/4 (Multicast: 224.x.x.x - 239.x.x.x)
  if (b0 >= 224 && b0 <= 239) return true;

  // 240.0.0.0/4 (Reserved / Future use)
  if (b0 >= 240 && b0 <= 254) return true;

  // 255.255.255.255 (Broadcast)
  if (parts[0] === 255 && parts[1] === 255 && parts[2] === 255 && parts[3] === 255) return true;

  return false;
}

/**
 * Checks whether an IPv6 address string falls within a blocked CIDR range.
 */
export function isBlockedIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase();

  // Unspecified ::/128
  if (normalized === "::" || normalized === "0:0:0:0:0:0:0:0") return true;

  // Loopback ::1/128
  if (normalized === "::1" || normalized === "0:0:0:0:0:0:0:1") return true;

  // IPv4-mapped, IPv4-compatible, or any embedded IPv4 address in IPv6
  if (normalized.includes(".")) {
    const lastPart = ip.split(":").pop();
    if (lastPart && net.isIPv4(lastPart)) {
      if (isBlockedIpv4(lastPart)) {
        return true;
      }
    }
    if (normalized.startsWith("::ffff:") || normalized.includes(":ffff:")) {
      return true;
    }
  }

  // Unique Local Address fc00::/7 (fc00:: - fdff::)
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;

  // Link-Local fe80::/10 (fe80:: - febf::)
  if (
    normalized.startsWith("fe8") ||
    normalized.startsWith("fe9") ||
    normalized.startsWith("fea") ||
    normalized.startsWith("feb")
  ) {
    return true;
  }

  // Deprecated Site-Local fec0::/10 (fec0:: - feff::)
  if (
    normalized.startsWith("fec") ||
    normalized.startsWith("fed") ||
    normalized.startsWith("fee") ||
    normalized.startsWith("fef")
  ) {
    return true;
  }

  // 6to4 Prefix 2002::/16
  if (normalized.startsWith("2002:")) return true;

  // Multicast ff00::/8
  if (normalized.startsWith("ff")) return true;

  // AWS/Cloud IPv6 metadata: fd00:ec2::254
  if (normalized.includes("ec2")) return true;

  return false;
}

/**
 * Validates a single resolved IP address against all blocked ranges.
 */
export function validateIpAddress(ip: string): void {
  const version = net.isIP(ip);
  if (version === 0) {
    throw new ProviderError(
      "SSRF_BLOCKED",
      `Invalid IP address returned from DNS resolution: '${ip}'.`,
      { ip },
      undefined,
      "vercel"
    );
  }

  if (version === 4 && isBlockedIpv4(ip)) {
    throw new ProviderError(
      "SSRF_BLOCKED",
      `Target IP address '${ip}' is in a prohibited range (private, loopback, link-local, cloud metadata, multicast, or broadcast).`,
      { ip, version: 4 },
      "Deployments can only be verified against publicly routable endpoints.",
      "vercel"
    );
  }

  if (version === 6 && isBlockedIpv6(ip)) {
    throw new ProviderError(
      "SSRF_BLOCKED",
      `Target IPv6 address '${ip}' is in a prohibited range (loopback, unique local, link-local, multicast, or mapped IPv4).`,
      { ip, version: 6 },
      "Deployments can only be verified against publicly routable endpoints.",
      "vercel"
    );
  }
}

export type DnsLookupFn = (
  hostname: string,
  options: { all: true }
) => Promise<Array<{ address: string; family: number }>>;

/**
 * Resolves all IP addresses for a hostname and verifies each against the SSRF blocklist.
 * Returns the first validated IP address for socket pinning.
 */
export async function resolveAndVerifyHostname(
  hostname: string,
  customDnsLookup?: DnsLookupFn
): Promise<string> {
  const lookup = (customDnsLookup ?? dns.promises.lookup) as DnsLookupFn;

  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = (await lookup(hostname, { all: true })) as Array<{ address: string; family: number }>;
  } catch (err: unknown) {
    throw new ProviderError(
      "SSRF_BLOCKED",
      `DNS lookup failed for hostname '${hostname}': ${err instanceof Error ? err.message : String(err)}`,
      { hostname },
      "Ensure the deployment URL has resolved in DNS before running health verification.",
      "vercel"
    );
  }

  if (!addresses || addresses.length === 0 || !addresses[0]) {
    throw new ProviderError(
      "SSRF_BLOCKED",
      `DNS resolution for hostname '${hostname}' returned zero IP addresses.`,
      { hostname },
      undefined,
      "vercel"
    );
  }

  // Validate every resolved IP address
  for (const entry of addresses) {
    validateIpAddress(entry.address);
  }

  // Return the first validated IP for socket connection pinning
  return addresses[0].address;
}
