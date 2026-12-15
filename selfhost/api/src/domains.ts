/**
 * Own domains of an app: «Conectar tu dominio» in the panel, the MCP tools
 * add_domain / check_domain / remove_domain / list_domains and
 * `./dypai domain`.
 *
 *   GET    /v1/apps/:app/domains              hosts, their state, the records to create
 *   POST   /v1/apps/:app/domains              {domain, main?: "www"|"apex", www?: false} → pending + first check
 *   POST   /v1/apps/:app/domains/check        {domain?} → asks the public DNS; activates what points here
 *   DELETE /v1/apps/:app/domains?domain=      removes the host and its www/no-www pair
 *
 * A host is `pending` until the PUBLIC DNS (admin/lib/domains-core.ts) points
 * it at this server; only then it goes into the Caddyfile, so Caddy never asks
 * a certificate authority for a name that does not point here (a failed
 * challenge counts against the rate limits). Pending hosts are checked again
 * in the background (startDomainRechecks). Activating a host also: trusts it
 * for the app's auth redirects (project_domains → engine trustedOrigins),
 * sends the app's emails to it (auth_redirect_url) and evicts the engine's
 * cached config, so CORS and sign-in work from the new address at once.
 */
import tls from "node:tls";
import { appDb, engineFetch, env, getApp, HttpError, publicUrl, registry, withAppLock, type App } from "./box";

const ADMIN_LIB = env("SELFHOST_ADMIN_DIR", "/opt/dypai-api/selfhost-admin");
const ROOT = env("DYPAI_SELFHOST_ROOT", "/selfhost");
const LOCK = "__domains__";

type Core = typeof import("../../admin/lib/domains-core");
let corePromise: Promise<Core> | null = null;
/** The admin tool's folder is mounted into this image (docker-compose.yml): one copy of the DNS logic. */
const core = (): Promise<Core> => (corePromise ??= import(`${ADMIN_LIB}/lib/domains-core.ts`));

let tableReady = false;
/** On the very first `./dypai up` this service starts before the registry schema exists: retried by the re-check loop. */
export async function ensureDomainsTable() {
  if (tableReady) return;
  try {
    await createTable();
    tableReady = true;
  } catch (e: any) {
    console.error(`domains: table not ready yet (${e?.message || e}); retrying later`);
  }
}
async function createTable() {
  await registry`
    CREATE TABLE IF NOT EXISTS selfhost_domains (
      host         TEXT PRIMARY KEY CHECK (host ~ '^[a-z0-9][a-z0-9.-]{1,252}$'),
      app          TEXT NOT NULL REFERENCES selfhost_apps(slug) ON DELETE CASCADE ON UPDATE CASCADE,
      redirect_to  TEXT,
      status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active')),
      last_check   JSONB,
      checked_at   TIMESTAMPTZ,
      activated_at TIMESTAMPTZ,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
    )`;
}

// ─── This server's public address ────────────────────────────────────────────

let detected: { v4: string; at: number } | null = null;
/** PUBLIC_IP / PUBLIC_IPV6 from .env; without PUBLIC_IP, asked once an hour to api.ipify.org (what ./dypai doctor does). */
export async function serverAddress(): Promise<{ v4: string; v6: string }> {
  const v6 = env("PUBLIC_IPV6");
  const fixed = env("PUBLIC_IP");
  if (fixed) return { v4: fixed, v6 };
  if (detected && Date.now() - detected.at < 3600_000) return { v4: detected.v4, v6 };
  let v4 = "";
  if (env("BASE_DOMAIN", "localhost") !== "localhost") {
    try {
      const r = await fetch("https://api.ipify.org", { signal: AbortSignal.timeout(5000) });
      const t = (await r.text()).trim();
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(t)) v4 = t;
    } catch {}
  }
  detected = { v4, at: Date.now() };
  return { v4, v6 };
}

// ─── Reading ─────────────────────────────────────────────────────────────────

interface Row { host: string; app: string; redirect_to: string | null; status: string; last_check: any; checked_at: Date | null; activated_at: Date | null }

async function rowsOf(slug: string): Promise<Row[]> {
  return (await registry`
    SELECT host, app, redirect_to, status, last_check, checked_at, activated_at
    FROM selfhost_domains WHERE app = ${slug}
    ORDER BY coalesce(redirect_to, host), redirect_to NULLS FIRST, host`) as any;
}

export async function listDomains(app: App) {
  const c = await core();
  const server = await serverAddress();
  const rows = await rowsOf(app.slug);
  return {
    app: app.slug,
    web: publicUrl(app.domain),
    server: { ipv4: server.v4 || null, ipv6: server.v6 || null },
    domains: rows.map((r) => {
      const { zone, name } = c.recordName(r.host);
      return {
        host: r.host,
        main: !r.redirect_to,
        redirects_to: r.redirect_to,
        status: r.status,
        url: publicUrl(r.host),
        zone,
        record: { type: "A", name, value: server.v4 || "(la IP de tu servidor)" },
        last_check: r.last_check,
        checked_at: r.checked_at,
        activated_at: r.activated_at,
      };
    }),
    note: "Create only the A records listed (name @ = the domain itself). Do not touch MX records (email). Remove any other A, AAAA or CNAME record of the same names.",
  };
}

// ─── Adding ──────────────────────────────────────────────────────────────────

async function assertFree(host: string, slug: string) {
  const base = env("BASE_DOMAIN", "localhost");
  if (host.endsWith(`.${base}`)) {
    throw new HttpError(400, `${host} ya es una dirección de tu servidor (las apps usan <app>.${base} solas). Escribe el dominio que compraste para esta app.`);
  }
  const [app] = await registry`
    SELECT slug FROM selfhost_apps WHERE domain = ${host} OR 'api.' || domain = ${host}`;
  if (app) throw new HttpError(409, `${host} ya es la dirección de la app «${app.slug}».`);
  const [own] = await registry`SELECT app FROM selfhost_domains WHERE host = ${host}`;
  if (own && own.app !== slug) throw new HttpError(409, `${host} ya está conectado a la app «${own.app}». Quítalo allí primero.`);
}

export async function addDomain(app: App, body: any) {
  const c = await core();
  let plan: { host: string; redirect_to: string | null }[];
  try {
    plan = c.planHosts(body?.domain, { main: body?.main, www: body?.www === false ? false : undefined });
  } catch (e: any) {
    if (e instanceof c.DomainInputError) throw new HttpError(400, e.message);
    throw e;
  }
  await withAppLock(LOCK, async () => {
    for (const p of plan) await assertFree(p.host, app.slug);
    await registry.begin(async (tx) => {
      for (const p of plan) {
        await tx`
          INSERT INTO selfhost_domains (host, app, redirect_to) VALUES (${p.host}, ${app.slug}, ${p.redirect_to})
          ON CONFLICT (host) DO UPDATE SET redirect_to = EXCLUDED.redirect_to`;
      }
    });
  });
  const check = await checkDomains(app, { hosts: plan.map((p) => p.host) });
  return { added: plan.map((p) => p.host), main: plan[0].host, ...check };
}

// ─── Checking and activating ─────────────────────────────────────────────────

/** Asks the public DNS for the app's hosts (all, or `hosts`); activates the ones that point here. */
export async function checkDomains(app: App, opts: { hosts?: string[]; domain?: string } = {}) {
  const c = await core();
  const server = await serverAddress();
  let rows = await rowsOf(app.slug);
  if (opts.domain) {
    let host: string;
    try { host = c.normalizeDomain(opts.domain); } catch (e: any) { throw new HttpError(400, e.message); }
    const sib = c.wwwSibling(host);
    rows = rows.filter((r) => r.host === host || r.host === sib);
    if (!rows.length) throw new HttpError(404, `${host} no está conectado a la app «${app.slug}». Añádelo primero.`);
  } else if (opts.hosts) {
    rows = rows.filter((r) => opts.hosts!.includes(r.host));
  }
  const checks = await Promise.all(rows.map((r) => c.checkHost(r.host, server)));
  const activated: string[] = [];
  for (const [i, r] of rows.entries()) {
    const ch = checks[i];
    const ok = ch.verdict === "ok" && !!server.v4;
    await registry`
      UPDATE selfhost_domains SET last_check = ${registry.json(ch as any)}, checked_at = now(),
        status = CASE WHEN ${ok} THEN 'active' ELSE status END,
        activated_at = CASE WHEN ${ok} AND status <> 'active' THEN now() ELSE activated_at END
      WHERE host = ${r.host}`;
    if (ok && r.status !== "active") activated.push(r.host);
  }
  if (activated.length) await applyDomains(app);
  const https: Record<string, boolean | null> = {};
  if (env("PUBLIC_SCHEME", "http") === "https") {
    await Promise.all(rows.map(async (r, i) => {
      if (checks[i].verdict === "ok") https[r.host] = await certReady(r.host, activated.includes(r.host) ? 45 : 3);
    }));
  }
  const listing = await listDomains(app);
  return {
    ...listing,
    checks: checks.map((ch) => ({
      host: ch.host, verdict: ch.verdict, message: ch.message, now: ch.now, remove: ch.remove, from_dypai_cloud: ch.cloud,
      https_ready: https[ch.host] ?? null,
    })),
    activated,
    ...(server.v4 ? {} : { warning: "No se sabe la IP pública de este servidor: pon PUBLIC_IP=<la IP> en .env y vuelve a lanzar ./dypai up." }),
  };
}

/**
 * After a change: the Caddyfile (Caddy watches it), the origins the engine
 * trusts for auth, where the app's emails link to, and the engine's caches.
 */
async function applyDomains(app: App) {
  const c = await core();
  const { renderCaddyfile } = await import(`${ADMIN_LIB}/lib/caddyfile.ts`);
  await withAppLock(LOCK, () => renderCaddyfile(registry as any, ROOT));
  const active = await registry`
    SELECT host, redirect_to FROM selfhost_domains WHERE app = ${app.slug} AND status = 'active' ORDER BY host`;
  await registry.begin(async (tx) => {
    await tx`
      DELETE FROM project_domains WHERE project_id = ${app.project_id}::uuid
        AND domain <> ${app.domain} AND domain <> ${`api.${app.domain}`}`;
    for (const d of active) {
      await tx`
        INSERT INTO project_domains (project_id, domain, status)
        VALUES (${app.project_id}::uuid, ${c.trustedDomainValue(d.host, publicUrl)}, 'active')
        ON CONFLICT (project_id, domain) DO UPDATE SET status = 'active'`;
    }
    // Its webs hosted elsewhere (./dypai web-origin) stay trusted.
    const outside = await tx.savepoint((sp) => sp`SELECT origin FROM selfhost_web_origins WHERE app = ${app.slug}`).catch(() => [] as any[]);
    for (const o of outside) {
      await tx`INSERT INTO project_domains (project_id, domain, status) VALUES (${app.project_id}::uuid, ${o.origin}, 'active')
               ON CONFLICT (project_id, domain) DO UPDATE SET status = 'active'`;
    }
  });
  // Emails (confirm sign-up, reset password) link to the main own domain once it works.
  const main = active.find((d: any) => !d.redirect_to);
  const target = publicUrl(main ? main.host : app.domain);
  await appDb(app.db_name)`UPDATE system.auth_config SET auth_redirect_url = ${target} WHERE id = 'default'`.catch(() => {});
  await engineFetch(app, "/internal/config/invalidate", { body: { project_id: app.project_id }, timeoutMs: 10_000 }).catch(() => {});
  await engineFetch(app, "/api/v0/admin/auth/invalidate", { method: "POST", body: {}, timeoutMs: 10_000 }).catch(() => {});
}

/** Has Caddy got a certificate for `host` yet? Asked to Caddy itself, with the name. */
function certReady(host: string, seconds: number): Promise<boolean> {
  const port = Number(env("HTTPS_PORT", "443"));
  const once = () => new Promise<boolean>((resolve) => {
    const s = tls.connect({ host: env("CADDY_HOST", "caddy"), port, servername: host, rejectUnauthorized: false, timeout: 4000 }, () => {
      const cert = s.getPeerCertificate();
      const names = String(cert?.subjectaltname || "").split(",").map((x) => x.trim().replace(/^DNS:/, ""));
      s.end();
      resolve(names.includes(host));
    });
    s.on("error", () => resolve(false));
    s.on("timeout", () => { s.destroy(); resolve(false); });
  });
  return (async () => {
    const until = Date.now() + seconds * 1000;
    for (;;) {
      if (await once()) return true;
      if (Date.now() > until) return false;
      await Bun.sleep(1500);
    }
  })();
}

// ─── Removing ────────────────────────────────────────────────────────────────

export async function removeDomain(app: App, domain: string) {
  const c = await core();
  let host: string;
  try { host = c.normalizeDomain(domain); } catch (e: any) { throw new HttpError(400, e.message); }
  const sib = c.wwwSibling(host);
  const gone = await withAppLock(LOCK, async () => registry`
    DELETE FROM selfhost_domains WHERE app = ${app.slug} AND host IN ${registry([host, sib || host])} RETURNING host`);
  if (!gone.length) throw new HttpError(404, `${host} no está conectado a la app «${app.slug}».`);
  await applyDomains(app);
  return { removed: gone.map((g: any) => g.host), web: publicUrl(app.domain), note: `La app sigue en ${publicUrl(app.domain)}.` };
}

// ─── Background re-check of pending hosts ────────────────────────────────────

/**
 * Pending hosts are asked again every DOMAIN_RECHECK_SECONDS (default 300)
 * during their first two days, then once an hour: a domain activates by
 * itself when its DNS change spreads, without anyone pressing «Comprobar».
 */
export function startDomainRechecks() {
  const every = Math.max(5, Number(env("DOMAIN_RECHECK_SECONDS", "300")) || 300);
  const tick = async () => {
    try {
      await ensureDomainsTable();
      if (!tableReady) return;
      const due = await registry`
        SELECT DISTINCT app FROM selfhost_domains
        WHERE status = 'pending' AND (
          checked_at IS NULL
          OR (created_at > now() - interval '2 days' AND checked_at < now() - make_interval(secs => ${every - 1}))
          OR checked_at < now() - interval '1 hour')`;
      for (const { app } of due) {
        const r = await checkDomains(await getApp(app), { hosts: undefined }).catch((e) => { console.error(`domains: ${app}: ${e?.message || e}`); return null; });
        if (r?.activated.length) console.log(`domains: ${app}: now live on ${r.activated.join(", ")}`);
      }
    } catch (e: any) {
      console.error(`domains: recheck: ${e?.message || e}`);
    }
  };
  setInterval(tick, every * 1000);
}
