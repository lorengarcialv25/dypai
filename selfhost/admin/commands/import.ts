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
import crypto from "node:crypto";
import { chownSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, statSync } from "node:fs";
import {
  BOX_EXTENSIONS, BUNDLE_FORMAT, BUNDLE_FORMAT_VERSION, EXPORTER_VERSION, STANDARD_ROLES, checkPassphrase,
  collectProjectFacts, downloadPrefix, openKeys, platformSeal, platformValue, s3Client, safeRelPath, sealKeys,
  sha256File, type Manifest, type S3Conf, type StorageIndexEntry,
} from "./bundle.ts";
import { sampleIndexHtml } from "../sample.ts";
import { ensureTenantRole } from "../lib/tenant-role.ts";
import { REGISTERING_TRIGGERS, ensureTriggersTable, holdSchedules, readSchedules, registeringTrigger, type ScheduleState } from "../lib/automations.ts";
import { DomainInputError, planHosts, trustedDomainValue } from "../lib/domains-core.ts";
import {
  CLOUD_FILE_HOSTS, copyFiles, mentionedFiles, moves, publicFilesBase, rewriteDatabase, rewriteFolder, rewriteText, type Move,
} from "../lib/cloud-urls.ts";

// The admin container mounts the package at /selfhost; the admin API (import
// from DYPAI cloud) sets DYPAI_SELFHOST_ROOT to its own mount point.
const ROOT = process.env.DYPAI_SELFHOST_ROOT || "/selfhost";
const ENGINE = "http://engine:8000";

/** Where progress lines go (stdout in ./dypai; the job log in the admin API). */
let say: (line: string) => void = (line) => console.log(line);
export function setImportOutput(fn: (line: string) => void) { say = fn; }

/** The bundle's passphrase: passed in by the admin API, else DYPAI_BUNDLE_PASSPHRASE (./dypai). */
let givenPassphrase: string | null = null;
export function setImportPassphrase(p: string | null) { givenPassphrase = p; }
const bundlePassphrase = () => checkPassphrase(givenPassphrase ?? process.env.DYPAI_BUNDLE_PASSPHRASE);

/** HS256 JWT (what jsonwebtoken would sign), without the dependency: the admin API image lacks it. */
function hs256(payload: Record<string, unknown>, secret: string, ttlSeconds: number): string {
  const now = Math.floor(Date.now() / 1000);
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const head = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ ...payload, iat: now, exp: now + ttlSeconds })}`;
  return `${head}.${crypto.createHmac("sha256", secret).update(head).digest("base64url")}`;
}
const env = (name: string, fallback = ""): string => (process.env[name] ?? fallback).trim();
const pgUrl = (db: string) => `postgresql://postgres:${encodeURIComponent(env("POSTGRES_PASSWORD"))}@postgres:5432/${db}`;
const connect = (db: string) => postgres(pgUrl(db), { max: 1, onnotice: () => {} });
const platformKey = () => env("PLATFORM_ENCRYPTION_KEY");
const boxS3 = (): S3Conf => ({
  // S3_INTERNAL_ENDPOINT: the admin API reaches bundled Garage directly (garage:3900).
  endpoint: env("S3_INTERNAL_ENDPOINT") || env("S3_ENDPOINT"), region: env("S3_REGION", "auto"),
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
  openKeys(readFileSync(`${dir}/keys.json`, "utf8"), bundlePassphrase(), pid);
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
    // A re-import replaces the database: remember which crons the owner has
    // running here, so the update keeps them as they are (admin/lib/automations.ts).
    if (mode === "update") {
      const old = connect(dbName);
      try { writeFileSync(`${dir}/schedules-before.json`, JSON.stringify(await readSchedules(old))); } finally { await old.end(); }
    }
    writeFileSync(`${dir}/plan.env`, [
      `MODE=${mode}`, `SLUG=${slug}`, `DOMAIN=${domain}`, `PROJECT_ID=${pid}`, `DB_NAME=${dbName}`,
      `INCOMING_DB=${incoming}`, `TEMP_ROLES=${created.join(",")}`, `SCHEDULES=${flags["schedules-on"] ? "on" : "held"}`, "",
    ].join("\n"));
    say(`${mode === "update" ? "Updating" : "Importing"} '${m.project.name}' as app '${slug}' (${domain}), project ${pid}`);
    say(`  from ${m.source.kind} export of ${m.created_at} · ${m.counts?.auth_users ?? "?"} users · ${m.storage.objects} files`);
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

/** Column types of the box's app template: "schema.table.column" → first word of the type ("text", "uuid"…). */
function templateColumnTypes(): Map<string, string> {
  const out = new Map<string, string>();
  for (const b of splitDump(readFileSync(`${ROOT}/seed/project-db.sql`, "utf8")).blocks) {
    if (b.type !== "TABLE") continue;
    const body = /\(\n([\s\S]*)\n\);/.exec(b.text)?.[1] || "";
    for (const raw of body.split("\n")) {
      const line = raw.trim().replace(/,$/, "");
      if (!line || /^(CONSTRAINT|PRIMARY|UNIQUE|CHECK|EXCLUDE|FOREIGN)\b/.test(line)) continue;
      const m = /^("[^"]+"|\S+)\s+(\S+)/.exec(line);
      if (m) out.set(`${b.schema}.${unq(b.name)}.${unq(m[1])}`, m[2].toLowerCase());
    }
  }
  return out;
}

/**
 * Older DYPAI cloud projects have `created_by` (and a few `user_id`) columns
 * of type uuid where the current template, and the code that writes them
 * (push: 'selfhost-push'; better-auth ids are not uuids), use text. The cloud
 * fixed this with `ALTER … TYPE text USING …::text` only in projects it
 * re-initialised. Do the same here, for every system/storage column that is
 * uuid in the bundle and text in the template (lossless). Returns what changed.
 */
export async function alignColumnTypes(db: postgres.Sql, template = templateColumnTypes()): Promise<string[]> {
  const cols = await db`
    SELECT table_schema AS s, table_name AS t, column_name AS c
      FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
     WHERE table_schema IN ('system', 'storage') AND t.table_type = 'BASE TABLE' AND c.data_type = 'uuid'`;
  const changed: string[] = [];
  for (const r of cols) {
    if (template.get(`${r.s}.${r.t}.${r.c}`) !== "text") continue;
    const q = (x: string) => `"${String(x).replace(/"/g, '""')}"`;
    try {
      await db.unsafe(`ALTER TABLE ${q(r.s)}.${q(r.t)} ALTER COLUMN ${q(r.c)} TYPE text USING ${q(r.c)}::text`);
      changed.push(`${r.s}.${r.t}.${r.c}`);
    } catch (e: any) {
      say(`    note: ${r.s}.${r.t}.${r.c} stays uuid (${String(e?.message || e).slice(0, 120)}); writes of non-uuid values there will fail`);
    }
  }
  if (changed.length) say(`  schema: ${changed.length} column(s) changed from uuid to text as in this box's template (${changed.join(", ")})`);
  return changed;
}

/**
 * DYPAI cloud puts `public.user_search(text)` in every app database: the
 * connection pooler's password lookup (SECURITY DEFINER, reads pg_shadow).
 * It is infrastructure of the cloud, not part of the app, and a box has no
 * pooler. Restored with --no-privileges it would be executable by everyone,
 * so the per-app SQL role check rightly refuses the database. Drop it, but
 * only that exact function: an app's own `user_search` stays.
 */
export async function dropCloudPoolerLookup(db: postgres.Sql): Promise<boolean> {
  const rows = await db`
    SELECT 1
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = 'user_search'
       AND p.pronargs = 1 AND p.proargtypes[0] = 'pg_catalog.text'::pg_catalog.regtype
       AND p.prosecdef AND p.prosrc ~* '\\mpg_shadow\\M'`;
  if (rows.length) await db.unsafe("DROP FUNCTION public.user_search(text)");
  if (rows.length) say("  removed DYPAI cloud's pooler lookup (not used on this server)");
  return rows.length > 0;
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
    if (m.source.kind === "cloud") await dropCloudPoolerLookup(db);
    await alignColumnTypes(db);
    if (m.source.kind === "cloud" && plan.SCHEDULES !== "on") {
      // Before the database goes live: its crons never run here at the same time as in the cloud.
      const beforeFile = `${dir}/schedules-before.json`;
      const before: ScheduleState[] | null = existsSync(beforeFile) ? JSON.parse(readFileSync(beforeFile, "utf8")) : null;
      writeFileSync(`${dir}/schedules-paused.json`, JSON.stringify(await holdSchedules(db, before)));
    }
    const stats = await planSeedOnTop(db, dir);
    say(`  schema: +${stats.tables} table(s), +${stats.columns} column(s), +${stats.functions} function(s) from this box's app template`);
  } finally {
    await db.end();
  }
  const temp = m0(dir).source.kind === "cloud" ? (plan.TEMP_ROLES || "").split(",").filter(Boolean) : [];
  if (temp.length) {
    const reg = connect("postgres");
    try {
      for (const r of temp) {
        try { await reg.unsafe(`DROP ROLE IF EXISTS "${r}"`); } catch (e: any) { say(`  note: role ${r} kept (${e.message})`); }
      }
    } finally { await reg.end(); }
  }
}

/** Hosts where DYPAI cloud served this app's API (baked into a built frontend). */
export function cloudApiHosts(m: Manifest, pid: string): string[] {
  const hosts = new Set<string>();
  if (m.source.kind === "cloud") {
    hosts.add(`${pid}.dypai.dev`);
    hosts.add(`${pid}.dypai.app`);
  }
  try {
    if (m.domains?.engine_url) hosts.add(new URL(m.domains.engine_url).host);
  } catch {}
  return [...hosts];
}

const TEXT_ASSET = /\.(m?js|cjs|html?|css|json|map|txt|webmanifest|svg)$/i;

/**
 * A frontend built in DYPAI cloud has the cloud API address compiled in, so
 * once moved it would keep reading and writing the cloud copy of the data (and
 * break when the cloud is gone). Point it at this server's API instead. The
 * precompressed copies (.gz/.br) of a rewritten file are removed: they would
 * still hold the old address. Returns how many files changed.
 */
export function repointFrontend(distDir: string, oldHosts: string[], newUrl: string): number {
  const target = new URL(newUrl);
  const httpTo = `${target.protocol}//${target.host}`;
  const wsTo = `${target.protocol === "https:" ? "wss:" : "ws:"}//${target.host}`;
  const pairs: [string, string][] = [];
  for (const h of oldHosts) {
    if (!h || h === target.host) continue;
    pairs.push([`https://${h}`, httpTo], [`http://${h}`, httpTo], [`wss://${h}`, wsTo], [`ws://${h}`, wsTo]);
  }
  if (!pairs.length) return 0;
  let changed = 0;
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const f = `${d}/${e.name}`;
      if (e.isDirectory()) { walk(f); continue; }
      if (!e.isFile() || !TEXT_ASSET.test(e.name)) continue;
      const before = readFileSync(f, "utf8");
      let after = before;
      for (const [from, to] of pairs) after = after.split(from).join(to);
      if (after === before) continue;
      writeFileSync(f, after);
      rmSync(`${f}.gz`, { force: true });
      rmSync(`${f}.br`, { force: true });
      changed++;
    }
  };
  walk(distDir);
  return changed;
}

/** Addresses of the app's files and free web name at the old place → here. */
function fileMoves(m: Manifest, pid: string, domain: string, deps: Deps): Move[] {
  const files = publicFilesBase(deps.publicUrl);
  const list: { from: string; to: string }[] = [];
  if (m.source.kind === "cloud") {
    if (files) for (const h of CLOUD_FILE_HOSTS) list.push({ from: h, to: files });
    const sub = m.domains?.frontend_subdomain;
    if (sub && /^[a-z0-9-]+$/i.test(sub)) list.push({ from: `${sub}.dypai.app`, to: deps.publicUrl(domain) });
  } else if (files && m.domains?.files_url) {
    // From another server: only this app's own files, the ones in the bundle.
    list.push({ from: `${m.domains.files_url}/${pid}`, to: `${files}/${pid}` });
  }
  return moves(list);
}

/**
 * Apps of the same owner link to each other (a shop's email opens the course's
 * login). Remembers which cloud addresses this app had and returns, for the
 * apps moved here before, the ones they had.
 */
async function rememberHosts(m: Manifest, pid: string, deps: Deps): Promise<{ others: Move[]; apps: { slug: string; db_name: string }[] }> {
  if (m.source.kind !== "cloud") return { others: [], apps: [] };
  const reg = connect("dypai_registry");
  try {
    const sub = m.domains?.frontend_subdomain;
    const own = cloudApiHosts(m, pid).map((host) => ({ host, kind: "api" }));
    if (sub && /^[a-z0-9-]+$/i.test(sub)) own.push({ host: `${sub}.dypai.app`, kind: "web" });
    for (const o of own) {
      await reg`INSERT INTO selfhost_moved_hosts (host, project_id, kind) VALUES (${o.host}, ${pid}, ${o.kind})
                ON CONFLICT (host) DO UPDATE SET project_id = EXCLUDED.project_id, kind = EXCLUDED.kind`;
    }
    const rows = await reg`
      SELECT h.host, h.kind, a.domain FROM selfhost_moved_hosts h JOIN selfhost_apps a USING (project_id)
       WHERE h.project_id <> ${pid}::uuid`;
    const apps = await reg`
      SELECT DISTINCT a.slug, a.db_name FROM selfhost_moved_hosts h JOIN selfhost_apps a USING (project_id)
       WHERE h.project_id <> ${pid}::uuid ORDER BY 1`;
    return {
      others: moves(rows.map((r: any) => ({ from: r.host, to: deps.publicUrl(r.kind === "api" ? `api.${r.domain}` : r.domain) }))),
      apps: apps.map((a: any) => ({ slug: a.slug, db_name: a.db_name })),
    };
  } finally {
    await reg.end();
  }
}

/** Forget what the engine cached of an app's endpoints. */
async function dropEndpointCache(a: any) {
  const token = hs256({ role: "service_role", iss: "dypai-selfhost" }, a.jwt_secret, 300);
  for (const path of ["/api/v0/admin/cache/endpoints", "/api/v0/admin/cache/workflows"]) {
    await fetch(`${ENGINE}${path}`, { method: "DELETE", headers: { host: `${a.project_id}.engine.local`, authorization: `Bearer ${token}` } }).catch(() => {});
  }
}

/** The apps moved here before this one: their links to it now open it on this server. */
async function relinkOthers(apps: { slug: string; db_name: string }[], own: Move[], deps: Deps) {
  for (const o of apps) {
    try {
      const db = connect(o.db_name);
      let rows = 0;
      try { rows = (await rewriteDatabase(db, own)).rows; } finally { await db.end(); }
      const files = rewriteFolder(`${ROOT}/apps/${o.slug}/dist`, own);
      if (rows) await dropEndpointCache(await deps.getApp(o.slug));
      if (rows || files) say(`- '${o.slug}' had links to this app: they now open it on this server (${rows} value(s), ${files} web file(s))`);
    } catch (e: any) {
      say(`    note: could not update the links of '${o.slug}' to this app (${String(e?.message || e).slice(0, 160)})`);
    }
  }
}

/** Copies the public files the app mentions and the bundle lacks, then rewrites the old addresses in its data. */
async function moveAddresses(dir: string, m: Manifest, pid: string, dbName: string, domain: string, others: Move[], deps: Deps) {
  const api = deps.publicUrl(`api.${domain}`);
  const cloud = m.source.kind === "cloud";
  const list = moves([...fileMoves(m, pid, domain, deps), ...cloudApiHosts(m, pid).map((h) => ({ from: h, to: api })), ...others]);
  const db = connect(dbName);
  try {
    if (cloud && publicFilesBase(deps.publicUrl)) {
      const dist = m.frontend.present && existsSync(`${dir}/frontend/dist`) ? `${dir}/frontend/dist` : null;
      const { sure, guesses } = await mentionedFiles(db, dist, CLOUD_FILE_HOSTS);
      const bucket = s3Client(boxS3(), env("S3_BUCKET_PUBLIC"));
      const target = {
        exists: (k: string) => bucket.exists(k),
        write: (k: string, body: Uint8Array, type: string | null) => bucket.write(k, body, type ? { type } : {}),
      };
      const source = env("DYPAI_CLOUD_FILES_URL") || `https://${CLOUD_FILE_HOSTS[0]}`;
      if (sure.size) say(`- the app uses ${sure.size} public file(s); copying the ones this server does not have yet`);
      const got = await copyFiles(sure, source, target, (n, total) => say(`    ${n} of ${total}`));
      const extra = await copyFiles(guesses, source, target);
      const copied = got.copied + extra.copied;
      if (copied) say(`- ${copied} public file(s) copied from DYPAI cloud (${((got.bytes + extra.bytes) / 1048576).toFixed(1)} MB)`);
      if (got.missing) say(`    note: ${got.missing} address(es) in the app's data point to files DYPAI cloud no longer has`);
      const failed = [...got.failed, ...extra.failed];
      if (failed.length) {
        say(`    WARNING: ${failed.length} file(s) could not be downloaded (${got.reason || extra.reason}), e.g. ${failed[0]}`);
        say("    Run the same import again now, before anyone uses the app on this server (an import replaces its data).");
      }
    } else if (cloud) {
      say("- external storage: addresses of public files (https://static.dypai.es/…) are kept as they are and stop working when DYPAI cloud closes;");
      say("    publish your bucket and replace them in the app's data");
    }
    const r = await rewriteDatabase(db, list);
    if (r.rows) say(`- data: old addresses now point to this server (${r.rows} value(s) in ${r.columns} column(s))`);
    for (const c of r.refused) say(`    note: could not change the addresses in ${c}`);
    const arts = await db`SELECT manifest::text AS m FROM system.compute_artifacts`.catch(() => [] as any[]);
    if (arts.some((a: any) => rewriteText(a.m, list) !== a.m || CLOUD_FILE_HOSTS.some((h) => a.m.includes(h)))) {
      say("    note: some of the app's compiled code mentions DYPAI cloud addresses: pull the app, replace them and push it again");
    }
  } finally {
    await db.end();
  }
}

// ─── 3. finish ───────────────────────────────────────────────────────────────

export async function importFinish(args: string[], deps: Deps) {
  const dir = bundleDir(args[0]);
  const plan = readPlan(dir);
  const m = readManifest(dir);
  const pid = plan.PROJECT_ID;
  const keys = openKeys(readFileSync(`${dir}/keys.json`, "utf8"), bundlePassphrase(), pid);
  const { SLUG: slug, DOMAIN: domain, DB_NAME: dbName } = plan;
  const pk = platformKey();
  if (!pk) throw new Error("PLATFORM_ENCRYPTION_KEY missing");

  try {
    await applyTenantRole(dbName);
  } catch (e) {
    // A new app is not registered yet: take its database away too, so the
    // import can simply be run again once the reason is fixed.
    if (plan.MODE !== "update") {
      const reg = connect("postgres");
      try { await reg.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`); } finally { await reg.end(); }
      throw new Error(`${(e as Error).message.replace(/ It was restored.*$/, "")} Nothing was installed; you can run the import again.`);
    }
    throw e;
  }

  say("- registry rows + keys (re-encrypted with this server's key)");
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
      // A re-import keeps the app's own domains (./dypai domain) trusted.
      const live = await tx`SELECT host FROM selfhost_domains WHERE app = ${slug} AND status = 'active'`.catch(() => [] as any[]);
      for (const d of live) {
        await tx`INSERT INTO project_domains (project_id, domain) VALUES (${pid}, ${trustedDomainValue(d.host, deps.publicUrl)})
                 ON CONFLICT DO NOTHING`;
      }
      // …and its webs hosted elsewhere (./dypai web-origin).
      const outside = await tx.savepoint((sp) => sp`SELECT origin FROM selfhost_web_origins WHERE app = ${slug}`).catch(() => [] as any[]);
      for (const o of outside) await tx`INSERT INTO project_domains (project_id, domain) VALUES (${pid}, ${o.origin}) ON CONFLICT DO NOTHING`;
    });
  } finally {
    await reg.end();
  }

  // Files: same keys ({project_id}/{bucket}/{path}) in this box's buckets.
  const priv = env("S3_BUCKET_PRIVATE"), pub = env("S3_BUCKET_PUBLIC");
  const publicByBucket = new Map(m.storage.buckets.map((b) => [b.name, b.public]));
  const app = connect(dbName);
  const reg2 = connect("dypai_registry");
  try {
    const rows = await app`SELECT name, public FROM storage.buckets`;
    for (const r of rows) publicByBucket.set(r.name, r.public);
    await app`UPDATE storage.buckets SET provider = 'r2', provider_bucket = CASE WHEN public THEN ${pub} ELSE ${priv} END`;
    const [mainOwn] = await reg2`SELECT host FROM selfhost_domains WHERE app = ${slug} AND status = 'active' AND redirect_to IS NULL ORDER BY host LIMIT 1`.catch(() => [] as any[]);
    await app`UPDATE system.auth_config SET auth_redirect_url = ${deps.publicUrl(mainOwn ? mainOwn.host : domain)}`.catch(() => {});
  } finally {
    await app.end();
    await reg2.end();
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
      // `file`: the object could not sit at its own path on disk (see localPathFor).
      const local = `${dir}/storage/${bucketName}/${o.file ? safeRelPath(o.file) : rel}`;
      await clients[target].write(`${pid}/${bucketName}/${rel}`, Bun.file(local), o.content_type ? { type: o.content_type } : {});
      bytes += statSync(local).size;
    }
    say(`- ${index.length} file(s) copied to this server's storage (${(bytes / 1048576).toFixed(1)} MB)`);
  }

  const { others, apps: movedBefore } = await rememberHosts(m, pid, deps);
  await moveAddresses(dir, m, pid, dbName, domain, others, deps);

  // Frontend: replace apps/<slug>/dist atomically.
  const dist = `${ROOT}/apps/${slug}/dist`;
  if (m.frontend.present && existsSync(`${dir}/frontend/dist`)) {
    mkdirSync(`${ROOT}/apps/${slug}`, { recursive: true });
    rmSync(`${dist}.new`, { recursive: true, force: true });
    cpSync(`${dir}/frontend/dist`, `${dist}.new`, { recursive: true });
    const apiUrl = deps.publicUrl(`api.${domain}`);
    const moved = repointFrontend(`${dist}.new`, cloudApiHosts(m, pid), apiUrl);
    if (moved) say(`- frontend: ${moved} file(s) now call this server (${apiUrl}) instead of DYPAI cloud`);
    const links = rewriteFolder(`${dist}.new`, moves([...fileMoves(m, pid, domain, deps), ...others]));
    if (links) say(`- frontend: ${links} file(s) now show this server's files and web address`);
    rmSync(`${dist}.old`, { recursive: true, force: true });
    if (existsSync(dist)) renameSync(dist, `${dist}.old`);
    renameSync(`${dist}.new`, dist);
    rmSync(`${dist}.old`, { recursive: true, force: true });
    say(`- frontend: ${m.frontend.files} file(s) in selfhost/apps/${slug}/dist`);
  } else if (!existsSync(`${dist}/index.html`)) {
    mkdirSync(dist, { recursive: true });
    writeFileSync(`${dist}/index.html`, sampleIndexHtml(slug, deps.publicUrl(`api.${domain}`)));
    say("- frontend: none in the bundle (placeholder page written)");
  }

  const waiting = await registerCloudDomains(slug, m.domains.custom || []);
  await deps.writeCaddyfile();
  const a = await deps.getApp(slug);
  await waitForApp(pid);

  if (plan.MODE === "update") {
    // Same project, fresh database: drop what the engine cached for it.
    await deps.engineInternal(a, "/api/v0/admin/auth/invalidate", {}).catch(() => {});
    await dropEndpointCache(a);
  }
  if (movedBefore.length) {
    const own = [
      ...fileMoves(m, pid, domain, deps).filter((x) => !CLOUD_FILE_HOSTS.includes(x.from)),
      ...cloudApiHosts(m, pid).map((h) => ({ from: h, to: deps.publicUrl(`api.${domain}`) })),
    ];
    await relinkOthers(movedBefore, moves(own), deps);
  }

  const sched = await deps.engineInternal(a, "/internal/schedules/sync", { full_resync: true }).catch((e: any) => ({ error: e.message }));
  say(`- schedules: ${JSON.stringify(sched.counts || sched)}`);
  const held = m.source.kind === "cloud" && plan.SCHEDULES !== "on";
  const appDb = connect(dbName);
  const regT = connect("dypai_registry");
  let trig = 0, trigErr: string[] = [];
  const heldBots: { endpoint: string; provider: string }[] = [];
  try {
    await ensureTriggersTable(regT);
    const on = new Set((await regT`SELECT endpoint FROM selfhost_triggers_on WHERE project_id = ${pid}::uuid`).map((r: any) => r.endpoint));
    const eps = await appDb`
      SELECT id::text, name, workflow_code FROM system.endpoints
      WHERE is_active AND (workflow_code::text ~ '_trigger' OR workflow_code::text ~ '"webhook"'
                           OR coalesce(workflow::text, '') ~ '_trigger')`;
    for (const ep of eps) {
      // A bot registers this server with its provider (Telegram, Twilio): that would take it from the cloud app.
      const bot = registeringTrigger(ep.workflow_code);
      if (bot && held && !on.has(ep.name)) { heldBots.push({ endpoint: ep.name, provider: REGISTERING_TRIGGERS[bot] }); continue; }
      try {
        await deps.engineInternal(a, "/internal/triggers/sync", { endpoint_id: ep.id }); trig++;
        if (bot) await regT`INSERT INTO selfhost_triggers_on (project_id, endpoint) VALUES (${pid}, ${ep.name}) ON CONFLICT DO NOTHING`;
      } catch (e: any) { trigErr.push(`${ep.name}: ${String(e.message).slice(0, 160)}`); }
    }
  } finally {
    await appDb.end();
    await regT.end();
  }
  say(`- triggers: ${trig} endpoint(s) synced${trigErr.length ? `, ${trigErr.length} failed` : ""}`);
  for (const e of trigErr) say(`    ${e}`);
  const nb = connect(dbName);
  let notes: string[] = [];
  try { notes = await appNotes(nb); } finally { await nb.end(); }
  const pausedFile = `${dir}/schedules-paused.json`;
  const paused: ScheduleState[] = held && existsSync(pausedFile) ? JSON.parse(readFileSync(pausedFile, "utf8")) : [];

  // Report.
  const local = env("BASE_DOMAIN", "localhost") === "localhost";
  say("");
  say(`App '${slug}' ${plan.MODE === "update" ? "updated" : "imported"}.`);
  say(`  Web: ${deps.publicUrl(domain)}`);
  say(`  API: ${deps.publicUrl(`api.${domain}`)}`);
  say("");
  if (local) {
    say("DNS: nothing to do (local mode, *.localhost).");
  } else {
    say("DNS records to create (A → this server's public IP):");
    say(`  ${domain}`);
    say(`  api.${domain}`);
  }
  if (waiting.length) {
    say(`  Its own domain(s) from the cloud, waiting for their DNS: ${waiting.join(", ")}`);
    say("  The day of the switch, point them here (A record → this server's IP): they go live by");
    say(`  themselves within minutes. Records and check: ./dypai domain check ${slug} (or the panel, «Tu dominio»).`);
  }
  if (paused.length || heldBots.length) {
    say("");
    say(`PAUSED on this server: ${paused.length} scheduled task(s) and ${heldBots.length} bot(s). The app in DYPAI cloud`);
    say("still runs them; on in both places they would run twice (e.g. a payment sync, an email).");
    for (const s of paused) say(`  - scheduled task '${s.endpoint}' (${s.cron})`);
    for (const b of heldBots) say(`  - ${b.provider} bot '${b.endpoint}' (still connected to DYPAI cloud)`);
    say("  The day of the switch, switch them off in DYPAI cloud and on here:");
    say(`    ./dypai schedules ${slug} on --all        (one: ./dypai schedules ${slug} on <name>; see them: ./dypai schedules ${slug})`);
    say("  (or ask your AI: tool set_schedules). A re-import keeps what you switched on here.");
    say("  To import with them already on: --schedules-on.");
  }
  if (notes.length) {
    say("");
    say(`To fix in the app (${notes.length}):`);
    for (const n of notes) say(`  - ${n}`);
  }
  const warnings = m.warnings || [];
  if (warnings.length) {
    say("");
    say(`Warnings from the export (${warnings.length}):`);
    for (const w of warnings) say(`  - [${w.code}] ${w.message}`);
  }
}

const AUTH_WRITE = /\b(?:insert\s+into|update|delete\s+from|truncate(?:\s+table)?)\s+(?:only\s+)?"?auth"?\s*\.\s*"?(\w+)"?/i;

/** Every string inside a JSON value (SQL of database steps, code of code steps…). */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => strings(x, out));
  return out;
}

/**
 * Things that worked (or seemed to) in DYPAI cloud and will not here, found
 * by reading the app: told in the import's report, nothing is changed.
 *  - endpoints whose SQL writes the sign-in tables (auth.*): read-only for an
 *    app's SQL on this server (admin/lib/tenant-role.ts);
 *  - the default sign-up role missing from system.roles: every public sign-up
 *    is refused until it exists.
 */
export async function appNotes(db: postgres.Sql): Promise<string[]> {
  const notes: string[] = [];
  const eps = await db`SELECT name, workflow_code, workflow FROM system.endpoints WHERE is_active ORDER BY name`.catch(() => [] as any[]);
  const writers: string[] = [];
  for (const e of eps) {
    const hit = strings([e.workflow_code, e.workflow]).map((t) => AUTH_WRITE.exec(t)).find(Boolean);
    if (hit) writers.push(`${e.name} (auth.${hit[1]})`);
  }
  if (writers.length) {
    notes.push(`${writers.length} endpoint(s) change the sign-in tables with SQL: ${writers.join(", ")}. On this server those tables`
      + " (auth.*) are read-only for the app's SQL, so these calls fail (\"No permission to change 'auth.user'\"). Change users"
      + " through the engine's admin users API instead (/api/v0/admin/users: PUT /users/:id, POST /users/:id/role…), or ask your AI to.");
  }
  const [cfg] = await db`SELECT allow_public_signup, NULLIF(TRIM(default_signup_role), '') AS role FROM system.auth_config WHERE id = 'default'`.catch(() => [] as any[]);
  if (cfg && cfg.allow_public_signup) {
    const roles = (await db`SELECT name FROM system.roles ORDER BY name`.catch(() => [] as any[])).map((r: any) => r.name);
    if (!cfg.role || !roles.includes(cfg.role)) {
      notes.push(`New users cannot sign up: the app's default sign-up role ${cfg.role ? `'${cfg.role}' does not exist` : "is not set"} (it was`
        + ` like this in DYPAI cloud too). Roles of the app: ${roles.join(", ") || "none"}. Create it with a migration, e.g.`
        + ` INSERT INTO system.roles (name, description) VALUES ('${cfg.role || "viewer"}', 'Users who sign up');`
        + " or point system.auth_config.default_signup_role at an existing role.");
    }
  }
  return notes;
}

/**
 * The cloud app's own domains (www.mitienda.com…) become pending own domains
 * here: nothing is served or certified for them until their DNS points at
 * this server, then they go live by themselves (api/src/domains.ts re-checks).
 */
async function registerCloudDomains(slug: string, custom: string[]): Promise<string[]> {
  const base = env("BASE_DOMAIN", "localhost");
  const hosts = custom.map((d) => String(d || "").toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, ""))
    .filter((d) => d && !/\.dypai\.(app|dev)$/.test(d) && d !== base && !d.endsWith(`.${base}`));
  const reg = connect("dypai_registry");
  const added: string[] = [];
  try {
    // mitienda.com + www.mitienda.com in the cloud → mitienda.com main, www redirects (the engine's preference too).
    const typed = hosts.filter((h) => !(h.startsWith("www.") && hosts.includes(h.slice(4))));
    for (const t of typed) {
      let plan;
      try { plan = planHosts(t); } catch (e) { if (e instanceof DomainInputError) continue; throw e; }
      for (const p of plan) {
        const [used] = await reg`
          SELECT 1 FROM selfhost_apps WHERE domain = ${p.host} OR 'api.' || domain = ${p.host}
          UNION ALL SELECT 1 FROM selfhost_domains WHERE host = ${p.host}`;
        if (used) continue;
        await reg`INSERT INTO selfhost_domains (host, app, redirect_to) VALUES (${p.host}, ${slug}, ${p.redirect_to})`;
        added.push(p.host);
      }
    }
    const all = await reg`SELECT host FROM selfhost_domains WHERE app = ${slug} AND status = 'pending' ORDER BY host`;
    return all.map((r: any) => r.host);
  } catch (e: any) {
    say(`  note: could not register the cloud domains (${e?.message || e}); add them with ./dypai domain add ${slug} <domain>`);
    return added;
  } finally {
    await reg.end();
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
    say(`- database role ${role} owns the app's tables`);
    for (const w of warnings || []) say(`    note: ${w}`);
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
  const passphrase = bundlePassphrase();
  const reg = connect("dypai_registry");
  let keysRow: any;
  let own: string[] = [];
  try {
    [keysRow] = await reg`SELECT name, engine_encryption_key, engine_service_key, created_at FROM projects WHERE id = ${a.project_id}::uuid`;
    // Its own domains travel with it (main hosts; the www pair is rebuilt on import).
    own = (await reg`SELECT host FROM selfhost_domains WHERE app = ${a.slug} AND redirect_to IS NULL ORDER BY host`.catch(() => [] as any[])).map((r: any) => r.host);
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
    for (const o of got) index.push(JSON.stringify({ bucket: b.name, path: o.rel, size: o.size, content_type: o.content_type, ...(o.file ? { file: o.file } : {}) }));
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
    domains: { frontend_subdomain: a.slug, custom: own, engine_url: deps.publicUrl(`api.${a.domain}`), files_url: publicFilesBase(deps.publicUrl) },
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
  say(`  ${facts.counts.auth_users} users · ${facts.counts.endpoints} endpoints · ${manifest.storage.objects} files · frontend ${files} file(s)`);
}
