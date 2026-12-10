/**
 * Runtime configuration for the managed PDF renderer (HM-968).
 *
 * Read from the environment on every call (cheap) so a rollout change in the
 * deployment takes effect without code paths caching a stale value, and so tests
 * can pass their own env map.
 *
 * Fail-closed defaults: the feature is OFF unless `PDF_RENDER_ENABLED=true`, and
 * an organization must be listed explicitly in `PDF_RENDER_ALLOWED_ORGS`, or the
 * list must contain `*` (every organization; general availability).
 */

export interface PdfRendererConfig {
  /** Global kill switch. Default false. */
  enabled: boolean;
  /** Organizations allowed to render. Empty ⇒ nobody; `*` ⇒ every organization. */
  allowedOrgs: ReadonlySet<string>;
  /** Base URL of the renderer service (ClusterIP), without trailing slash. */
  url: string;
  /** Shared secret sent as `Authorization: Bearer`. */
  token: string;
  /**
   * Effective renderer version deployed (exactly the `X-Renderer-Version` the
   * service returns, e.g. `pdf-renderer/1.0.0+gotenberg/8.37.0`). Part of the
   * document fingerprint: changing it invalidates reuse on purpose.
   *
   * A response whose `X-Renderer-Version` differs is DISCARDED (PDF_UNAVAILABLE,
   * retryable), never published. Rollout order for a new renderer version:
   *   1. roll out the renderer completely (every replica serves the new version);
   *   2. then set the engine's PDF_RENDERER_VERSION to it and roll out the engine.
   * Between 1 and 2 every render fails retryably (old value ≠ served), so keep that
   * window short or pause the flag; never do 2 before 1.
   */
  rendererVersion: string;
  /** Concurrent renders per organization. */
  orgConcurrency: number;
  /** Concurrent renders across the whole fleet (≈ measured renderer capacity). */
  globalConcurrency: number;
  /** Bounded wait for an admission slot or a document lock. */
  admissionWaitMs: number;
  /** Lease TTL for admission slots and document locks; renewed every TTL/3. */
  leaseTtlMs: number;
}

const truthy = (value: string | undefined) => ["true", "1", "yes", "on"].includes(String(value ?? "").trim().toLowerCase());

function positiveInt(value: string | undefined, fallback: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, max);
}

export function parseAllowedOrgs(raw: string | undefined): Set<string> {
  return new Set(
    String(raw ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0),
  );
}

export function loadPdfRendererConfig(
  env: Record<string, string | undefined> = process.env,
): PdfRendererConfig {
  return {
    enabled: truthy(env.PDF_RENDER_ENABLED),
    allowedOrgs: parseAllowedOrgs(env.PDF_RENDER_ALLOWED_ORGS),
    url: String(env.PDF_RENDERER_URL ?? "").trim().replace(/\/+$/, ""),
    token: String(env.PDF_RENDERER_TOKEN ?? "").trim(),
    rendererVersion: String(env.PDF_RENDERER_VERSION ?? "").trim(),
    orgConcurrency: positiveInt(env.PDF_RENDER_ORG_CONCURRENCY, 2, 64),
    globalConcurrency: positiveInt(env.PDF_RENDER_GLOBAL_CONCURRENCY, 8, 1024),
    admissionWaitMs: positiveInt(env.PDF_RENDER_ADMISSION_WAIT_MS, 5_000, 20_000),
    leaseTtlMs: positiveInt(env.PDF_RENDER_LEASE_TTL_MS, 15_000, 120_000),
  };
}

export const ALL_ORGS = "*";

/**
 * True when `organizationId` may render. `*` opens it to every organization, but
 * an empty organization id (no verified tenant) is never allowed.
 */
export function isOrgAllowed(config: Pick<PdfRendererConfig, "allowedOrgs">, organizationId: string): boolean {
  if (!organizationId) return false;
  return config.allowedOrgs.has(ALL_ORGS) || config.allowedOrgs.has(organizationId);
}

/** True when the renderer endpoint is configured well enough to be called. */
export function isRendererConfigured(config: PdfRendererConfig): boolean {
  if (!config.url || !config.token || !config.rendererVersion) return false;
  try {
    const parsed = new URL(config.url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}
