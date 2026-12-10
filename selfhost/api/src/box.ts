/**
 * What the admin API knows about the box: the app registry, each app's
 * database, the engine (as the app's service_role) and the private bucket.
 */
import postgres from "postgres";
import { Fernet } from "fernet-nodejs";
import crypto from "node:crypto";
import { S3Client } from "@aws-sdk/client-s3";

export const env = (name: string, fallback = ""): string => (process.env[name] ?? fallback).trim();

const ENGINE = env("ENGINE_URL", "http://engine:8000");
const pgUrl = (db: string) =>
  `postgresql://postgres:${encodeURIComponent(env("POSTGRES_PASSWORD"))}@${env("POSTGRES_HOST", "postgres")}:5432/${db}`;

export const registry = postgres(pgUrl("dypai_registry"), { max: 3, onnotice: () => {} });

const appPools = new Map<string, postgres.Sql>();
/** Superuser connection to one app database (the box owner is the admin). */
export function appDb(dbName: string): postgres.Sql {
  let sql = appPools.get(dbName);
  if (!sql) {
    sql = postgres(pgUrl(dbName), { max: 2, idle_timeout: 60, onnotice: () => {} });
    appPools.set(dbName, sql);
  }
  return sql;
}

export interface App { slug: string; domain: string; project_id: string; db_name: string; jwt_secret: string }

function platformDecrypt(token: string): string {
  const plain = new Fernet(env("PLATFORM_ENCRYPTION_KEY")).decrypt(token);
  try { return JSON.parse(plain); } catch { return plain; }
}

/**
 * Seal a value the way the engine reads it back: Fernet(JSON.stringify(value))
 * under the app's own engine_encryption_key — what engine/src/core/encryption.ts
 * (encryptData/decryptData, same fernet-nodejs library) and the cloud Control
 * Plane write into system.credentials. Never under PLATFORM_ENCRYPTION_KEY: in
 * pool mode the engine decrypts credentials with the per-app key.
 */
export async function sealForApp(app: App, value: unknown): Promise<string> {
  const [row] = await registry`SELECT engine_encryption_key FROM projects WHERE id = ${app.project_id}::uuid`;
  if (!row?.engine_encryption_key) throw new HttpError(500, `app '${app.slug}' has no encryption key in the registry`);
  const key = platformDecrypt(row.engine_encryption_key);
  return new Fernet(String(key)).encrypt(JSON.stringify(value));
}

export class HttpError extends Error {
  constructor(public status: number, message: string, public extra: Record<string, unknown> = {}) { super(message); }
}

export async function getApp(slug: string): Promise<App> {
  const [row] = await registry`
    SELECT a.slug, a.domain, a.project_id::text AS project_id, a.db_name, p.jwt_secret
    FROM selfhost_apps a JOIN projects p ON p.id = a.project_id WHERE a.slug = ${slug}`;
  if (!row) throw new HttpError(404, `no app named '${slug}'`);
  return { ...(row as any), jwt_secret: platformDecrypt(row.jwt_secret) };
}

export async function listApps() {
  return registry`SELECT slug, domain, project_id::text AS project_id, created_at FROM selfhost_apps ORDER BY slug`;
}

// ─── URLs ────────────────────────────────────────────────────────────────────

function portSuffix(): string {
  const s = env("PUBLIC_SCHEME", "http");
  const port = s === "https" ? env("HTTPS_PORT", "443") : env("HTTP_PORT", "80");
  return (s === "https" && port === "443") || (s === "http" && port === "80") ? "" : `:${port}`;
}
export const publicUrl = (host: string) => `${env("PUBLIC_SCHEME", "http")}://${host}${portSuffix()}`;

// ─── Engine, as the app's service_role ───────────────────────────────────────

const b64url = (v: Buffer | string) => Buffer.from(v).toString("base64url");
/** HS256 service_role JWT for one app, valid 5 minutes. */
export function serviceRoleToken(app: App): string {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ role: "service_role", iss: "dypai-selfhost-api", sub: "00000000-0000-0000-0000-000000000000", iat: now, exp: now + 300 }));
  const sig = crypto.createHmac("sha256", app.jwt_secret).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}

export async function engineFetch(app: App, path: string, init: { method?: string; body?: unknown; headers?: Record<string, string>; rawBody?: string; timeoutMs?: number } = {}) {
  const headers: Record<string, string> = {
    host: `${app.project_id}.engine.local`,
    authorization: `Bearer ${serviceRoleToken(app)}`,
    ...(init.headers || {}),
  };
  if (!headers.authorization) delete headers.authorization; // "" = call without credentials
  let body: string | undefined = init.rawBody;
  if (init.body !== undefined) { body = JSON.stringify(init.body); headers["content-type"] = "application/json"; }
  const res = await fetch(`${ENGINE}${path}`, { method: init.method || (body ? "POST" : "GET"), headers, body, signal: AbortSignal.timeout(init.timeoutMs ?? 120_000) });
  const text = await res.text();
  let json: any = text;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, ok: res.ok, json, headers: res.headers };
}

// ─── Storage (versions live in the private bucket, outside every app's prefix) ─

export const s3 = new S3Client({
  region: env("S3_REGION", "auto"),
  // Bundled Garage is reached directly on the compose network (no presigned
  // URLs here, so the public files host does not matter).
  endpoint: env("STORAGE_MODE", "bundled") === "bundled" ? "http://garage:3900" : env("S3_ENDPOINT"),
  forcePathStyle: true,
  credentials: { accessKeyId: env("S3_ACCESS_KEY_ID"), secretAccessKey: env("S3_SECRET_ACCESS_KEY") },
});
export const VERSIONS_BUCKET = () => env("S3_BUCKET_PRIVATE");

// ─── One operation per app at a time (push, restore, migrate, deploy) ────────

const locks = new Map<string, Promise<unknown>>();
export async function withAppLock<T>(slug: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(slug) || Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  const chained = prev.then(() => mine);
  locks.set(slug, chained);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(slug) === chained) locks.delete(slug);
  }
}
