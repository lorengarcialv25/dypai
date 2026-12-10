/**
 * Create an app: its database (from the template), its role, the registry rows
 * with its keys (encrypted with PLATFORM_ENCRYPTION_KEY), a placeholder web and
 * the Caddyfile. Shared by `./dypai new-app` (admin/cli.ts, engine image) and
 * the panel's «Crear app» (api/src/panel/routes.ts, api image): both mount
 * this folder where their node_modules resolve postgres and fernet-nodejs.
 *
 * Reads POSTGRES_PASSWORD, PLATFORM_ENCRYPTION_KEY, BASE_DOMAIN,
 * PUBLIC_SCHEME, HTTP(S)_PORT and S3_BUCKET_* from the environment.
 */
import postgres from "postgres";
import { Fernet } from "fernet-nodejs";
import crypto from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { SAMPLE_ENDPOINTS, SAMPLE_SQL, TICK_ENDPOINT, sampleIndexHtml } from "../sample";
import { ensureTenantRole } from "./tenant-role";
import { renderCaddyfile } from "./caddyfile";

const env = (name: string, fallback = ""): string => (process.env[name] ?? fallback).trim();
const TEMPLATE_DB = "dypai_app_template";
export const APP_NAME_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;

const pgUrl = (db: string) =>
  `postgresql://postgres:${encodeURIComponent(env("POSTGRES_PASSWORD"))}@${env("POSTGRES_HOST", "postgres")}:5432/${db}`;

const randomUrlSafe = (bytes: number) => crypto.randomBytes(bytes).toString("base64url");
/** Fernet key: urlsafe base64 of 32 bytes, padded (what Fernet.generate_key() returns). */
const newFernetKey = () => crypto.randomBytes(32).toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
/** Core stores json.dumps(value) under the platform key. */
export function platformEncrypt(value: string): string {
  const key = env("PLATFORM_ENCRYPTION_KEY");
  if (!key) throw new Error("PLATFORM_ENCRYPTION_KEY missing");
  return new Fernet(key).encrypt(JSON.stringify(value));
}

function portSuffix(): string {
  const s = env("PUBLIC_SCHEME", "http");
  const port = s === "https" ? env("HTTPS_PORT", "443") : env("HTTP_PORT", "80");
  return (s === "https" && port === "443") || (s === "http" && port === "80") ? "" : `:${port}`;
}
const publicUrl = (host: string) => `${env("PUBLIC_SCHEME", "http")}://${host}${portSuffix()}`;

export class AppInputError extends Error {}

export interface CreateAppOptions {
  name: string;
  domain?: string;
  /** No sample table, endpoints or cron endpoint. */
  empty?: boolean;
  /** Folder with apps/ and .state/ (/selfhost in the admin tool). */
  root: string;
  log?: (line: string) => void;
}
export interface CreatedApp { slug: string; domain: string; projectId: string; dbName: string; apiKey: string; web: string; api: string }

export function checkAppName(name: string): string {
  const slug = String(name || "").trim().toLowerCase();
  if (!APP_NAME_RE.test(slug)) {
    throw new AppInputError("app name: 3-32 chars, lowercase letters, digits and '-', starting with a letter");
  }
  return slug;
}

export async function createApp(opts: CreateAppOptions): Promise<CreatedApp> {
  const log = opts.log || (() => {});
  const slug = checkAppName(opts.name);
  const base = env("BASE_DOMAIN", "localhost");
  const domain = String(opts.domain || `${slug}.${base}`).toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(domain)) throw new AppInputError(`invalid domain: ${domain}`);
  const withSample = !opts.empty;

  const projectId = crypto.randomUUID();
  const dbName = `app_${slug.replace(/-/g, "_")}`;
  const keys = {
    jwt_secret: crypto.randomBytes(32).toString("hex"),
    engine_encryption_key: newFernetKey(),
    api_key: `anon-${randomUrlSafe(32)}`,
    engine_service_key: randomUrlSafe(32),
  };

  const db = postgres(pgUrl("dypai_registry"), { max: 2, onnotice: () => {} });
  try {
    const [exists] = await db`SELECT 1 FROM selfhost_apps WHERE slug = ${slug} OR domain = ${domain}`;
    if (exists) throw new AppInputError(`an app with name '${slug}' or domain '${domain}' already exists`);
    const [dbExists] = await db`SELECT 1 FROM pg_database WHERE datname = ${dbName}`;
    if (dbExists) throw new AppInputError(`database ${dbName} already exists (left over?); drop it or pick another name`);

    log(`- database ${dbName} (from the DYPAI project schema)`);
    await db.unsafe(`CREATE DATABASE "${dbName}" TEMPLATE ${TEMPLATE_DB}`);

    const appDb = postgres(pgUrl(dbName), { max: 1, onnotice: () => {} });
    try {
      await appDb.begin(async (tx) => {
        await tx`
          INSERT INTO storage.buckets (name, public, provider, provider_bucket)
          VALUES ('dypai-storage', false, 'r2', ${env("S3_BUCKET_PRIVATE")}),
                 ('public', true, 'r2', ${env("S3_BUCKET_PUBLIC")})
          ON CONFLICT (name) DO NOTHING`;
        await tx`UPDATE system.auth_config SET auth_redirect_url = ${publicUrl(domain)} WHERE id = 'default'`;
        if (withSample) {
          await tx.unsafe(SAMPLE_SQL);
          for (const ep of [...SAMPLE_ENDPOINTS, TICK_ENDPOINT]) {
            await tx`
              INSERT INTO system.endpoints (name, description, method, workflow_code, execution_config, allowed_roles, is_active)
              VALUES (${ep.name}, ${ep.description}, ${ep.method}, ${tx.json(ep.workflow_code as any)},
                      ${tx.json(ep.execution_config as any)}, ${ep.allowed_roles}, true)`;
          }
        }
      });
    } finally {
      await appDb.end();
    }

    log(`- database role ${(await ensureTenantRole({ dbName })).role} (the app's SQL cannot reach other apps)`);

    log("- registry rows + keys (encrypted with this server's key)");
    await db.begin(async (tx) => {
      await tx`
        INSERT INTO projects (id, name, jwt_secret, engine_encryption_key, api_key, engine_service_key,
                              engine_url, frontend_slug, subscription_plan)
        VALUES (${projectId}, ${slug}, ${platformEncrypt(keys.jwt_secret)}, ${platformEncrypt(keys.engine_encryption_key)},
                ${platformEncrypt(keys.api_key)}, ${platformEncrypt(keys.engine_service_key)},
                ${publicUrl(`api.${domain}`)}, ${slug}, 'selfhost')`;
      await tx`
        INSERT INTO database_credentials (project_id_internal, provider, connection_uri_encrypted)
        VALUES (${projectId}, 'internal', ${platformEncrypt(`postgresql://postgres@postgres:5432/${dbName}`)})`;
      await tx`
        INSERT INTO project_domains (project_id, domain) VALUES (${projectId}, ${domain}), (${projectId}, ${`api.${domain}`})`;
      await tx`INSERT INTO selfhost_apps (slug, project_id, db_name, domain) VALUES (${slug}, ${projectId}, ${dbName}, ${domain})`;
    });

    const dist = `${opts.root}/apps/${slug}/dist`;
    if (!existsSync(`${dist}/index.html`)) {
      mkdirSync(dist, { recursive: true });
      writeFileSync(`${dist}/index.html`, sampleIndexHtml(slug, publicUrl(`api.${domain}`)));
    }
    log(`Caddyfile: ${await renderCaddyfile(db as any, opts.root)} app(s)`);
  } finally {
    await db.end();
  }
  return { slug, domain, projectId, dbName, apiKey: keys.api_key, web: publicUrl(domain), api: publicUrl(`api.${domain}`) };
}

/** Until the engine answers for the app (it reads the registry on the first request). */
export async function waitForEngine(projectId: string, engineUrl = "http://engine:8000", seconds = 60): Promise<boolean> {
  for (let i = 0; i < seconds; i++) {
    try {
      const res = await fetch(`${engineUrl}/api/v0/_platform/status`, {
        headers: { host: `${projectId}.engine.local` }, signal: AbortSignal.timeout(3000),
      });
      if (res.status < 500) return true;
    } catch {}
    await Bun.sleep(1000);
  }
  return false;
}
