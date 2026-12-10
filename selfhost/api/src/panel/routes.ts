/**
 * The owner's web panel at admin.<domain>/ (selfhost/panel-ui: React + Vite,
 * built into the api image and served from PANEL_DIR). Its own endpoints live
 * under /panel/api/; every other action reuses /v1 with the session cookie +
 * CSRF header (server.ts).
 *
 *   POST /panel/api/login         {user, password} → cookie + {csrf}
 *   POST /panel/api/logout
 *   GET  /panel/api/session       {user, csrf} | 401
 *   GET  /panel/api/apps          apps with status, sizes, last version
 *   POST /panel/api/apps          {name} → create an app
 *   GET  /panel/api/connect       admin URL, MCP download URL and the token
 *   POST /panel/api/token/rotate  new token (the old one stops working)
 *   GET  /panel/api/data/<app>/{tables,rows,export}   read-only data (data.ts)
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ListObjectsV2Command } from "@aws-sdk/client-s3";
import { env, engineFetch, getApp, HttpError, publicUrl, registry, s3, type App } from "../box";
import { dataApi } from "./data";
import {
  adminToken, checkLogin, createSession, csrfOk, endSession, getSession, lockedFor, panelUser,
  recordFailure, recordSuccess, rotateAdminToken, sameOrigin, sessionCookie, type Session,
} from "./auth";

const STATIC_DIR = env("PANEL_DIR", join(import.meta.dir, "..", "..", "panel"));
const ADMIN_LIB = env("SELFHOST_ADMIN_DIR", "/opt/dypai-api/selfhost-admin");
const ROOT = env("DYPAI_SELFHOST_ROOT", "/selfhost");

// The panel is a Vite build (selfhost/panel-ui → dist/, copied here by
// api/Dockerfile): index.html, hashed files under /assets/ and two images.
// Screens live at real paths (/apps, /dominio/tienda…): those get index.html.
const SCREEN_RE = /^\/(apps|conectar|servicios|dominio|datos|versiones|mudanza|ayuda)(\/[^/]+)*\/?$/;
const ASSET_RE = /^\/assets\/[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*\.(js|css|woff2|svg|png)$/;
const FILES = new Set(["/favicon-48.png", "/icon-192.png", "/apple-touch-icon.png", "/dypai-logo.svg"]);
const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8",
  woff2: "font/woff2", svg: "image/svg+xml", png: "image/png",
};

/** Headers on every answer of the admin API (Caddy adds HSTS on https). */
export const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
    "font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
};

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(data, { status, headers: { "cache-control": "no-store", ...headers } });

export async function serveStatic(pathname: string): Promise<Response | null> {
  let file: string;
  let cache = "no-cache";
  if (pathname === "/" || SCREEN_RE.test(pathname)) file = "index.html";
  else if (FILES.has(pathname)) file = pathname.slice(1);
  else if (ASSET_RE.test(pathname)) { file = pathname.slice(1); cache = "public, max-age=31536000, immutable"; }
  else return null;
  let body: Buffer;
  try { body = await readFile(join(STATIC_DIR, file)); } catch { return null; }
  const ext = file.split(".").pop()!;
  return new Response(body, { headers: { "content-type": TYPES[ext], "cache-control": cache } });
}

export function clientIp(req: Request, peer: string): string {
  // Caddy sets X-Forwarded-For to the visitor (it ignores what the visitor sent).
  const xff = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim();
  return xff ? `${xff}|${peer}` : peer;
}

/** Every IP together: no more than this many failed logins a minute. */
let globalFailures: number[] = [];
const GLOBAL_PER_MINUTE = 30;

async function login(req: Request, ip: string): Promise<Response> {
  if (!sameOrigin(req) || !(req.headers.get("content-type") || "").includes("application/json")) {
    return json({ error: "Petición no válida." }, 403);
  }
  const now = Date.now();
  globalFailures = globalFailures.filter((t) => now - t < 60_000);
  const wait = Math.max(lockedFor(ip), globalFailures.length >= GLOBAL_PER_MINUTE ? 60 : 0);
  if (wait > 0) {
    return json({ error: `Demasiados intentos. Espera ${wait} segundos y vuelve a probar.`, retry_after: wait }, 429, { "retry-after": String(wait) });
  }
  const b = await req.json().catch(() => ({}));
  const user = typeof b?.user === "string" ? b.user.trim().slice(0, 100) : "";
  const password = typeof b?.password === "string" ? b.password.slice(0, 300) : "";
  if (!(await checkLogin(user, password))) {
    globalFailures.push(now);
    const locked = recordFailure(ip);
    await Bun.sleep(300);
    return json({ error: "Usuario o contraseña incorrectos.", ...(locked ? { retry_after: locked } : {}) }, 401);
  }
  recordSuccess(ip);
  const s = await createSession();
  return json({ user, csrf: s.csrf }, 200, { "set-cookie": sessionCookie(s.cookie, s.maxAge) });
}

// ─── Apps ────────────────────────────────────────────────────────────────────

async function filesBytes(projectId: string): Promise<number | null> {
  try {
    let total = 0;
    for (const Bucket of [env("S3_BUCKET_PRIVATE"), env("S3_BUCKET_PUBLIC")].filter(Boolean)) {
      let token: string | undefined;
      for (let page = 0; page < 20; page++) {
        const r = await s3.send(new ListObjectsV2Command({ Bucket, Prefix: `${projectId}/`, ContinuationToken: token }));
        for (const o of r.Contents || []) total += Number(o.Size || 0);
        if (!r.IsTruncated) break;
        token = r.NextContinuationToken;
      }
    }
    return total;
  } catch { return null; }
}

async function appStatus(app: App): Promise<"ok" | "down"> {
  try {
    const r = await engineFetch(app, "/api/v0/_platform/status", { timeoutMs: 4000 });
    return r.status < 500 ? "ok" : "down";
  } catch { return "down"; }
}

async function listAppsDetailed() {
  const rows = await registry`
    SELECT a.slug, a.domain, a.project_id::text AS project_id, a.db_name, a.created_at,
           pg_database_size(a.db_name) AS db_bytes,
           v.n AS version, v.created_at AS version_at
    FROM selfhost_apps a
    LEFT JOIN LATERAL (SELECT n, created_at FROM selfhost_versions WHERE app = a.slug ORDER BY n DESC LIMIT 1) v ON true
    ORDER BY a.slug`;
  const own = await registry`SELECT host, app FROM selfhost_domains WHERE status = 'active' AND redirect_to IS NULL ORDER BY host`.catch(() => [] as any[]);
  return Promise.all(rows.map(async (a: any) => {
    const app = { slug: a.slug, domain: a.domain, project_id: a.project_id, db_name: a.db_name, jwt_secret: "" } as App;
    const full = await getApp(a.slug).catch(() => app);
    const [status, files] = await Promise.all([appStatus(full), filesBytes(a.project_id)]);
    return {
      app: a.slug, web: publicUrl(a.domain), api: publicUrl(`api.${a.domain}`), status,
      own_webs: own.filter((d: any) => d.app === a.slug).map((d: any) => publicUrl(d.host)),
      db_bytes: Number(a.db_bytes || 0), files_bytes: files,
      version: a.version ?? null, version_at: a.version_at ?? null, created_at: a.created_at,
    };
  }));
}

let creating = false;

/** The admin tool's messages, in plain Spanish for the panel. */
function createError(msg: string): string {
  if (/app name/.test(msg)) return "El nombre debe tener de 3 a 32 caracteres: letras minúsculas, números o guiones, y empezar por una letra.";
  if (/already exists/.test(msg)) return "Ya existe una app con ese nombre. Elige otro.";
  return `No se ha podido crear la app (${msg.slice(0, 200)}).`;
}

async function createAppFromPanel(req: Request): Promise<Response> {
  const b = await req.json().catch(() => ({}));
  const name = typeof b?.name === "string" ? b.name.trim().toLowerCase() : "";
  if (creating) return json({ error: "Ya se está creando otra app. Espera unos segundos." }, 409);
  creating = true;
  try {
    const mod = await import(`${ADMIN_LIB}/lib/new-app.ts`);
    let created;
    try {
      created = await mod.createApp({ name, root: ROOT });
    } catch (e: any) {
      return json({ error: createError(String(e?.message || e)) }, e instanceof mod.AppInputError ? 400 : 500);
    }
    const ready = await mod.waitForEngine(created.projectId, env("ENGINE_URL", "http://engine:8000"), 30);
    const base = env("BASE_DOMAIN", "localhost");
    return json({
      app: created.slug, web: created.web, api: created.api, ready,
      dns: base === "localhost" ? [] : [created.domain, `api.${created.domain}`],
    }, 201);
  } finally {
    creating = false;
  }
}

// ─── Connect your AI ─────────────────────────────────────────────────────────

const adminUrl = () => publicUrl(env("ADMIN_HOST", `admin.${env("BASE_DOMAIN", "localhost")}`));

async function connectInfo() {
  const url = adminUrl();
  return { admin_url: url, mcp_url: `${url}/dypai-mcp.ts`, token: await adminToken() };
}

// ─── Router ──────────────────────────────────────────────────────────────────

export async function panelApi(req: Request, url: URL, ip: string): Promise<Response> {
  const path = url.pathname;
  if (path === "/panel/api/login" && req.method === "POST") return login(req, ip);

  const session: Session | null = await getSession(req);
  if (!session) return json({ error: "Tienes que entrar con tu usuario y contraseña." }, 401);
  const write = req.method !== "GET" && req.method !== "HEAD";
  if (write && !csrfOk(req, session)) return json({ error: "La página ha caducado. Recárgala y vuelve a intentarlo." }, 403);

  if (path === "/panel/api/session" && req.method === "GET") return json({ user: await panelUser(), csrf: session.csrf });
  if (path === "/panel/api/logout" && req.method === "POST") {
    await endSession(req);
    return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0) });
  }
  if (path === "/panel/api/apps" && req.method === "GET") return json(await listAppsDetailed());
  if (path === "/panel/api/apps" && req.method === "POST") return createAppFromPanel(req);
  if (path === "/panel/api/connect" && req.method === "GET") return json(await connectInfo());
  if (path === "/panel/api/token/rotate" && req.method === "POST") {
    await rotateAdminToken();
    return json(await connectInfo());
  }
  if (path.startsWith("/panel/api/data/") && req.method === "GET") return dataApi(url, json);
  if (path === "/panel/api/settings" && req.method === "GET") {
    return json({ base_domain: env("BASE_DOMAIN", "localhost"), admin_url: adminUrl() });
  }
  throw new HttpError(404, "not found");
}

/** /v1 with a session instead of the bearer token (the panel). Writes need the CSRF token. */
export async function sessionAllows(req: Request): Promise<"ok" | "none" | "csrf"> {
  const session = await getSession(req);
  if (!session) return "none";
  if (req.method !== "GET" && req.method !== "HEAD" && !csrfOk(req, session)) return "csrf";
  return "ok";
}
