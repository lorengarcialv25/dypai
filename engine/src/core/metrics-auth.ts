export type MetricsRequestAuthInput = {
  host?: string | null;
  forwardedHost?: string | null;
  authorization?: string | null;
  metricsToken?: string | null;
  configuredToken?: string | null;
};

const INTERNAL_METRICS_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "dypai-pool-engine-svc",
  "dypai-pool-engine-svc.default",
  "dypai-pool-engine-svc.default.svc",
  "dypai-pool-engine-svc.default.svc.cluster.local",
]);

export function normalizeRequestHost(raw: string | null | undefined): string {
  const value = String(raw || "").split(",")[0].trim().toLowerCase();
  if (!value) return "";
  if (value === "::1") return value;

  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    return end >= 0 ? value.slice(1, end) : value;
  }

  return value.split(":")[0] || "";
}

export function isInternalMetricsHost(rawHost: string | null | undefined): boolean {
  return INTERNAL_METRICS_HOSTS.has(normalizeRequestHost(rawHost));
}

function bearerToken(authorization: string | null | undefined): string {
  const value = String(authorization || "").trim();
  return value.toLowerCase().startsWith("bearer ") ? value.slice(7).trim() : "";
}

function tokenMatches(candidate: string | null | undefined, expected: string): boolean {
  return String(candidate || "").trim() === expected;
}

export function isAllowedMetricsRequest(input: MetricsRequestAuthInput): boolean {
  const configuredToken = String(input.configuredToken || "").trim();
  const hasValidToken = configuredToken.length > 0 && (
    tokenMatches(input.metricsToken, configuredToken) ||
    tokenMatches(bearerToken(input.authorization), configuredToken)
  );
  if (hasValidToken) return true;

  // Production must set METRICS_AUTH_TOKEN — do not fall back to Host-based auth
  // when a token is configured. External clients can spoof Host when X-Forwarded-Host
  // is absent (common on direct ingress paths).
  if (configuredToken.length > 0) {
    return false;
  }

  const forwardedHost = normalizeRequestHost(input.forwardedHost);
  if (forwardedHost && !isInternalMetricsHost(forwardedHost)) {
    return false;
  }

  // Legacy/dev only: direct in-cluster scrapers (KEDA → Service DNS) without a token.
  return isInternalMetricsHost(input.host);
}
