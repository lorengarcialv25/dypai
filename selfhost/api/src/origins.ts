/**
 * Webs of an app hosted outside this server (admin/lib/web-origins.ts):
 * `./dypai web-origin`, MCP tools list/add/remove_web_origin.
 *
 *   GET    /v1/apps/:app/origins
 *   POST   /v1/apps/:app/origins            {origin}
 *   DELETE /v1/apps/:app/origins?origin=
 *
 * After a change: the Caddyfile (Caddy watches it), the origins the engine
 * trusts for sign-in (project_domains) and the engine's cached config.
 */
import { engineFetch, env, HttpError, publicUrl, registry, withAppLock, type App } from "./box";

const ADMIN_LIB = env("SELFHOST_ADMIN_DIR", "/opt/dypai-api/selfhost-admin");
const ROOT = env("DYPAI_SELFHOST_ROOT", "/selfhost");
type Lib = typeof import("../../admin/lib/web-origins");
let libPromise: Promise<Lib> | null = null;
const lib = (): Promise<Lib> => (libPromise ??= import(`${ADMIN_LIB}/lib/web-origins.ts`));

export async function listOrigins(app: App) {
  const l = await lib();
  await l.ensureOriginsTable(registry);
  const origins = (await l.webOrigins(registry)).get(app.slug) || [];
  return { app: app.slug, web: publicUrl(app.domain), origins };
}

async function apply(app: App) {
  const { renderCaddyfile } = await import(`${ADMIN_LIB}/lib/caddyfile.ts`);
  await withAppLock("__domains__", () => renderCaddyfile(registry as any, ROOT));
  await engineFetch(app, "/internal/config/invalidate", { body: { project_id: app.project_id }, timeoutMs: 10_000 }).catch(() => {});
  await engineFetch(app, "/api/v0/admin/auth/invalidate", { method: "POST", body: {}, timeoutMs: 10_000 }).catch(() => {});
}

export async function addOrigin(app: App, b: any) {
  const l = await lib();
  let origin: string;
  try { origin = l.normalizeOrigin(b?.origin); } catch (e) { if (e instanceof l.OriginInputError) throw new HttpError(400, e.message); throw e; }
  if (origin === publicUrl(app.domain)) throw new HttpError(400, `${origin} is already the app's web on this server`);
  await l.ensureOriginsTable(registry);
  await registry.begin(async (tx) => {
    await tx`INSERT INTO selfhost_web_origins (app, origin) VALUES (${app.slug}, ${origin}) ON CONFLICT DO NOTHING`;
    await tx`INSERT INTO project_domains (project_id, domain, status) VALUES (${app.project_id}::uuid, ${origin}, 'active')
             ON CONFLICT (project_id, domain) DO UPDATE SET status = 'active'`;
  });
  await apply(app);
  return { ...(await listOrigins(app)), added: origin };
}

export async function removeOrigin(app: App, raw: string) {
  const l = await lib();
  let origin: string;
  try { origin = l.normalizeOrigin(raw); } catch (e) { if (e instanceof l.OriginInputError) throw new HttpError(400, e.message); throw e; }
  await l.ensureOriginsTable(registry);
  const gone = await registry.begin(async (tx) => {
    const r = await tx`DELETE FROM selfhost_web_origins WHERE app = ${app.slug} AND origin = ${origin} RETURNING origin`;
    await tx`DELETE FROM project_domains WHERE project_id = ${app.project_id}::uuid AND domain = ${origin}`;
    return r.length;
  });
  if (!gone) throw new HttpError(404, `${origin} is not allowed for ${app.slug}`);
  await apply(app);
  return { ...(await listOrigins(app)), removed: origin };
}
