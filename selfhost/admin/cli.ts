/**
 * DYPAI self-host admin tool. Runs inside the engine image (same Bun, same
 * dependencies: postgres, fernet-nodejs, jsonwebtoken, @aws-sdk) as the
 * `admin` compose service; `./dypai` is the only caller.
 *
 * Mounted at /app/selfhost-admin so module resolution finds /app/node_modules.
 * Files of the package (registry, seed, apps, .state) are at /selfhost.
 */
import postgres from "postgres";
import { Fernet } from "fernet-nodejs";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import {
  S3Client,
  PutBucketCorsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { SAMPLE_ENDPOINTS, SAMPLE_SQL, TICK_ENDPOINT, sampleIndexHtml } from "./sample";
import { ensureTenantRole, lockDownPlatformDatabases } from "./lib/tenant-role";
import { caddySiteHardening, caddyGlobalOptions } from "./lib/caddy-hardening";
import { importPrepare, importPostRestore, importFinish, exportBox } from "./commands/import";

const env = (name: string, fallback = ""): string => (process.env[name] ?? fallback).trim();

const PG_PASS = env("POSTGRES_PASSWORD");
const ROOT = "/selfhost";
const ENGINE = "http://engine:8000";
const TEMPLATE_DB = "dypai_app_template";

const pgUrl = (db: string) => `postgresql://postgres:${encodeURIComponent(PG_PASS)}@postgres:5432/${db}`;
const registry = () => postgres(pgUrl("dypai_registry"), { max: 2, onnotice: () => {} });

// ─── Crypto (byte-compatible with Core's encrypt_data and pool.py keys) ──────

const randomUrlSafe = (bytes: number) => crypto.randomBytes(bytes).toString("base64url");
/** Fernet key: urlsafe base64 of 32 bytes, padded (what Fernet.generate_key() returns). */
const newFernetKey = () => crypto.randomBytes(32).toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
/** Core stores json.dumps(value) under the platform key. */
function platformEncrypt(value: string): string {
  const key = env("PLATFORM_ENCRYPTION_KEY");
  if (!key) throw new Error("PLATFORM_ENCRYPTION_KEY missing");
  return new Fernet(key).encrypt(JSON.stringify(value));
}
function platformDecrypt(token: string): string {
  const plain = new Fernet(env("PLATFORM_ENCRYPTION_KEY")).decrypt(token);
  try { return JSON.parse(plain); } catch { return plain; }
}
/** HS256 service_role token, what Core's get_engine_service_role_token() mints. */
const serviceRoleToken = (jwtSecret: string) =>
  jwt.sign({ role: "service_role", iss: "dypai-selfhost", sub: "00000000-0000-0000-0000-000000000000" }, jwtSecret, {
    algorithm: "HS256",
    expiresIn: "10m",
  });

// ─── URLs ────────────────────────────────────────────────────────────────────

const scheme = () => env("PUBLIC_SCHEME", "http");
function portSuffix(): string {
  const s = scheme();
  const port = s === "https" ? env("HTTPS_PORT", "443") : env("HTTP_PORT", "80");
  return (s === "https" && port === "443") || (s === "http" && port === "80") ? "" : `:${port}`;
}
const publicUrl = (host: string) => `${scheme()}://${host}${portSuffix()}`;
const engineHost = (projectId: string) => `${projectId}.engine.local`;

// ─── S3 ──────────────────────────────────────────────────────────────────────

function s3(): S3Client {
  return new S3Client({
    region: env("S3_REGION", "auto"),
    endpoint: env("S3_ENDPOINT"),
    forcePathStyle: true,
    credentials: { accessKeyId: env("S3_ACCESS_KEY_ID"), secretAccessKey: env("S3_SECRET_ACCESS_KEY") },
  });
}
const buckets = () => [env("S3_BUCKET_PRIVATE"), env("S3_BUCKET_PUBLIC")].filter(Boolean);

async function ensureCors(strict: boolean) {
  const client = s3();
  for (const Bucket of buckets()) {
    try {
      await client.send(new PutBucketCorsCommand({
        Bucket,
        CORSConfiguration: {
          CORSRules: [{
            AllowedOrigins: ["*"],
            AllowedMethods: ["GET", "PUT", "HEAD"],
            AllowedHeaders: ["*"],
            ExposeHeaders: ["ETag"],
            MaxAgeSeconds: 3600,
          }],
        },
      }));
    } catch (error: any) {
      const msg = `CORS on bucket ${Bucket}: ${error?.name || ""} ${error?.message || error}`;
      if (strict) throw new Error(msg);
      console.warn(`warning: ${msg} (configure CORS in your provider's console)`);
    }
  }
}

async function prefixBytes(prefix: string): Promise<number> {
  const client = s3();
  let total = 0;
  for (const Bucket of buckets()) {
    let token: string | undefined;
    for (let page = 0; page < 200; page++) {
      const res = await client.send(new ListObjectsV2Command({ Bucket, Prefix: prefix, ContinuationToken: token }));
      for (const o of res.Contents || []) total += Number(o.Size || 0);
      if (!res.IsTruncated) break;
      token = res.NextContinuationToken;
    }
  }
  return total;
}

/** Presigned PUT/GET + multipart against the configured provider. */
async function storageCheck() {
  const client = s3();
  const Bucket = env("S3_BUCKET_PRIVATE");
  const key = `_selfhost-check/${crypto.randomUUID()}`;
  const body = `dypai storage check ${new Date().toISOString()}`;
  const put = await getSignedUrl(client, new PutObjectCommand({ Bucket, Key: `${key}/presigned.txt`, ContentType: "text/plain" }), { expiresIn: 300 });
  let r = await fetch(put, { method: "PUT", body, headers: { "content-type": "text/plain" } });
  if (!r.ok) throw new Error(`presigned PUT ${r.status}: ${await r.text()}`);
  const get = await getSignedUrl(client, new GetObjectCommand({ Bucket, Key: `${key}/presigned.txt` }), { expiresIn: 300 });
  r = await fetch(get);
  const got = await r.text();
  if (!r.ok || got !== body) throw new Error(`presigned GET ${r.status}: ${got}`);
  console.log("ok presigned PUT/GET");

  const mp = await client.send(new CreateMultipartUploadCommand({ Bucket, Key: `${key}/multipart.bin` }));
  const part1 = crypto.randomBytes(5 * 1024 * 1024);
  const part2 = crypto.randomBytes(1024);
  const parts = [];
  for (const [i, Body] of [part1, part2].entries()) {
    const res = await client.send(new UploadPartCommand({ Bucket, Key: `${key}/multipart.bin`, UploadId: mp.UploadId, PartNumber: i + 1, Body }));
    parts.push({ ETag: res.ETag, PartNumber: i + 1 });
  }
  await client.send(new CompleteMultipartUploadCommand({ Bucket, Key: `${key}/multipart.bin`, UploadId: mp.UploadId, MultipartUpload: { Parts: parts } }));
  const whole = Buffer.from(await (await client.send(new GetObjectCommand({ Bucket, Key: `${key}/multipart.bin` }))).Body!.transformToByteArray());
  if (whole.length !== part1.length + part2.length || !whole.subarray(0, 16).equals(part1.subarray(0, 16))) {
    throw new Error(`multipart: got ${whole.length} bytes`);
  }
  console.log(`ok multipart (${whole.length} bytes, 2 parts)`);
  for (const k of ["presigned.txt", "multipart.bin"]) await client.send(new DeleteObjectCommand({ Bucket, Key: `${key}/${k}` }));
}

// ─── Caddyfile ───────────────────────────────────────────────────────────────

async function writeCaddyfile() {
  const db = registry();
  try {
    const apps = await db`SELECT slug, domain, project_id FROM selfhost_apps ORDER BY slug`;
    const s = scheme();
    const site = (host: string) => (s === "http" ? `http://${host}${portSuffix()}` : `${host}${portSuffix()}`);
    const out: string[] = [];
    out.push("# GENERATED by ./dypai from the app registry. Do not edit: run ./dypai caddy instead.");
    out.push("{");
    out.push(`\thttp_port ${env("HTTP_PORT", "80")}`);
    out.push(`\thttps_port ${env("HTTPS_PORT", "443")}`);
    if (process.env.ACME_EMAIL) out.push(`\temail ${process.env.ACME_EMAIL}`);
    out.push(...caddyGlobalOptions());
    out.push("}");
    out.push("");
    if (env("STORAGE_MODE", "bundled") === "bundled") {
      // Host is preserved: the S3 signature was computed for this very host.
      out.push(`${site(env("FILES_HOST", "files.localhost"))} {`);
      out.push(...caddySiteHardening("files"));
      out.push("\treverse_proxy garage:3900 {");
      out.push("\t\tflush_interval -1");
      out.push("\t}");
      out.push("}");
      out.push("");
    }
    // Admin API (./dypai token). Use it over https only: the token is a password.
    out.push(`${site(env("ADMIN_HOST", `admin.${env("BASE_DOMAIN", "localhost")}`))} {`);
    out.push(...caddySiteHardening("admin"));
    out.push("\treverse_proxy api:8080");
    out.push("}");
    out.push("");
    for (const app of apps) {
      out.push(`# app ${app.slug}`);
      out.push(`${site(app.domain)} {`);
      out.push(...caddySiteHardening("web"));
      out.push(`\troot * /srv/apps/${app.slug}/dist`);
      out.push("\tencode gzip");
      out.push("\ttry_files {path} /index.html");
      out.push("\tfile_server");
      out.push("}");
      out.push(`${site(`api.${app.domain}`)} {`);
      out.push(...caddySiteHardening("api"));
      // The engine reflects any Origin with credentials. Sibling apps share
      // the base domain (same site), so their pages would get the app's
      // session cookie sent and could read /auth/token: only the app's own
      // web may make credentialed cross-origin calls. Bearer-token calls
      // from anywhere keep working.
      out.push("\t@foreign_origin {");
      out.push("\t\theader Origin *");
      out.push(`\t\tnot header Origin ${publicUrl(app.domain)}`);
      out.push("\t}");
      out.push("\theader @foreign_origin -Access-Control-Allow-Credentials");
      out.push("\treverse_proxy engine:8000 {");
      out.push(`\t\theader_up Host ${engineHost(app.project_id)}`);
      out.push("\t\tflush_interval -1");
      out.push("\t}");
      out.push("}");
      out.push("");
    }
    mkdirSync(`${ROOT}/.state`, { recursive: true });
    writeFileSync(`${ROOT}/.state/Caddyfile`, out.join("\n"));
    console.log(`Caddyfile: ${apps.length} app(s)`);
  } finally {
    await db.end();
  }
}

// ─── Apps ────────────────────────────────────────────────────────────────────

interface AppRow { slug: string; domain: string; project_id: string; db_name: string; jwt_secret: string; api_key: string }

async function getApp(slug: string): Promise<AppRow> {
  const db = registry();
  try {
    const [row] = await db`
      SELECT a.slug, a.domain, a.project_id::text, a.db_name, p.jwt_secret, p.api_key
      FROM selfhost_apps a JOIN projects p ON p.id = a.project_id WHERE a.slug = ${slug}`;
    if (!row) throw new Error(`no app named '${slug}' (./dypai list)`);
    return { ...row, jwt_secret: platformDecrypt(row.jwt_secret), api_key: platformDecrypt(row.api_key) } as AppRow;
  } finally {
    await db.end();
  }
}

async function engineInternal(app: AppRow, path: string, body: unknown) {
  const res = await fetch(`${ENGINE}${path}`, {
    method: "POST",
    headers: {
      host: engineHost(app.project_id),
      authorization: `Bearer ${serviceRoleToken(app.jwt_secret)}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path} → ${res.status}: ${text}`);
  return JSON.parse(text);
}

function parseFlags(args: string[]) {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      if (v !== undefined) flags[k] = v;
      else if (args[i + 1] && !args[i + 1].startsWith("--")) flags[k] = args[++i];
      else flags[k] = true;
    } else positional.push(a);
  }
  return { flags, positional };
}

async function newApp(args: string[]) {
  const { flags, positional } = parseFlags(args);
  const slug = (positional[0] || "").toLowerCase();
  if (!/^[a-z][a-z0-9-]{1,30}[a-z0-9]$/.test(slug)) {
    throw new Error("app name: 3-32 chars, lowercase letters, digits and '-', starting with a letter");
  }
  const base = env("BASE_DOMAIN", "localhost");
  const domain = String(flags.domain || `${slug}.${base}`).toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(domain)) throw new Error(`invalid domain: ${domain}`);
  const withSample = !flags.empty;

  const projectId = crypto.randomUUID();
  const dbName = `app_${slug.replace(/-/g, "_")}`;
  const keys = {
    jwt_secret: crypto.randomBytes(32).toString("hex"),
    engine_encryption_key: newFernetKey(),
    api_key: `anon-${randomUrlSafe(32)}`,
    engine_service_key: randomUrlSafe(32),
  };

  const db = registry();
  try {
    const [exists] = await db`SELECT 1 FROM selfhost_apps WHERE slug = ${slug} OR domain = ${domain}`;
    if (exists) throw new Error(`an app with name '${slug}' or domain '${domain}' already exists`);
    const [dbExists] = await db`SELECT 1 FROM pg_database WHERE datname = ${dbName}`;
    if (dbExists) throw new Error(`database ${dbName} already exists (left over?); drop it or pick another name`);

    console.log(`- database ${dbName} (from the DYPAI project schema)`);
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

    console.log(`- database role ${(await ensureTenantRole({ dbName })).role} (the app's SQL cannot reach other apps)`);

    console.log("- registry rows + keys (encrypted with this server's key)");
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
  } finally {
    await db.end();
  }

  const dist = `${ROOT}/apps/${slug}/dist`;
  if (!existsSync(`${dist}/index.html`)) {
    mkdirSync(dist, { recursive: true });
    writeFileSync(`${dist}/index.html`, sampleIndexHtml(slug, publicUrl(`api.${domain}`)));
  }
  await writeCaddyfile();

  const app = await getApp(slug);
  await waitForEngine(app);
  if (withSample && flags["with-cron"]) await addTickSchedule(app);

  console.log("");
  console.log(`App '${slug}' created.`);
  console.log(`  Web:      ${publicUrl(domain)}   (files in selfhost/apps/${slug}/dist)`);
  console.log(`  API:      ${publicUrl(`api.${domain}`)}`);
  console.log(`  Test it:  curl ${publicUrl(`api.${domain}`)}/api/v0/hello`);
  console.log(`  Project:  ${projectId}`);
  console.log(`  Anon key: ${keys.api_key}`);
}

async function waitForEngine(app: AppRow) {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${ENGINE}/api/v0/_platform/status`, { headers: { host: engineHost(app.project_id) } });
      if (res.status < 500) return;
    } catch {}
    await Bun.sleep(1000);
  }
  throw new Error("engine did not answer for the new app");
}

async function addTickSchedule(app: AppRow) {
  const appDb = postgres(pgUrl(app.db_name), { max: 1, onnotice: () => {} });
  let scheduleId: string;
  try {
    const [ep] = await appDb`SELECT id FROM system.endpoints WHERE name = ${TICK_ENDPOINT.name}`;
    const [row] = await appDb`
      INSERT INTO system.schedules (project_id, endpoint_id, cron_expression, timezone, is_active, payload)
      VALUES (${app.project_id}, ${ep.id}, '* * * * *', 'UTC', true, ${appDb.json({ source: "selfhost-sample" })})
      RETURNING id::text`;
    scheduleId = row.id;
  } finally {
    await appDb.end();
  }
  const res = await engineInternal(app, "/internal/schedules/sync", { schedule_id: scheduleId });
  console.log(`- cron every minute → endpoint '${TICK_ENDPOINT.name}' (${res?.result?.action || "synced"})`);
}

async function syncSchedules(slug?: string) {
  const db = registry();
  const slugs = slug ? [slug] : (await db`SELECT slug FROM selfhost_apps ORDER BY slug`).map((r: any) => r.slug);
  await db.end();
  for (const s of slugs) {
    const app = await getApp(s);
    const res = await engineInternal(app, "/internal/schedules/sync", { full_resync: true });
    console.log(`${s}: schedules ${JSON.stringify(res.counts || res)}`);
  }
}

async function list(withStorage: boolean) {
  const db = registry();
  try {
    const apps = await db`SELECT slug, domain, project_id::text, db_name, created_at FROM selfhost_apps ORDER BY slug`;
    if (!apps.length) {
      console.log("No apps yet. Create one with: ./dypai new-app <name>");
      return;
    }
    const rows = [];
    for (const a of apps) {
      let size = "";
      if (withStorage) {
        try { size = humanBytes(await prefixBytes(`${a.project_id}/`)); } catch (e: any) { size = `? (${e?.name || "error"})`; }
      }
      rows.push([a.slug, publicUrl(a.domain), a.project_id, a.db_name, ...(withStorage ? [size] : [])]);
    }
    const head = ["APP", "URL", "PROJECT", "DATABASE", ...(withStorage ? ["FILES"] : [])];
    const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
    const fmt = (r: string[]) => r.map((c, i) => String(c).padEnd(widths[i])).join("  ");
    console.log(fmt(head));
    for (const r of rows) console.log(fmt(r as string[]));
  } finally {
    await db.end();
  }
}

function humanBytes(n: number) {
  if (n < 1024) return `${n} B`;
  const u = ["KB", "MB", "GB", "TB"];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return `${n.toFixed(1)} ${u[i]}`;
}

async function showKeys(slug: string) {
  const app = await getApp(slug);
  console.log(`project_id:   ${app.project_id}`);
  console.log(`anon api key: ${app.api_key}`);
  console.log(`service_role: ${jwt.sign({ role: "service_role", iss: "dypai-selfhost" }, app.jwt_secret, { algorithm: "HS256", expiresIn: "365d" })}`);
  console.log("(service_role is a 1-year admin token: keep it secret, never ship it to a browser)");
}

/** (Re)provision every app's database role; idempotent, run on every `./dypai up`. */
async function tenantRoles(slug?: string) {
  await lockDownPlatformDatabases();
  const db = registry();
  const apps = slug ? await db`SELECT slug, db_name FROM selfhost_apps WHERE slug = ${slug}` : await db`SELECT slug, db_name FROM selfhost_apps ORDER BY slug`;
  await db.end();
  for (const a of apps) {
    const { role, warnings } = await ensureTenantRole({ dbName: a.db_name });
    console.log(`${a.slug}: role ${role} ready${warnings.length ? ` (${warnings.length} warning(s): ${warnings.join("; ")})` : ""}`);
  }
}

// ─── Main ────────────────────────────────────────────────────────────────────

const [cmd, ...rest] = process.argv.slice(2);
try {
  switch (cmd) {
    case "caddyfile": await writeCaddyfile(); break;
    case "cors": await ensureCors(rest.includes("--strict")); break;
    case "storage-check": await storageCheck(); break;
    case "new-app": await newApp(rest); break;
    case "list": await list(rest.includes("--storage")); break;
    case "keys": await showKeys(rest[0]); break;
    case "sync-schedules": await syncSchedules(rest[0]); break;
    case "add-cron": await addTickSchedule(await getApp(rest[0])); break;
    case "tenant-roles": await tenantRoles(rest[0]); break;
    case "mail-test": await (await import("./commands/mail")).mailTest(rest[0]); break;
    case "doctor": await (await import("./commands/doctor")).doctor(rest); break;
    // ./dypai import / export (admin/commands/import.ts)
    case "import-prepare": await importPrepare(rest); break;
    case "import-post-restore": await importPostRestore(rest); break;
    case "import-finish": await importFinish(rest, { writeCaddyfile, getApp, engineInternal, publicUrl }); break;
    case "export-box": await exportBox(rest, { writeCaddyfile, getApp, engineInternal, publicUrl }); break;
    default:
      console.error(`unknown admin command: ${cmd}`);
      process.exit(2);
  }
} catch (error: any) {
  console.error(`error: ${error?.message || error}`);
  process.exit(1);
}
