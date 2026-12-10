/**
 * net-guard.ts — one place that decides whether tenant-controlled code may open
 * a connection to a host.
 *
 * The engine runs inside the platform network, next to services that trust
 * anything that can reach them (the platform Redis has no password). Every
 * node that takes a host or URL from a tenant — HTTP, the database and cache
 * clients, mail — must therefore refuse:
 *
 *   - loopback, private, CGNAT, link-local and other non-routable ranges
 *     (IPv4 and IPv6, including IPv4 embedded in IPv6);
 *   - cluster names: `localhost`, `*.svc`, `*.cluster.local`, `*.internal`,
 *     `*.local`, and single-label names, which only resolve through the pod's
 *     DNS search path (`redis-ha`, `dypai-postgres-free-rw`);
 *   - public names that RESOLVE to any of the above.
 *
 * Addresses are parsed to numbers, not matched as text, so alternative
 * spellings (`::ffff:7f00:1`, `[::1]`, a trailing dot) cannot slip through.
 *
 * DNS rebinding: `resolveSafeTcpTarget` returns the vetted address so a caller
 * can connect to exactly what was checked. Callers that hand the hostname to a
 * client library (fetch, some drivers) re-resolve it and keep a small window;
 * that residual is closed for good only by a NetworkPolicy on the pods.
 *
 * SWITCHES (read on every call):
 *   EGRESS_GUARD_MODE=enforce|shadow|off   default enforce
 *     Applies to the call sites added with this module (database / cache / mail
 *     nodes, web_fetch, DNS check in the connector runtime). The checks that
 *     already existed (http_request, ctx.http) are always enforced.
 *   EGRESS_GUARD_ALLOW_HOSTS=a.example.com,b.example.com
 *     Exact hostnames exempt from the checks, for an urgent false positive.
 */
import dns from "node:dns/promises";
import { isIP } from "node:net";
import { logger } from "./logger";

export type EgressGuardMode = "enforce" | "shadow" | "off";

function envValue(name: string): string {
  return String(process.env[name] ?? "").trim().replace(/^["']|["']$/g, "");
}

export function egressGuardMode(): EgressGuardMode {
  const value = envValue("EGRESS_GUARD_MODE").toLowerCase();
  if (value === "off" || value === "shadow") return value;
  return "enforce";
}

function allowedHosts(): Set<string> {
  const raw = envValue("EGRESS_GUARD_ALLOW_HOSTS");
  if (!raw) return new Set();
  return new Set(raw.split(",").map((h) => normalizeHostname(h)).filter(Boolean));
}

/** Lower-case, without IPv6 brackets, zone id or trailing dots. */
export function normalizeHostname(hostname: string): string {
  let host = String(hostname ?? "").trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  const zone = host.indexOf("%");
  if (zone !== -1 && host.includes(":")) host = host.slice(0, zone);
  while (host.endsWith(".")) host = host.slice(0, -1);
  return host;
}

// ─── Address classification ──────────────────────────────────────────────────

function parseIPv4(text: string): number[] | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    out.push(value);
  }
  return out;
}

function isBlockedIPv4(o: number[]): boolean {
  const [a, b, c] = o as [number, number, number, number];
  if (a === 0) return true;                          // 0.0.0.0/8 "this network"
  if (a === 10) return true;                         // 10.0.0.0/8 private
  if (a === 127) return true;                        // 127.0.0.0/8 loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 169 && b === 254) return true;           // 169.254.0.0/16 link-local, cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;  // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true;           // 192.168.0.0/16 private
  if (a === 192 && b === 0 && c === 0) return true;  // 192.0.0.0/24 protocol assignments
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a >= 224) return true;                         // multicast, reserved, broadcast
  return false;
}

/** Expands an IPv6 literal (with optional embedded IPv4) into 8 hextets. */
function parseIPv6(text: string): number[] | null {
  let addr = text;
  let tail: number[] = [];
  const lastColon = addr.lastIndexOf(":");
  if (addr.includes(".")) {
    const v4 = parseIPv4(addr.slice(lastColon + 1));
    if (!v4) return null;
    tail = [(v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!];
    addr = addr.slice(0, lastColon + 1);
    if (addr.endsWith("::")) addr = addr.slice(0, -1) + ":";
    else if (addr.endsWith(":")) addr = addr.slice(0, -1);
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const parseGroup = (s: string): number[] | null => {
    if (s === "") return [];
    const out: number[] = [];
    for (const g of s.split(":")) {
      if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = parseGroup(halves[0] ?? "");
  const rest = halves.length === 2 ? parseGroup(halves[1] ?? "") : [];
  if (!head || !rest) return null;
  const total = head.length + rest.length + tail.length;
  if (halves.length === 2) {
    if (total > 8) return null;
    return [...head, ...new Array(8 - total).fill(0), ...rest, ...tail];
  }
  if (total !== 8) return null;
  return [...head, ...tail];
}

function isBlockedIPv6(h: number[]): boolean {
  const embeddedV4 = () => isBlockedIPv4([h[6]! >> 8, h[6]! & 0xff, h[7]! >> 8, h[7]! & 0xff]);
  const first6Zero = h.slice(0, 6).every((x) => x === 0);
  if (h.every((x) => x === 0)) return true;                          // :: unspecified
  if (first6Zero && h[6] === 0 && h[7] === 1) return true;            // ::1 loopback
  if (first6Zero) return embeddedV4();                                // ::a.b.c.d (IPv4-compatible)
  if (h.slice(0, 5).every((x) => x === 0) && h[5] === 0xffff) return embeddedV4(); // ::ffff:a.b.c.d
  if (h[0] === 0x64 && h[1] === 0xff9b && h.slice(2, 6).every((x) => x === 0)) return embeddedV4(); // NAT64
  if (h[0] === 0x2002) return isBlockedIPv4([h[1]! >> 8, h[1]! & 0xff, h[2]! >> 8, h[2]! & 0xff]); // 6to4
  if ((h[0]! & 0xfe00) === 0xfc00) return true;                       // fc00::/7 unique local
  if ((h[0]! & 0xffc0) === 0xfe80) return true;                       // fe80::/10 link-local
  if ((h[0]! & 0xffc0) === 0xfec0) return true;                       // fec0::/10 site-local (deprecated)
  if ((h[0]! & 0xff00) === 0xff00) return true;                       // ff00::/8 multicast
  return false;
}

/** True when `address` is an IP literal in a range tenant code may not reach. Unparseable input is blocked. */
export function isBlockedAddress(address: string): boolean {
  const host = normalizeHostname(address);
  const version = isIP(host);
  if (version === 4) {
    const parsed = parseIPv4(host);
    return parsed ? isBlockedIPv4(parsed) : true;
  }
  if (version === 6) {
    const parsed = parseIPv6(host);
    return parsed ? isBlockedIPv6(parsed) : true;
  }
  return false;
}

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.google.com",
  "kubernetes",
]);

const BLOCKED_SUFFIXES = [".localhost", ".internal", ".local", ".svc", ".cluster.local", ".localdomain"];

/**
 * Synchronous check on the NAME alone (no DNS). True for internal names and for
 * IP literals in blocked ranges.
 */
export function isBlockedHost(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (!host) return true;
  if (allowedHosts().has(host)) return false;
  if (isIP(host)) return isBlockedAddress(host);
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  if (BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  // `service.namespace.svc.<zone>` whatever the cluster domain is called.
  if (host.includes(".svc.")) return true;
  // A single label is not an internet host: it resolves through the pod's DNS
  // search path, i.e. to a service in this namespace.
  if (!host.includes(".")) return true;
  return false;
}

function blockedError(hostname: string): Error {
  return new Error(`Access to internal host '${hostname}' is not allowed.`);
}

export interface ResolvedTarget {
  /** The hostname as given (normalized). */
  hostname: string;
  /** A vetted address for it: connect to THIS to be immune to DNS rebinding. */
  address: string;
  family: 4 | 6;
}

async function resolveAndCheck(hostname: string): Promise<ResolvedTarget> {
  const host = normalizeHostname(hostname);
  if (isBlockedHost(host)) throw blockedError(hostname);
  if (allowedHosts().has(host)) {
    const version = isIP(host);
    return { hostname: host, address: host, family: version === 6 ? 6 : 4 };
  }

  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await dns.lookup(host, { all: true, verbatim: true });
  } catch (error: any) {
    throw new Error(`Could not safely resolve host '${hostname}': ${error?.message || String(error)}`);
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new Error(`Could not safely resolve host '${hostname}': no addresses.`);
  }
  // EVERY address must be acceptable: a name with one public and one internal
  // record would otherwise be a coin toss.
  if (addresses.some((entry) => isBlockedAddress(entry.address))) throw blockedError(hostname);
  const first = addresses[0]!;
  return { hostname: host, address: first.address, family: first.family === 6 ? 6 : 4 };
}

/**
 * Guard for an HTTP(S) URL: internal names and addresses are refused, and the
 * name must resolve only to public addresses. Always enforced.
 */
export async function assertSafeUrlTarget(parsed: URL): Promise<void> {
  await resolveAndCheck(parsed.hostname);
}

function logBlocked(surface: string, hostname: string, mode: EgressGuardMode, reason: string): void {
  // Logging must never change the decision, so a failing logger is swallowed.
  const emit = (projectId: string) => {
    try {
      logger.warn(
        `[egress-guard] ${mode === "shadow" ? "would_block" : "blocked"} project_id=${projectId || "unknown"} `
        + `surface=${surface} host=${JSON.stringify(normalizeHostname(hostname)).slice(0, 200)} reason=${JSON.stringify(reason).slice(0, 200)}`,
      );
    } catch { /* nothing to do */ }
  };
  import("./current-project")
    .then((m) => String(m.currentProjectId()))
    .catch(() => "unknown")
    .then(emit);
}

/**
 * Guard for a host a node is about to connect to (database, cache, mail, or an
 * HTTP call site that had no DNS check before). Honours EGRESS_GUARD_MODE.
 *
 * Returns the vetted target, or `null` when the guard is off / in shadow mode
 * and the caller must connect to the hostname as it always did.
 */
export async function resolveSafeTcpTarget(hostname: unknown, surface: string): Promise<ResolvedTarget | null> {
  const mode = egressGuardMode();
  if (mode === "off") return null;
  const host = typeof hostname === "string" ? hostname : "";
  try {
    if (!host.trim()) throw new Error("A host is required.");
    if (/[\s/@?#\\]/.test(host.trim())) throw new Error(`Host '${host}' is not a valid hostname.`);
    return await resolveAndCheck(host);
  } catch (error: any) {
    logBlocked(surface, host, mode, String(error?.message || error));
    if (mode === "shadow") return null;
    throw error;
  }
}

/**
 * Name-only form (no address lookup), for a name that is not itself dialled —
 * e.g. the seed of a `mongodb+srv` URI. Honours EGRESS_GUARD_MODE.
 */
export function assertSafeHostName(hostname: unknown, surface: string): void {
  const mode = egressGuardMode();
  if (mode === "off") return;
  const host = typeof hostname === "string" ? hostname : "";
  if (host.trim() && !isBlockedHost(host)) return;
  logBlocked(surface, host, mode, "internal host name");
  if (mode === "shadow") return;
  throw blockedError(host);
}

/** URL form of `resolveSafeTcpTarget`, for HTTP call sites added with this module. */
export async function assertSafeUrlTargetGuarded(parsed: URL, surface: string): Promise<void> {
  const mode = egressGuardMode();
  if (mode === "off") return;
  try {
    await resolveAndCheck(parsed.hostname);
  } catch (error: any) {
    logBlocked(surface, parsed.hostname, mode, String(error?.message || error));
    if (mode === "shadow") return;
    throw error;
  }
}
