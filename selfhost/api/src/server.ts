/**
 * DYPAI self-host admin API — how the owner's AI (MCP) and `./dypai` edit apps.
 *
 * One bearer token (`./dypai token`; live copy in dypai_registry, seeded
 * from DYPAI_ADMIN_TOKEN in .env, see panel/auth.ts) for everything, or the
 * owner's panel session (cookie + CSRF header) from the web panel served at
 * / (panel/routes.ts). Reached through Caddy at https://admin.<domain> only;
 * never expose it over plain http on a public network.
 *
 *   GET  /v1/apps                     list
 *   GET  /v1/apps/:app/pull           tar.gz of the latest version
 *   POST /v1/apps/:app/push           tar.gz body → compile, migrate, publish, new version
 *   GET  /v1/apps/:app/versions
 *   POST /v1/apps/:app/restore        {n}
 *   POST /v1/apps/:app/migrate
 *   POST /v1/apps/:app/deploy         {rollback?}
 *   POST /v1/apps/:app/sql            {query, confirm?}
 *   POST /v1/apps/:app/test           {endpoint, method?, body?, as?, debug?}
 *   GET  /v1/apps/:app/logs?limit=
 *   GET  /v1/apps/:app/schedules      crons + bots (src/schedules.ts)
 *   POST /v1/apps/:app/schedules      {on, name? | all?}
 *   GET|POST|DELETE /v1/apps/:app/origins   webs hosted elsewhere (src/origins.ts)
 *
 *   Keys of the app's services and its secrets (values go in, never out):
 *   GET    /v1/apps/:app/credentials           names + types
 *   GET    /v1/apps/:app/credentials/types     what can be saved (engine CREDENTIAL_REGISTRY)
 *   POST   /v1/apps/:app/credentials           {name, type, data:{field: value}} create or update
 *   DELETE /v1/apps/:app/credentials?name=
 *   GET    /v1/apps/:app/secrets               names
 *   POST   /v1/apps/:app/secrets               {name, value} create or update
 *   DELETE /v1/apps/:app/secrets?name=
 *   GET    /v1/apps/:app/auth                  social sign-in providers
 *   POST   /v1/apps/:app/auth/:provider        {client_id, client_secret, enabled?}
 *
 *   Own domains of the app (src/domains.ts):
 *   GET    /v1/apps/:app/domains
 *   POST   /v1/apps/:app/domains               {domain, main?, www?} → pending + first DNS check
 *   POST   /v1/apps/:app/domains/check         {domain?}
 *   DELETE /v1/apps/:app/domains?domain=
 */
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appDb, env, getApp, listApps, publicUrl, registry, HttpError, withAppLock, type App } from "./box";
import { compileAsApp } from "./untrusted";
import { applyMigrations } from "./migrate";
import { publish } from "./publish";
import { deploy, rollback } from "./deploy";
import { executeSql, testEndpoint, logs } from "./ops";
import { importStatus, startImport } from "./importcloud";
import { agentsMd, scaffoldFromLive } from "./scaffold";
import {
  credentialTypes, deleteCredential, deleteSecret, listAuthProviders, listCredentials, listSecrets,
  saveAuthProvider, saveCredential, saveSecret,
} from "./credentials";
import { listSchedules, setSchedules } from "./schedules";
import { addOrigin, listOrigins, removeOrigin } from "./origins";
import { addDomain, checkDomains, ensureDomainsTable, listDomains, removeDomain, startDomainRechecks } from "./domains";
import { bearerAuthorized, ensurePanelTables } from "./panel/auth";
import { clientIp, panelApi, SECURITY_HEADERS, serveStatic, sessionAllows } from "./panel/routes";
import { cleanupTemp, ensureVersionsTable, listVersions, loadVersion, MAX_UPLOAD_BYTES, saveVersion, tarDir, untarToTemp } from "./versions";

if (env("DYPAI_ADMIN_TOKEN").length < 32) {
  console.error("DYPAI_ADMIN_TOKEN missing or too short: run ./dypai up");
  process.exit(1);
}

const json = (data: unknown, status = 200) => Response.json(data, { status });

async function newTemp(): Promise<string> {
  const work = await mkdtemp(join(tmpdir(), "dypai-ws-"));
  return join(work, "app");
}

/** compile → migrations → publish → version. Compile errors change nothing. */
async function pushFolder(app: App, dir: string, message: string, migrate: boolean) {
  const creds = await appDb(app.db_name)`SELECT id::text, name FROM system.credentials`;
  // The flow compiler executes the app's *.flow.ts: never in this process (untrusted.ts).
  const compiled = await compileAsApp(app.slug, dir, Object.fromEntries(creds.map((c: any) => [c.name, c.id])));
  const warnings = compiled.diagnostics.filter((d) => d.severity !== "error");
  if (!compiled.ok) {
    throw new HttpError(422, "the app did not compile: nothing was changed", { diagnostics: compiled.diagnostics });
  }
  let migrations = null;
  if (migrate) {
    migrations = await applyMigrations(app, dir);
    if (migrations.error) {
      throw new HttpError(422, `migration ${migrations.error.name} failed: endpoints were not changed`, { migrations });
    }
  }
  const endpoints = await publish(app, compiled.rows);
  const version = await saveVersion(app, await tarDir(dir), message, compiled.rows.length);
  return { version: version.n, endpoints, migrations, warnings, api: publicUrl(`api.${app.domain}`) };
}

/** Latest version as a folder on disk; the first time, built from the live app (version 1). */
async function latestFolder(app: App): Promise<{ dir: string; n: number }> {
  const v = await loadVersion(app.slug);
  if (v) return { dir: await untarToTemp(v.tgz), n: v.n };
  const dir = await newTemp();
  const count = await scaffoldFromLive(app, dir);
  const saved = await saveVersion(app, await tarDir(dir), "initial version (from the live app)", count);
  return { dir, n: saved.n };
}

async function route(req: Request, ip: string): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === "/health") return json({ ok: true });
  if (url.pathname.startsWith("/panel/api/")) return panelApi(req, url, ip);
  if (req.method === "GET") {
    const page = await serveStatic(url.pathname);
    if (page) return page;
  }
  if (url.pathname === "/dypai-mcp.ts" && req.method === "GET") {
    // The MCP client is not secret: one file the owner downloads to their computer.
    return new Response(await readFile(env("MCP_FILE", "/opt/dypai-mcp/dypai-mcp.ts")), { headers: { "content-type": "text/plain; charset=utf-8" } });
  }
  if (!url.pathname.startsWith("/v1/")) return json({ error: "not found" }, 404);
  // The bearer token (MCP, ./dypai) or, without an Authorization header, the panel's session.
  if (req.headers.has("authorization")) {
    if (!(await bearerAuthorized(req))) {
      await Bun.sleep(300);
      return json({ error: "missing or wrong admin token (./dypai token)" }, 401);
    }
  } else {
    const s = await sessionAllows(req);
    if (s === "csrf") return json({ error: "La página ha caducado. Recárgala y vuelve a intentarlo." }, 403);
    if (s === "none") {
      await Bun.sleep(300);
      return json({ error: "missing or wrong admin token (./dypai token)" }, 401);
    }
  }
  if (url.pathname === "/v1/apps" && req.method === "GET") {
    const apps = await listApps();
    const own = await registry`SELECT host, app, status FROM selfhost_domains WHERE redirect_to IS NULL ORDER BY host`.catch(() => [] as any[]);
    return json(apps.map((a: any) => ({
      app: a.slug, web: publicUrl(a.domain), api: publicUrl(`api.${a.domain}`), project_id: a.project_id,
      own_domains: own.filter((d: any) => d.app === a.slug).map((d: any) => ({ url: publicUrl(d.host), status: d.status })),
    })));
  }
  if (url.pathname === "/v1/import-cloud" && req.method === "POST") {
    return json(startImport(await req.json().catch(() => ({}))), 202);
  }
  const imp = url.pathname.match(/^\/v1\/import-cloud\/([0-9a-f-]{36})$/);
  if (imp && req.method === "GET") return json(importStatus(imp[1]));
  const m = url.pathname.match(/^\/v1\/apps\/([a-z0-9-]{1,40})\/([a-z]+)(?:\/([a-z]+))?$/);
  if (!m) return json({ error: "not found" }, 404);
  const [, slug, action, sub] = m;
  const app = await getApp(slug);
  const body = async () => (req.headers.get("content-type")?.includes("json") ? await req.json().catch(() => ({})) : {});
  const key = `${req.method} ${action}${sub ? `/${sub}` : ""}`;
  const nameParam = () => (url.searchParams.get("name") || "").trim();
  const apiBase = publicUrl(`api.${app.domain}`);

  if (action === "auth" && sub) {
    if (req.method !== "POST") return json({ error: "not found" }, 404);
    return json(await saveAuthProvider(app, sub, await body(), apiBase));
  }

  switch (key) {
    case "GET pull": {
      return withAppLock(slug, async () => {
        const { dir, n } = await latestFolder(app);
        try {
          // Always the box's current guide (apps pushed before an update keep an old copy).
          await writeFile(join(dir, "AGENTS.md"), await agentsMd(app));
          return new Response(await tarDir(dir), { headers: { "content-type": "application/gzip", "x-dypai-version": String(n) } });
        } finally { await cleanupTemp(dir); }
      });
    }
    case "POST push": {
      const len = Number(req.headers.get("content-length") || 0);
      if (len > MAX_UPLOAD_BYTES) throw new HttpError(413, "upload too large");
      const tgz = Buffer.from(await req.arrayBuffer());
      const message = (url.searchParams.get("message") || "push").slice(0, 500);
      const migrate = url.searchParams.get("migrate") !== "0";
      return withAppLock(slug, async () => {
        const dir = await untarToTemp(tgz);
        try { return json(await pushFolder(app, dir, message, migrate)); } finally { await cleanupTemp(dir); }
      });
    }
    case "GET versions":
      return json(await listVersions(slug));
    case "POST restore": {
      const n = Number((await body()).n);
      if (!Number.isInteger(n) || n < 1) throw new HttpError(400, "n (version number) is required");
      return withAppLock(slug, async () => {
        const v = (await loadVersion(slug, n))!;
        const dir = await untarToTemp(v.tgz);
        try { return json({ restored: n, ...(await pushFolder(app, dir, `restore of version ${n}`, false)) }); } finally { await cleanupTemp(dir); }
      });
    }
    case "POST migrate":
      return withAppLock(slug, async () => {
        const { dir, n } = await latestFolder(app);
        try {
          const r = await applyMigrations(app, dir);
          return json({ version: n, ...r }, r.error ? 422 : 200);
        } finally { await cleanupTemp(dir); }
      });
    case "POST deploy": {
      const b = await body();
      return withAppLock(slug, async () => {
        if (b.rollback) return json(await rollback(app));
        const { dir, n } = await latestFolder(app);
        try { return json({ version: n, ...(await deploy(app, dir)) }); } finally { await cleanupTemp(dir); }
      });
    }
    case "POST sql": {
      const b = await body();
      return json(await executeSql(app, String(b.query || ""), b.confirm === true));
    }
    case "POST test": {
      const b = await body();
      if (!b.endpoint) throw new HttpError(400, "endpoint is required");
      return json(await testEndpoint(app, { endpoint: String(b.endpoint), method: b.method, body: b.body, as: b.as === "public" ? "public" : "admin", debug: b.debug === true }));
    }
    case "GET credentials":
      return json(await listCredentials(app));
    case "GET credentials/types":
      return json(await credentialTypes(app));
    case "POST credentials":
      return json(await saveCredential(app, await body()));
    case "DELETE credentials":
      return json(await deleteCredential(app, nameParam()));
    case "GET secrets":
      return json(await listSecrets(app));
    case "POST secrets":
      return json(await saveSecret(app, await body()));
    case "DELETE secrets":
      return json(await deleteSecret(app, nameParam()));
    case "GET auth":
      return json(await listAuthProviders(app, apiBase));
    case "GET domains":
      return json(await listDomains(app));
    case "POST domains":
      return json(await addDomain(app, await body()));
    case "POST domains/check": {
      const b = await body();
      return json(await checkDomains(app, { domain: b.domain ? String(b.domain) : undefined }));
    }
    case "DELETE domains":
      return json(await removeDomain(app, String(url.searchParams.get("domain") || "")));
    case "GET origins":
      return json(await listOrigins(app));
    case "POST origins":
      return json(await addOrigin(app, await body()));
    case "DELETE origins":
      return json(await removeOrigin(app, String(url.searchParams.get("origin") || "")));
    case "GET schedules":
      return json(await listSchedules(app));
    case "POST schedules":
      return json(await withAppLock(slug, async () => setSchedules(app, await body())));
    case "GET logs":
      return json(await logs(app, Math.min(100, Number(url.searchParams.get("limit") || 20))));
  }
  return json({ error: "not found" }, 404);
}

await ensureVersionsTable();
await ensurePanelTables();
await ensureDomainsTable();
// The execution history (logs) is kept 14 days: the engine writes to it, nobody else prunes it.
const pruneHistory = () => registry`DELETE FROM engine_executions WHERE time < now() - interval '14 days'`
  .then(() => registry`DELETE FROM engine_logs WHERE time < now() - interval '14 days'`).catch(() => {});
pruneHistory();
setInterval(pruneHistory, 6 * 3600 * 1000);
startDomainRechecks();
const server = Bun.serve({
  port: Number(env("PORT", "8080")),
  maxRequestBodySize: MAX_UPLOAD_BYTES + 1024 * 1024,
  idleTimeout: 255,
  async fetch(req, srv) {
    let res: Response;
    try {
      res = await route(req, clientIp(req, srv.requestIP(req)?.address || "?"));
    } catch (e: any) {
      if (e instanceof HttpError) res = json({ error: e.message, ...e.extra }, e.status);
      else {
        console.error(e);
        res = json({ error: e?.message || String(e) }, 500);
      }
    }
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
    return res;
  },
});
console.log(`dypai admin api on :${server.port}`);
