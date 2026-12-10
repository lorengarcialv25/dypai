/**
 * `./dypai import` / `./dypai export` — the admin-container half.
 *
 * The bash half (admin/commands/import.sh) does what needs the Postgres
 * binaries (pg_restore, psql, pg_dump run inside the postgres container) and
 * tar; everything else is here. Steps of an import, in order:
 *
 *   import-prepare <dir>   validate bundle + passphrase, pick slug/domain/db,
 *                          create the empty <db>__incoming and temp roles
 *   (bash)                 pg_restore into <db>__incoming
 *   import-post-restore    strip cloud roles, write seed-ontop.sql (the parts of
 *                          the current app schema the bundle lacks)
 *   (bash)                 psql seed-ontop.sql, swap <db>__incoming → <db>
 *   import-finish <dir>    registry + keys, files, buckets, frontend, Caddy,
 *                          schedules, triggers; DNS + warnings
 *
 * Re-running an import of the same app updates it (same project id → same
 * slug, database, keys).
 */
import postgres from "postgres";
import jwt from "jsonwebtoken";
import { chownSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, statSync } from "node:fs";
import {
  BOX_EXTENSIONS, BUNDLE_FORMAT, BUNDLE_FORMAT_VERSION, EXPORTER_VERSION, STANDARD_ROLES, checkPassphrase,
  collectProjectFacts, downloadPrefix, openKeys, platformSeal, platformValue, s3Client, safeRelPath, sealKeys,
  sha256File, type Manifest, type S3Conf, type StorageIndexEntry,
} from "./bundle.ts";
import { sampleIndexHtml } from "../sample.ts";
import { ensureTenantRole } from "../lib/tenant-role.ts";

const ROOT = "/selfhost";
const ENGINE = "http://engine:8000";
const env = (name: string, fallback = ""): string => (process.env[name] ?? fallback).trim();
const pgUrl = (db: string) => `postgresql://postgres:${encodeURIComponent(env("POSTGRES_PASSWORD"))}@postgres:5432/${db}`;
const connect = (db: string) => postgres(pgUrl(db), { max: 1, onnotice: () => {} });
const platformKey = () => env("PLATFORM_ENCRYPTION_KEY");
const boxS3 = (): S3Conf => ({
  endpoint: env("S3_ENDPOINT"), region: env("S3_REGION", "auto"),
  accessKeyId: env("S3_ACCESS_KEY_ID"), secretAccessKey: env("S3_SECRET_ACCESS_KEY"),
});

export interface Deps {
  writeCaddyfile: () => Promise<void>;
  getApp: (slug: string) => Promise<{ slug: string; domain: string; project_id: string; db_name: string; jwt_secret: string; api_key: string }>;
  engineInternal: (app: any, path: string, body: unknown) => Promise<any>;
  publicUrl: (host: string) => string;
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

/** Only directories under /selfhost/.state/ (where ./dypai unpacks bundles). */
function bundleDir(p: string | undefined): string {
  if (!p || !p.startsWith(`${ROOT}/.state/`) || p.includes("..")) throw new Error(`bad bundle dir: ${p}`);
  return p;
}

function readManifest(dir: string): Manifest {
  const m = JSON.parse(readFileSync(`${dir}/manifest.json`, "utf8")) as Manifest;
  if (m.format !== BUNDLE_FORMAT) throw new Error("not a DYPAI app bundle (manifest.format)");
  if (m.format_version !== BUNDLE_FORMAT_VERSION) {
    throw new Error(`bundle format v${m.format_version}; this box reads v${BUNDLE_FORMAT_VERSION}. Update the box.`);
  }
  if (!/^[0-9a-f-]{36}$/.test(m.project?.id || "")) throw new Error("manifest: bad project id");
  return m;
}

const m0 = (dir: string) => readManifest(dir);
const readPlan = (dir: string): Record<string, string> =>
  Object.fromEntries(readFileSync(`${dir}/plan.env`, "utf8").split("\n").filter(Boolean).map((l) => {
    const i = l.indexOf("=");
    return [l.slice(0, i), l.slice(i + 1)];
  }));

const SLUG_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;

// ─── 1. prepare ──────────────────────────────────────────────────────────────

export async function importPrepare(args: string[]) {
  const { flags, positional } = parseFlags(args);
  const dir = bundleDir(positional[0]);
  const m = readManifest(dir);
  const pid = m.project.id;

  // Integrity + passphrase before touching anything.
  const sha = await sha256File(`${dir}/db.dump`);
  if (sha !== m.db.sha256) throw new Error("db.dump does not match the manifest checksum (corrupted bundle)");
  openKeys(readFileSync(`${dir}/keys.json`, "utf8"), checkPassphrase(process.env.DYPAI_BUNDLE_PASSPHRASE), pid);
  const badExt = (m.db.extensions || []).filter((e) => !BOX_EXTENSIONS.has(e));
  if (badExt.length && !flags.force) {
    throw new Error(`the app uses Postgres extensions this box does not have: ${badExt.join(", ")} (--force to try anyway)`);
  }

  const reg = connect("dypai_registry");
  try {
    const [existing] = await reg`SELECT slug, domain, db_name FROM selfhost_apps WHERE project_id = ${pid}::uuid`;
    let slug: string, domain: string, dbName: string, mode: string;
    if (existing) {
      mode = "update";
      slug = existing.slug;
      if (flags.slug && flags.slug !== slug) throw new Error(`this app is already imported as '${slug}'; re-import keeps that name`);
      domain = String(flags.domain || existing.domain).toLowerCase();
      dbName = existing.db_name;
    } else {
      mode = "new";
      slug = String(flags.slug || m.project.slug || "").toLowerCase();
      if (!SLUG_RE.test(slug)) throw new Error(`app name '${slug}' is not valid here; pass --slug <name> (3-32 chars, a-z 0-9 -)`);
      domain = String(flags.domain || `${slug}.${env("BASE_DOMAIN", "localhost")}`).toLowerCase();
      dbName = `app_${slug.replace(/-/g, "_")}`;
      const [clash] = await reg`SELECT slug FROM selfhost_apps WHERE slug = ${slug} OR db_name = ${dbName}`;
      if (clash) throw new Error(`an app named '${slug}' already exists; pass --slug <other-name>`);
      const [dbClash] = await reg`SELECT 1 FROM pg_database WHERE datname = ${dbName}`;
      if (dbClash) throw new Error(`database ${dbName} already exists (left over?); drop it or pass --slug`);
    }
    if (!/^[a-z0-9.-]+$/.test(domain)) throw new Error(`invalid domain: ${domain}`);
    const [domClash] = await reg`SELECT slug FROM selfhost_apps WHERE domain = ${domain} AND project_id <> ${pid}::uuid`;
    if (domClash) throw new Error(`domain ${domain} is used by app '${domClash.slug}'`);

    const incoming = `${dbName}__incoming`;
    await reg.unsafe(`DROP DATABASE IF EXISTS "${incoming}" WITH (FORCE)`);
    await reg.unsafe(`CREATE DATABASE "${incoming}" TEMPLATE template0 ENCODING 'UTF8'`);

    // Roles the dump grants to that this box does not have: created NOLOGIN for
    // the restore, stripped and dropped right after (import-post-restore).
    const created: string[] = [];
    for (const r of m.db.extra_roles || []) {
      if (STANDARD_ROLES.has(r) || !/^[a-zA-Z_][a-zA-Z0-9_$-]{0,62}$/.test(r)) continue;
      const [has] = await reg`SELECT 1 FROM pg_roles WHERE rolname = ${r}`;
      if (!has) { await reg.unsafe(`CREATE ROLE "${r}" NOLOGIN`); created.push(r); }
    }
    writeFileSync(`${dir}/plan.env`, [
      `MODE=${mode}`, `SLUG=${slug}`, `DOMAIN=${domain}`, `PROJECT_ID=${pid}`, `DB_NAME=${dbName}`,
      `INCOMING_DB=${incoming}`, `TEMP_ROLES=${created.join(",")}`, "",
    ].join("\n"));
    console.log(`${mode === "update" ? "Updating" : "Importing"} '${m.project.name}' as app '${slug}' (${domain}), project ${pid}`);
    console.log(`  from ${m.source.kind} export of ${m.created_at} · ${m.counts?.auth_users ?? "?"} users · ${m.storage.objects} files`);
  } finally {
    await reg.end();
  }
}

// ─── 2. after pg_restore: strip cloud roles, plan seed-on-top ────────────────

interface Block { type: string; name: string; schema: string; text: string }

function splitDump(sqlText: string): { preamble: string; blocks: Block[] } {
  const lines = sqlText.split("\n");
  const header = /^-- (?:Data for )?Name: (.+); Type: ([A-Z ]+); Schema: ([^;]+); Owner: .*$/;
  const blocks: Block[] = [];
  const pre: string[] = [];
  let cur: Block | null = null;
  let buf: string[] = [];
  const flush = () => { if (cur) { cur.text = buf.join("\n"); blocks.push(cur); } buf = []; };
  for (const line of lines) {
    const mm = header.exec(line);
    if (mm) {
      if (cur) { if (buf.length && buf[buf.length - 1] === "--") buf.pop(); } else if (pre.length && pre[pre.length - 1] === "--") pre.pop();
      flush();
      cur = { name: mm[1], type: mm[2], schema: mm[3], text: "" };
      continue;
    }
    (cur ? buf : pre).push(line);
  }
  flush();
  return { preamble: pre.join("\n"), blocks };
}

const unq = (s: string) => s.replace(/"/g, "");
const TABLE_SCOPED = new Set(["CONSTRAINT", "FK CONSTRAINT", "TRIGGER", "POLICY", "DEFAULT", "ROW SECURITY"]);

/**
 * The bundle's schema may be older than this box's app template. Apply, from
 * selfhost/seed/project-db.sql, only what is MISSING: schemas, functions,
 * event triggers and whole tables (with their indexes, constraints, triggers,
 * grants and seed rows), plus missing columns of existing tables. Nothing that
 * already exists is replaced.
 */
async function planSeedOnTop(db: postgres.Sql, dir: string) {
  const { preamble, blocks } = splitDump(readFileSync(`${ROOT}/seed/project-db.sql`, "utf8"));
  const schemas = new Set((await db`SELECT nspname FROM pg_namespace`).map((r: any) => r.nspname));
  const rels = new Set((await db`SELECT n.nspname || '.' || c.relname AS k FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace`).map((r: any) => r.k));
  const funcs = new Set((await db`SELECT n.nspname || '.' || p.proname AS k FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace`).map((r: any) => r.k));
  const evts = new Set((await db`SELECT evtname FROM pg_event_trigger`).map((r: any) => r.evtname));
  const cols = new Set((await db`SELECT table_schema || '.' || table_name || '.' || column_name AS k FROM information_schema.columns`).map((r: any) => r.k));

  const newTables = new Set<string>();
  const newFuncs = new Set<string>();
  const out: string[] = [preamble];
  const stats = { tables: 0, columns: 0, functions: 0, other: 0 };
  // Pass 1: decide which tables/functions are new.
  for (const b of blocks) {
    if (b.type === "TABLE" && !rels.has(`${b.schema}.${unq(b.name)}`)) newTables.add(`${b.schema}.${unq(b.name)}`);
    if (b.type === "FUNCTION") {
      const fn = unq(b.name.split("(")[0]);
      if (!funcs.has(`${b.schema}.${fn}`)) newFuncs.add(`${b.schema}.${fn}`);
    }
  }
  const tableOf = (b: Block): string | null => {
    if (TABLE_SCOPED.has(b.type)) return `${b.schema}.${unq(b.name.split(" ")[0])}`;
    const m = /(?:ALTER TABLE(?: ONLY)?|\bON(?: ONLY)?)\s+((?:"[^"]+"|\w+)\.(?:"[^"]+"|\w+))/.exec(b.text);
    return m ? unq(m[1]) : null;
  };
  for (const b of blocks) {
    let take = false;
    switch (b.type) {
      case "SCHEMA": take = !schemas.has(unq(b.name)); break;
      case "EXTENSION": take = true; break;
      case "FUNCTION": take = newFuncs.has(`${b.schema}.${unq(b.name.split("(")[0])}`); if (take) stats.functions++; break;
      case "EVENT TRIGGER": take = !evts.has(unq(b.name)); break;
      case "VIEW": case "MATERIALIZED VIEW": case "SEQUENCE": take = !rels.has(`${b.schema}.${unq(b.name)}`); break;
      case "TABLE": {
        const key = `${b.schema}.${unq(b.name)}`;
        if (newTables.has(key)) { take = true; stats.tables++; break; }
        // Existing table: add the columns it lacks (a NOT NULL column without
        // default on a non-empty table fails and is skipped by psql).
        const body = /\(\n([\s\S]*)\n\);/.exec(b.text)?.[1] || "";
        for (const raw of body.split("\n")) {
          const line = raw.trim().replace(/,$/, "");
          if (!line || /^(CONSTRAINT|PRIMARY|UNIQUE|CHECK|EXCLUDE|FOREIGN)\b/.test(line)) continue;
          const col = /^("[^"]+"|\S+)/.exec(line)?.[1];
          if (!col || cols.has(`${key}.${unq(col)}`)) continue;
          const qualified = `${b.schema}.${/^[a-z_][a-z0-9_]*$/.test(unq(b.name)) ? unq(b.name) : `"${unq(b.name)}"`}`;
          out.push(`ALTER TABLE ${qualified} ADD COLUMN IF NOT EXISTS ${line};`);
          stats.columns++;
        }
        break;
      }
      case "TABLE DATA": take = newTables.has(`${b.schema}.${unq(b.name)}`); break;
      case "INDEX": case "SEQUENCE OWNED BY": case "SEQUENCE SET": case "COMMENT":
      case "CONSTRAINT": case "FK CONSTRAINT": case "TRIGGER": case "POLICY": case "DEFAULT": case "ROW SECURITY": {
        const t = tableOf(b);
        take = Boolean(t && newTables.has(t));
        break;
      }
      case "ACL": {
        const [kind, ...rest] = b.name.split(" ");
        const obj = unq(rest.join(" ").split("(")[0]);
        take = (kind === "TABLE" && newTables.has(`${b.schema}.${obj}`)) || (kind === "FUNCTION" && newFuncs.has(`${b.schema}.${obj}`));
        break;
      }
      default: take = false;
    }
    if (take) { out.push(b.text); if (!["TABLE", "FUNCTION"].includes(b.type)) stats.other++; }
  }
  writeFileSync(`${dir}/seed-ontop.sql`, out.join("\n") + "\n");
  return stats;
}

export async function importPostRestore(args: string[]) {
  const dir = bundleDir(args[0]);
  const plan = readPlan(dir);
  const db = connect(plan.INCOMING_DB);
  try {
    // Cloud-only roles: revoke everything granted to them in this database
    // (and their policies), then drop the ones created just for the restore.
    // Only for cloud bundles: between boxes, extra roles are the box's own
    // (e.g. per-app SQL roles) and are kept as they come.
    const m = readManifest(dir);
    const strip = m.source.kind === "cloud" ? m.db.extra_roles || [] : [];
    for (const r of strip) {
      const [has] = await db`SELECT 1 FROM pg_roles WHERE rolname = ${r}`;
      if (has) await db.unsafe(`DROP OWNED BY "${r}"`);
    }
    const stats = await planSeedOnTop(db, dir);
    console.log(`  schema: +${stats.tables} table(s), +${stats.columns} column(s), +${stats.functions} function(s) from this box's app template`);
  } finally {
    await db.end();
  }
  const temp = m0(dir).source.kind === "cloud" ? (plan.TEMP_ROLES || "").split(",").filter(Boolean) : [];
  if (temp.length) {
    const reg = connect("postgres");
    try {
      for (const r of temp) {
        try { await reg.unsafe(`DROP ROLE IF EXISTS "${r}"`); } catch (e: any) { console.warn(`  note: role ${r} kept (${e.message})`); }
      }
    } finally { await reg.end(); }
  }
}

// ─── 3. finish ───────────────────────────────────────────────────────────────

export async function importFinish(args: string[], deps: Deps) {
  const dir = bundleDir(args[0]);
  const plan = readPlan(dir);
  const m = readManifest(dir);
  const pid = plan.PROJECT_ID;
  const keys = openKeys(readFileSync(`${dir}/keys.json`, "utf8"), checkPassphrase(process.env.DYPAI_BUNDLE_PASSPHRASE), pid);
  const { SLUG: slug, DOMAIN: domain, DB_NAME: dbName } = plan;
  const pk = platformKey();
  if (!pk) throw new Error("PLATFORM_ENCRYPTION_KEY missing");

  await applyTenantRole(dbName);

  console.log("- registry rows + keys (re-encrypted with this server's key)");
  const reg = connect("dypai_registry");
  try {
    await reg.begin(async (tx) => {
      await tx`
        INSERT INTO projects (id, name, jwt_secret, engine_encryption_key, api_key, engine_service_key,
                              engine_url, frontend_slug, subscription_plan, is_active)
        VALUES (${pid}, ${m.project.name || slug}, ${platformSeal(keys.jwt_secret, pk)}, ${platformSeal(keys.engine_encryption_key, pk)},
                ${platformSeal(keys.api_key, pk)}, ${platformSeal(keys.engine_service_key, pk)},
                ${deps.publicUrl(`api.${domain}`)}, ${slug}, 'selfhost', true)
        ON CONFLICT (id) DO UPDATE SET
          name = EXCLUDED.name, jwt_secret = EXCLUDED.jwt_secret, engine_encryption_key = EXCLUDED.engine_encryption_key,
          api_key = EXCLUDED.api_key, engine_service_key = EXCLUDED.engine_service_key, engine_url = EXCLUDED.engine_url,
          frontend_slug = EXCLUDED.frontend_slug, is_active = true`;
      await tx`
        INSERT INTO database_credentials (project_id_internal, provider, connection_uri_encrypted)
        VALUES (${pid}, 'internal', ${platformSeal(`postgresql://postgres@postgres:5432/${dbName}`, pk)})
        ON CONFLICT (project_id_internal) DO UPDATE SET provider = 'internal', connection_uri_encrypted = EXCLUDED.connection_uri_encrypted`;
      await tx`DELETE FROM project_domains WHERE project_id = ${pid}::uuid`;
      await tx`INSERT INTO project_domains (project_id, domain) VALUES (${pid}, ${domain}), (${pid}, ${`api.${domain}`})`;
      await tx`
        INSERT INTO selfhost_apps (slug, project_id, db_name, domain) VALUES (${slug}, ${pid}, ${dbName}, ${domain})
        ON CONFLICT (project_id) DO UPDATE SET domain = EXCLUDED.domain`;
    });
  } finally {
    await reg.end();
  }

  // Files: same keys ({project_id}/{bucket}/{path}) in this box's buckets.
  const priv = env("S3_BUCKET_PRIVATE"), pub = env("S3_BUCKET_PUBLIC");
  const publicByBucket = new Map(m.storage.buckets.map((b) => [b.name, b.public]));
  const app = connect(dbName);
  try {
    const rows = await app`SELECT name, public FROM storage.buckets`;
    for (const r of rows) publicByBucket.set(r.name, r.public);
    await app`UPDATE storage.buckets SET provider = 'r2', provider_bucket = CASE WHEN public THEN ${pub} ELSE ${priv} END`;
    await app`UPDATE system.auth_config SET auth_redirect_url = ${deps.publicUrl(domain)}`.catch(() => {});
  } finally {
    await app.end();
  }
  const index = existsSync(`${dir}/${m.storage.index}`)
    ? readFileSync(`${dir}/${m.storage.index}`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as StorageIndexEntry)
    : [];
  if (index.length) {
    const clients = { [priv]: s3Client(boxS3(), priv), [pub]: s3Client(boxS3(), pub) };
    let bytes = 0;
    for (const o of index) {
      const bucketName = safeRelPath(o.bucket);
      const rel = safeRelPath(o.path);
      const target = publicByBucket.get(bucketName) ? pub : priv;
      const local = `${dir}/storage/${bucketName}/${rel}`;
      await clients[target].write(`${pid}/${bucketName}/${rel}`, Bun.file(local), o.content_type ? { type: o.content_type } : {});
      bytes += statSync(local).size;
    }
    console.log(`- ${index.length} file(s) copied to this server's storage (${(bytes / 1048576).toFixed(1)} MB)`);
  }

  // Frontend: replace apps/<slug>/dist atomically.
  const dist = `${ROOT}/apps/${slug}/dist`;
  if (m.frontend.present && existsSync(`${dir}/frontend/dist`)) {
    mkdirSync(`${ROOT}/apps/${slug}`, { recursive: true });
    rmSync(`${dist}.new`, { recursive: true, force: true });
    cpSync(`${dir}/frontend/dist`, `${dist}.new`, { recursive: true });
    rmSync(`${dist}.old`, { recursive: true, force: true });
    if (existsSync(dist)) renameSync(dist, `${dist}.old`);
    renameSync(`${dist}.new`, dist);
    rmSync(`${dist}.old`, { recursive: true, force: true });
    console.log(`- frontend: ${m.frontend.files} file(s) in selfhost/apps/${slug}/dist`);
  } else if (!existsSync(`${dist}/index.html`)) {
    mkdirSync(dist, { recursive: true });
    writeFileSync(`${dist}/index.html`, sampleIndexHtml(slug, deps.publicUrl(`api.${domain}`)));
    console.log("- frontend: none in the bundle (placeholder page written)");
  }

  await deps.writeCaddyfile();
  const a = await deps.getApp(slug);
  await waitForApp(pid);

  if (plan.MODE === "update") {
    // Same project, fresh database: drop what the engine cached for it.
    await deps.engineInternal(a, "/api/v0/admin/auth/invalidate", {}).catch(() => {});
    const token = jwt.sign({ role: "service_role", iss: "dypai-selfhost" }, a.jwt_secret, { algorithm: "HS256", expiresIn: "5m" });
    for (const path of ["/api/v0/admin/cache/endpoints", "/api/v0/admin/cache/workflows"]) {
      await fetch(`${ENGINE}${path}`, { method: "DELETE", headers: { host: `${pid}.engine.local`, authorization: `Bearer ${token}` } }).catch(() => {});
    }
  }

  const sched = await deps.engineInternal(a, "/internal/schedules/sync", { full_resync: true }).catch((e: any) => ({ error: e.message }));
  console.log(`- schedules: ${JSON.stringify(sched.counts || sched)}`);
  const appDb = connect(dbName);
  let trig = 0, trigErr: string[] = [];
  try {
    const eps = await appDb`
      SELECT id::text, name FROM system.endpoints
      WHERE is_active AND (workflow_code::text ~ '_trigger' OR workflow_code::text ~ '"webhook"'
                           OR coalesce(workflow::text, '') ~ '_trigger')`;
    for (const ep of eps) {
      try { await deps.engineInternal(a, "/internal/triggers/sync", { endpoint_id: ep.id }); trig++; }
      catch (e: any) { trigErr.push(`${ep.name}: ${String(e.message).slice(0, 160)}`); }
    }
  } finally {
    await appDb.end();
  }
  console.log(`- triggers: ${trig} endpoint(s) synced${trigErr.length ? `, ${trigErr.length} failed` : ""}`);
  for (const e of trigErr) console.log(`    ${e}`);

  // Report.
  const local = env("BASE_DOMAIN", "localhost") === "localhost";
  console.log("");
  console.log(`App '${slug}' ${plan.MODE === "update" ? "updated" : "imported"}.`);
  console.log(`  Web: ${deps.publicUrl(domain)}`);
  console.log(`  API: ${deps.publicUrl(`api.${domain}`)}`);
  console.log("");
  if (local) {
    console.log("DNS: nothing to do (local mode, *.localhost).");
  } else {
    console.log("DNS records to create (A → this server's public IP):");
    console.log(`  ${domain}`);
    console.log(`  api.${domain}`);
  }
  if (m.domains.custom.length) {
    console.log(`  In the cloud this app also answered on: ${m.domains.custom.join(", ")}`);
    console.log("  To keep one of them, point its DNS here and re-run the import with --domain <that domain>.");
  }
  const warnings = m.warnings || [];
  if (warnings.length) {
    console.log("");
    console.log(`Warnings from the export (${warnings.length}):`);
    for (const w of warnings) console.log(`  - [${w.code}] ${w.message}`);
  }
}

/**
 * Hand the app's tables to its tenant SQL role (hardening track:
 * admin/lib/tenant-role.ts, PROJECT_SQL_ROLE_MODE=enforce). A refusal (C/untrusted functions,
 * dblink, unknown event triggers) stops the import with the reason.
 */
async function applyTenantRole(dbName: string) {
  try {
    const { role, warnings } = await ensureTenantRole({ dbName });
    console.log(`- database role ${role} owns the app's tables`);
    for (const w of warnings || []) console.log(`    note: ${w}`);
  } catch (e: any) {
    throw new Error(
      `this app's database cannot run under its own SQL role: ${e?.message || e}. ` +
      "It was restored but the engine will not be able to use it; fix the reason above and re-run the import.",
    );
  }
}

async function waitForApp(pid: string) {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${ENGINE}/api/v0/_platform/status`, { headers: { host: `${pid}.engine.local` } });
      if (res.status < 500) return;
    } catch {}
    await Bun.sleep(1000);
  }
  throw new Error("engine did not answer for the imported app");
}

// ─── Export from this box (same format) ──────────────────────────────────────

export async function exportBox(args: string[], deps: Deps) {
  const dir = bundleDir(args[1]);
  const a = await deps.getApp(args[0]);
  const passphrase = checkPassphrase(process.env.DYPAI_BUNDLE_PASSPHRASE);
  const reg = connect("dypai_registry");
  let keysRow: any;
  try {
    [keysRow] = await reg`SELECT name, engine_encryption_key, engine_service_key, created_at FROM projects WHERE id = ${a.project_id}::uuid`;
  } finally { await reg.end(); }
  const pk = [platformKey()];
  const keys = {
    jwt_secret: a.jwt_secret,
    engine_encryption_key: platformValue(keysRow.engine_encryption_key, pk, "engine_encryption_key"),
    api_key: a.api_key,
    engine_service_key: platformValue(keysRow.engine_service_key, pk, "engine_service_key"),
  };
  const db = connect(a.db_name);
  const facts = await collectProjectFacts((t) => db.unsafe(t) as any);
  await db.end();

  const index: string[] = [];
  const buckets: Manifest["storage"]["buckets"] = [];
  for (const b of facts.buckets) {
    const got = await downloadPrefix(s3Client(boxS3(), b.provider_bucket), `${a.project_id}/${b.name}/`, `${dir}/storage/${b.name}`, { withType: true });
    for (const o of got) index.push(JSON.stringify({ bucket: b.name, path: o.rel, size: o.size, content_type: o.content_type }));
    buckets.push({ name: b.name, public: b.public, objects: got.length, bytes: got.reduce((s, o) => s + o.size, 0) });
  }
  writeFileSync(`${dir}/storage-index.jsonl`, index.join("\n") + (index.length ? "\n" : ""));

  const dist = `${ROOT}/apps/${a.slug}/dist`;
  let files = 0, bytes = 0;
  if (existsSync(`${dist}/index.html`)) {
    cpSync(dist, `${dir}/frontend/dist`, { recursive: true });
    const walk = (p: string) => { for (const e of new Bun.Glob("**/*").scanSync({ cwd: p, onlyFiles: true })) { files++; bytes += statSync(`${p}/${e}`).size; } };
    walk(`${dir}/frontend/dist`);
  }
  writeFileSync(`${dir}/keys.json`, sealKeys(keys, passphrase, a.project_id), { mode: 0o600 });
  const manifest: Manifest = {
    format: BUNDLE_FORMAT,
    format_version: BUNDLE_FORMAT_VERSION,
    created_at: new Date().toISOString(),
    source: { kind: "selfhost", exporter_version: EXPORTER_VERSION, engine: null },
    project: { id: a.project_id, name: String(keysRow.name || a.slug), slug: a.slug, subscription_plan: "selfhost", created_at: keysRow.created_at ? new Date(keysRow.created_at).toISOString() : null },
    domains: { frontend_subdomain: a.slug, custom: [a.domain], engine_url: deps.publicUrl(`api.${a.domain}`) },
    db: {
      file: "db.dump", format: "pg_dump-custom", sha256: await sha256File(`${dir}/db.dump`), size_bytes: statSync(`${dir}/db.dump`).size,
      server_version: facts.serverVersion, extensions: facts.extensions, extra_roles: facts.extraRoles, applied_migrations: facts.appliedMigrations,
    },
    keys: { file: "keys.json", sealed_with: "scrypt+aes-256-gcm" },
    storage: { index: "storage-index.jsonl", buckets, objects: buckets.reduce((s, b) => s + b.objects, 0), bytes: buckets.reduce((s, b) => s + b.bytes, 0) },
    frontend: { present: files > 0, source: files ? "selfhost-dist" : null, files, bytes, provider_kind: null, ssr: false },
    features: facts.features,
    counts: facts.counts,
    // Cloud-only features are already unavailable on a box: keep only what
    // still matters when moving between boxes.
    warnings: facts.warnings.filter((w) => ["webhooks", "provider_triggers", "auth_email", "managed_ai", "npm_imports"].includes(w.code)),
  };
  writeFileSync(`${dir}/manifest.json`, JSON.stringify(manifest, null, 2));
  // Files written here belong to root (container); hand them back to the owner
  // of the folder so ./dypai can tar and delete them without sudo.
  const { uid, gid } = statSync(dir);
  chownSync(dir, uid, gid);
  for (const e of new Bun.Glob("**/*").scanSync({ cwd: dir, onlyFiles: false, dot: true })) chownSync(`${dir}/${e}`, uid, gid);
  console.log(`  ${facts.counts.auth_users} users · ${facts.counts.endpoints} endpoints · ${manifest.storage.objects} files · frontend ${files} file(s)`);
}
