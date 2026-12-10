/**
 * The panel's login, sessions and the admin token, all in dypai_registry:
 *
 *   selfhost_panel           key/value: admin_token (the MCP's bearer token,
 *                            seeded from DYPAI_ADMIN_TOKEN on the first start),
 *                            panel_user, panel_password (argon2id hash)
 *   selfhost_panel_sessions  sha256(cookie) → csrf token, expiry
 *
 * The registry, not .env, holds the live token so the panel can rotate it
 * without touching the host; `./dypai token` reads it from here and keeps
 * .env in step. The registry database is closed to every app's role.
 */
import crypto from "node:crypto";
import { env, registry } from "../box";

const SESSION_TTL_S = () => Math.max(5, Number(env("PANEL_SESSION_TTL", "")) || 12 * 3600);
const LOCK_BASE_S = () => Math.max(1, Number(env("PANEL_LOCK_SECONDS", "")) || 60);
const FREE_ATTEMPTS = 5;
const MAX_LOCK_S = 3600;
export const MIN_PASSWORD = 10;

const sha256 = (v: string) => crypto.createHash("sha256").update(v).digest("hex");
export function safeEqual(a: string, b: string): boolean {
  return crypto.timingSafeEqual(crypto.createHash("sha256").update(a).digest(), crypto.createHash("sha256").update(b).digest());
}

export async function ensurePanelTables() {
  await registry`
    CREATE TABLE IF NOT EXISTS selfhost_panel (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`;
  await registry`
    CREATE TABLE IF NOT EXISTS selfhost_panel_sessions (
      id_hash    TEXT PRIMARY KEY,
      csrf       TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL
    )`;
}

async function getKey(key: string): Promise<string | null> {
  const [row] = await registry`SELECT value FROM selfhost_panel WHERE key = ${key}`;
  return row ? String(row.value) : null;
}
async function setKey(key: string, value: string) {
  await registry`
    INSERT INTO selfhost_panel (key, value) VALUES (${key}, ${value})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
}

// ─── Admin token (MCP / API bearer) ──────────────────────────────────────────

let tokenCache: { value: string; at: number } | null = null;

/** The live token. Cached 5 s: a rotation by `./dypai token --rotate` (another process) is live within that. */
export async function adminToken(): Promise<string> {
  if (tokenCache && Date.now() - tokenCache.at < 5000) return tokenCache.value;
  let value = await getKey("admin_token");
  if (!value) {
    value = env("DYPAI_ADMIN_TOKEN");
    await registry`INSERT INTO selfhost_panel (key, value) VALUES ('admin_token', ${value}) ON CONFLICT (key) DO NOTHING`;
    value = (await getKey("admin_token")) || value;
  }
  tokenCache = { value, at: Date.now() };
  return value;
}

export async function rotateAdminToken(): Promise<string> {
  const value = crypto.randomBytes(32).toString("hex");
  await setKey("admin_token", value);
  tokenCache = { value, at: Date.now() };
  return value;
}

export async function bearerAuthorized(req: Request): Promise<boolean> {
  const h = req.headers.get("authorization") || "";
  const given = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  if (!given) return false;
  return safeEqual(given, await adminToken());
}

// ─── Panel user ──────────────────────────────────────────────────────────────

/** Readable, ~95 bits: 4 groups of 5 from an alphabet without look-alikes. */
export function generatePassword(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const groups: string[] = [];
  for (let g = 0; g < 4; g++) {
    let s = "";
    for (let i = 0; i < 5; i++) s += alphabet[crypto.randomInt(alphabet.length)];
    groups.push(s);
  }
  return groups.join("-");
}

export async function panelUser(): Promise<string | null> {
  return getKey("panel_user");
}

export async function setPanelPassword(password: string, user?: string) {
  if (password.length < MIN_PASSWORD) throw new Error(`the password needs at least ${MIN_PASSWORD} characters`);
  if (password.length > 256) throw new Error("password too long");
  const hash = await Bun.password.hash(password, { algorithm: "argon2id", memoryCost: 19456, timeCost: 2 });
  await registry.begin(async (tx: any) => {
    await tx`INSERT INTO selfhost_panel (key, value) VALUES ('panel_password', ${hash})
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
    if (user) {
      await tx`INSERT INTO selfhost_panel (key, value) VALUES ('panel_user', ${user})
               ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
    }
    // A new password closes every open session.
    await tx`DELETE FROM selfhost_panel_sessions`;
  });
}

/** First start: user `admin` with a generated password, returned once (null when it already exists). */
export async function initPanelUser(): Promise<string | null> {
  if (await getKey("panel_password")) return null;
  const password = generatePassword();
  await setPanelPassword(password, (await panelUser()) || "admin");
  return password;
}

const DUMMY_HASH = Bun.password.hash("dypai-dummy-password", { algorithm: "argon2id", memoryCost: 19456, timeCost: 2 });

export async function checkLogin(user: string, password: string): Promise<boolean> {
  const [u, hash] = await Promise.all([panelUser(), getKey("panel_password")]);
  // Same work whether or not the user exists.
  const ok = await Bun.password.verify(password, hash || (await DUMMY_HASH)).catch(() => false);
  return !!u && !!hash && safeEqual(user, u) && ok;
}

// ─── Sessions ────────────────────────────────────────────────────────────────

export const cookieName = () => (env("PUBLIC_SCHEME", "http") === "https" ? "__Host-dypai_panel" : "dypai_panel");

export interface Session { csrf: string; expires_at: Date }

export async function createSession(): Promise<{ cookie: string; csrf: string; maxAge: number }> {
  const id = crypto.randomBytes(32).toString("base64url");
  const csrf = crypto.randomBytes(32).toString("base64url");
  const ttl = SESSION_TTL_S();
  await registry`DELETE FROM selfhost_panel_sessions WHERE expires_at < now()`;
  await registry`
    INSERT INTO selfhost_panel_sessions (id_hash, csrf, expires_at)
    VALUES (${sha256(id)}, ${csrf}, now() + make_interval(secs => ${ttl}))`;
  return { cookie: id, csrf, maxAge: ttl };
}

export function sessionCookie(value: string, maxAge: number): string {
  return `${cookieName()}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

function readCookie(req: Request): string {
  const header = req.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === cookieName()) return part.slice(i + 1).trim();
  }
  return "";
}

export async function getSession(req: Request): Promise<Session | null> {
  const id = readCookie(req);
  if (!id || id.length > 100) return null;
  const [row] = await registry`
    SELECT csrf, expires_at FROM selfhost_panel_sessions WHERE id_hash = ${sha256(id)} AND expires_at > now()`;
  return row ? (row as unknown as Session) : null;
}

export async function endSession(req: Request) {
  const id = readCookie(req);
  if (id) await registry`DELETE FROM selfhost_panel_sessions WHERE id_hash = ${sha256(id)}`;
}

/**
 * Writes with a session cookie: the session's CSRF token in X-CSRF-Token, and
 * the browser must say the request comes from this same site.
 */
export function sameOrigin(req: Request): boolean {
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return false;
  const origin = req.headers.get("origin");
  if (!origin) return true;
  try { return new URL(origin).host === (req.headers.get("host") || ""); } catch { return false; }
}

export function csrfOk(req: Request, session: Session): boolean {
  const given = req.headers.get("x-csrf-token") || "";
  return !!given && safeEqual(given, session.csrf) && sameOrigin(req);
}

// ─── Login attempts per IP, progressive lock ─────────────────────────────────

interface Attempts { failures: number; lockedUntil: number; last: number }
const attempts = new Map<string, Attempts>();

/** Seconds left of the lock for this IP (0 = may try). */
export function lockedFor(ip: string): number {
  const a = attempts.get(ip);
  if (!a) return 0;
  return Math.max(0, Math.ceil((a.lockedUntil - Date.now()) / 1000));
}

/** After FREE_ATTEMPTS failures each new failure locks the IP, twice as long each time (max 1 h). */
export function recordFailure(ip: string): number {
  const now = Date.now();
  if (attempts.size > 10_000) for (const [k, v] of attempts) if (now - v.last > 24 * 3600_000) attempts.delete(k);
  const a = attempts.get(ip) || { failures: 0, lockedUntil: 0, last: now };
  a.failures++;
  a.last = now;
  if (a.failures >= FREE_ATTEMPTS) {
    const secs = Math.min(MAX_LOCK_S, LOCK_BASE_S() * 2 ** (a.failures - FREE_ATTEMPTS));
    a.lockedUntil = now + secs * 1000;
  }
  attempts.set(ip, a);
  return lockedFor(ip);
}

export function recordSuccess(ip: string) {
  attempts.delete(ip);
}
