/**
 * Webs of an app hosted somewhere else (Vercel, Netlify, Hostinger…), allowed
 * to call the app's API with the visitor's session: `./dypai web-origin`, the
 * MCP tools *_web_origin and the admin API (api/src/origins.ts).
 *
 * The SDK calls the API with `credentials: "include"`. Caddy removes
 * Access-Control-Allow-Credentials for every origin that is not the app's own
 * web (admin/lib/caddyfile.ts, @foreign_origin), so the browser refuses those
 * answers. An origin listed here is the app's web too: Caddy lets the header
 * through and the engine trusts it for sign-in (project_domains). Only exact
 * origins (scheme + host + port), https only (http only for localhost).
 */

type Sql = any;

export class OriginInputError extends Error {}

/** "https://Mi-Web.com/" → "https://mi-web.com". Throws OriginInputError with a plain reason. */
export function normalizeOrigin(input: unknown): string {
  const raw = String(input ?? "").trim();
  if (!raw) throw new OriginInputError("give the web address, e.g. https://mitienda.com");
  let u: URL;
  try { u = new URL(raw.includes("://") ? raw : `https://${raw}`); } catch { throw new OriginInputError(`'${raw}' is not a web address`); }
  const local = u.hostname === "localhost" || u.hostname.endsWith(".localhost") || u.hostname === "127.0.0.1";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw new OriginInputError("only https:// addresses (http:// only for localhost)");
  if (u.username || u.password || u.search || u.hash || (u.pathname && u.pathname !== "/")) {
    throw new OriginInputError("only the address of the web, without a path: e.g. https://mitienda.com");
  }
  if (!/^[a-z0-9.-]+$/.test(u.hostname) || u.hostname.includes("..") || !u.hostname.includes(".") && !local) {
    throw new OriginInputError(`'${u.hostname}' is not a valid domain`);
  }
  return u.origin;
}

export async function ensureOriginsTable(registry: Sql) {
  await registry`
    CREATE TABLE IF NOT EXISTS selfhost_web_origins (
      app        TEXT NOT NULL REFERENCES selfhost_apps(slug) ON DELETE CASCADE ON UPDATE CASCADE,
      origin     TEXT NOT NULL CHECK (origin ~ '^https?://[a-z0-9.-]+(:[0-9]+)?$'),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (app, origin)
    )`;
}

/** Origins allowed for one app, or for all (slug → origins). */
export async function webOrigins(registry: Sql): Promise<Map<string, string[]>> {
  const rows = await registry`SELECT app, origin FROM selfhost_web_origins ORDER BY app, origin`.catch(() => [] as any[]);
  const out = new Map<string, string[]>();
  for (const r of rows) out.set(r.app, [...(out.get(r.app) || []), r.origin]);
  return out;
}
