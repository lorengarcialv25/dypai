/**
 * Security defaults for the generated Caddyfile.
 *
 * Caddy already does the important part on a real domain: automatic HTTPS
 * (Let's Encrypt / ZeroSSL), HTTP → HTTPS redirects, renewals, OCSP stapling
 * and WebSocket proxying (the engine's /realtime goes through reverse_proxy
 * untouched). This adds:
 *   - HSTS on HTTPS sites (1 year, no includeSubDomains/preload: the owner's
 *     base domain may host other things that are not HTTPS yet)
 *   - nosniff, a referrer policy, no Server header; frames only same-origin
 *     for app frontends
 *   - request body caps: API_MAX_BODY (default 100MB) on api.*, FILES_MAX_BODY
 *     (default 5GB, the S3 single-PUT/part limit) on the files host
 *   - the engine's platform-only routes (/internal/*, /_hooks/*, /metrics)
 *     answer 404 from outside; the admin tool reaches the engine directly on
 *     the compose network
 *   - TLS_MODE=internal: Caddy's own local CA instead of a public ACME CA
 *     (test boxes, private networks)
 */
const env = (name: string, fallback = ""): string => (process.env[name] || "").trim() || fallback;

export function caddyGlobalOptions(): string[] {
  return env("TLS_MODE") === "internal" ? ["\tlocal_certs"] : [];
}

export function caddySiteHardening(kind: "web" | "api" | "files" | "admin"): string[] {
  const https = env("PUBLIC_SCHEME", "http") === "https";
  const out: string[] = [];
  out.push("\theader {");
  out.push("\t\t-Server");
  out.push("\t\tX-Content-Type-Options nosniff");
  out.push("\t\tReferrer-Policy strict-origin-when-cross-origin");
  if (https) out.push('\t\tStrict-Transport-Security "max-age=31536000"');
  if (kind === "web") out.push("\t\tX-Frame-Options SAMEORIGIN");
  if (kind === "admin") out.push("\t\tX-Frame-Options DENY");
  out.push("\t}");
  if (kind === "api") {
    out.push("\trequest_body {");
    out.push(`\t\tmax_size ${env("API_MAX_BODY", "100MB")}`);
    out.push("\t}");
    out.push("\t@platform_only path /internal/* /_hooks/* /metrics /metrics/*");
    out.push("\trespond @platform_only 404");
  }
  if (kind === "admin") {
    // pull/push carry a whole app's source; the token check is in api/src/server.ts.
    out.push("\trequest_body {");
    out.push(`\t\tmax_size ${env("ADMIN_MAX_BODY", "100MB")}`);
    out.push("\t}");
  }
  if (kind === "files") {
    out.push("\trequest_body {");
    out.push(`\t\tmax_size ${env("FILES_MAX_BODY", "5GB")}`);
    out.push("\t}");
  }
  return out;
}
