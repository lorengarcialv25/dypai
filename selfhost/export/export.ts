#!/usr/bin/env bun
/**
 * Export ONE app from DYPAI cloud into a `.dypai` bundle (format v1, see
 * FORMAT.md) that `./dypai import` restores on a self-hosted box.
 *
 * READ-ONLY towards the cloud: SELECTs in READ ONLY sessions, pg_dump, S3
 * GET/LIST/HEAD. Nothing is written anywhere except the output file.
 * The database user needs only: pg_read_all_data + BYPASSRLS (pg_dump refuses
 * tables with row-level security otherwise). No write grant is needed.
 * Zero npm dependencies: needs `bun`, `pg_dump` (>= the server's major) and
 * `tar` on PATH — or use the image in this folder (Dockerfile).
 *
 *   CONTROL_PLANE_DATABASE_URL=postgresql://ro_user:…@host/postgres \
 *   PLATFORM_ENCRYPTION_KEY=…            # Core's ENCRYPTION_KEY (+ PLATFORM_ENCRYPTION_KEYS_PREVIOUS=k1,k2)
 *   PROJECT_DATABASE_URL='postgresql://ro_user:…@{cluster}-rw:5432/{db}'   # {db} → the project's database,
 *       {cluster} → projects.pg_cluster_name (empty = dypai-postgres-free); PROJECT_DATABASE_URL_<CLUSTER>
 *       (e.g. PROJECT_DATABASE_URL_DYPAI_POSTGRES_FREE) overrides the template for one cluster
 *   S3_ENDPOINT=https://<acct>.r2.cloudflarestorage.com S3_ACCESS_KEY_ID=… S3_SECRET_ACCESS_KEY=… [S3_REGION=auto]
 *   [S3_FRONTEND_BUCKET=dypai-frontends]
 *   DYPAI_BUNDLE_PASSPHRASE='at least 12 chars'
 *   [DYPAI_BUNDLE_UPLOAD_URL=<presigned PUT URL>]   upload the bundle there, then delete the local file
 *   bun export.ts --project <uuid> [--out app.dypai] [--no-storage] [--no-frontend]
 *
 * «Llevarte tu app» (Core API, app/services/app_move/) runs this image as a
 * Kubernetes Job per request with DYPAI_BUNDLE_UPLOAD_URL pointing at a private
 * R2 key; the passphrase and the URL come from an ephemeral Secret. Neither is
 * ever printed.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  BUNDLE_FORMAT, BUNDLE_FORMAT_VERSION, EXPORTER_VERSION, checkPassphrase, collectProjectFacts, downloadPrefix,
  platformValue, projectDatabaseUrl, run, s3Client, sealKeys, sha256File, type Manifest, type S3Conf, type Warning,
} from "../admin/commands/bundle.ts";
import { downloadLiveWeb } from "./live-web.ts";

const env = (k: string, d = "") => (process.env[k] ?? d).trim();
const need = (k: string) => { const v = env(k); if (!v) throw new Error(`${k} is required`); return v; };

function args() {
  const a = process.argv.slice(2);
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < a.length; i++) {
    if (!a[i].startsWith("--")) continue;
    const k = a[i].slice(2);
    if (a[i + 1] && !a[i + 1].startsWith("--")) flags[k] = a[++i]; else flags[k] = true;
  }
  return flags;
}

/** One connection, every transaction READ ONLY: the exporter cannot write by construction. */
async function readOnlyDb(url: string) {
  const sql = new Bun.SQL(url, { max: 1, idleTimeout: 30 } as any);
  await sql.unsafe("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY");
  await sql.unsafe("SET statement_timeout = '120s'");
  return sql;
}

async function main() {
  const flags = args();
  const projectId = String(flags.project || "").toLowerCase();
  if (!/^[0-9a-f-]{36}$/.test(projectId)) throw new Error("--project <uuid> is required");
  const passphrase = checkPassphrase(process.env.DYPAI_BUNDLE_PASSPHRASE);
  const platformKeys = [need("PLATFORM_ENCRYPTION_KEY"), ...env("PLATFORM_ENCRYPTION_KEYS_PREVIOUS").split(",")]
    .map((k) => k.trim()).filter(Boolean);
  const s3: S3Conf = {
    endpoint: need("S3_ENDPOINT"), region: env("S3_REGION", "auto"),
    accessKeyId: need("S3_ACCESS_KEY_ID"), secretAccessKey: need("S3_SECRET_ACCESS_KEY"),
  };
  const warnings: Warning[] = [];
  const warn = (code: string, message: string) => { warnings.push({ code, message }); console.warn(`warning [${code}] ${message}`); };

  // ── Control plane ──────────────────────────────────────────────────────────
  const cp = await readOnlyDb(need("CONTROL_PLANE_DATABASE_URL"));
  const [p] = await cp`
    SELECT p.id::text, p.name, p.jwt_secret, p.engine_encryption_key, p.api_key, p.engine_service_key,
           p.engine_url, p.frontend_slug, p.subscription_plan, p.created_at, p.is_active,
           to_jsonb(p)->>'deleted' AS deleted,
           to_jsonb(p)->>'engine_version_id' AS engine_version_id,
           to_jsonb(p)->>'deploy_provider_id' AS deploy_provider_id,
           to_jsonb(p)->>'pg_cluster_name' AS pg_cluster_name
    FROM projects p WHERE p.id = ${projectId}::uuid`;
  if (!p) throw new Error(`project ${projectId} not found in the control plane`);
  if (p.deleted === "true") warn("deleted", "the project is marked deleted in the cloud");
  if (!p.is_active) warn("inactive", "the project is not active in the cloud (paused or blocked)");
  const keys = {
    jwt_secret: platformValue(p.jwt_secret, platformKeys, "jwt_secret"),
    engine_encryption_key: platformValue(p.engine_encryption_key, platformKeys, "engine_encryption_key"),
    api_key: platformValue(p.api_key, platformKeys, "api_key"),
    engine_service_key: platformValue(p.engine_service_key, platformKeys, "engine_service_key"),
  };

  const [dc] = await cp`
    SELECT provider, connection_uri_encrypted, database_name FROM database_credentials
    WHERE project_id_internal = ${projectId}::uuid LIMIT 1`;
  let dbName = `project_${projectId.replace(/-/g, "_")}`;
  if (dc?.connection_uri_encrypted) {
    try {
      const uri = platformValue(dc.connection_uri_encrypted, platformKeys, "connection_uri_encrypted");
      dbName = decodeURIComponent(new URL(uri).pathname.replace(/^\//, "")) || dbName;
    } catch (e: any) { warn("db_uri", `could not read the stored connection URI (${e.message}); using ${dbName}`); }
  }
  if (dc && dc.provider !== "internal") warn("external_db", `the project's database is on provider '${dc.provider}'; PROJECT_DATABASE_URL(_<CLUSTER>) must point at it`);

  const domains = (await cp`
    SELECT domain, status FROM project_domains
    WHERE project_id = ${projectId}::uuid AND (to_jsonb(project_domains)->>'removed_at') IS NULL
    ORDER BY domain`).map((d: any) => ({ domain: String(d.domain), status: String(d.status) }));
  const [fd] = await cp`
    SELECT d.subdomain, d.status, d.live_release_id::text, r.prefix, r.release_key
    FROM frontend_deployments d LEFT JOIN frontend_releases r ON r.id = d.live_release_id
    WHERE d.project_id = ${projectId}::uuid LIMIT 1`;
  let providerKind: string | null = null;
  if (p.deploy_provider_id) {
    try {
      const [dp] = await cp`SELECT kind, supports_ssr FROM deploy_providers WHERE id = ${p.deploy_provider_id}::uuid`;
      providerKind = dp ? String(dp.kind) : null;
    } catch {}
  }
  let engineInfo: Record<string, unknown> | null = null;
  if (p.engine_version_id) {
    try {
      const [ev] = await cp`SELECT to_jsonb(v) AS v FROM engine_versions v WHERE v.id = ${p.engine_version_id}::uuid`;
      engineInfo = ev?.v ?? null;
    } catch {}
  }
  await cp.close();

  // ── Project database: facts (read-only) + pg_dump ──────────────────────────
  // Several clusters in the cloud: the project's own (projects.pg_cluster_name), see projectDatabaseUrl.
  const projectUrl = projectDatabaseUrl(process.env, p.pg_cluster_name, dbName);
  console.log(`- project database ${dbName} in cluster ${p.pg_cluster_name || "(default)"}`);
  const pdb = await readOnlyDb(projectUrl);
  const facts = await collectProjectFacts((t) => pdb.unsafe(t) as any);
  await pdb.close();
  for (const w of facts.warnings) warn(w.code, w.message);

  const work = mkdtempSync(`${env("EXPORT_WORKDIR", tmpdir())}/dypai-export-`);
  try {
    console.log(`- pg_dump ${dbName}`);
    await run(["pg_dump", "--format=custom", "--no-owner", "--compress=6", `--file=${work}/db.dump`, projectUrl]);
    const dumpSha = await sha256File(`${work}/db.dump`);

    // ── Storage: {project_id}/{bucket}/{path} in each bucket's physical bucket ─
    const index: string[] = [];
    const bucketsOut: Manifest["storage"]["buckets"] = [];
    if (!flags["no-storage"]) {
      for (const b of facts.buckets) {
        const prefix = `${projectId}/${b.name}/`;
        console.log(`- storage ${b.provider_bucket}/${prefix}`);
        const got = await downloadPrefix(s3Client(s3, b.provider_bucket), prefix, `${work}/storage/${b.name}`, { withType: true });
        for (const o of got) index.push(JSON.stringify({ bucket: b.name, path: o.rel, size: o.size, content_type: o.content_type, ...(o.file ? { file: o.file } : {}) }));
        const bytes = got.reduce((a, o) => a + o.size, 0);
        bucketsOut.push({ name: b.name, public: b.public, objects: got.length, bytes });
        if (got.length < b.objects) warn("storage_missing", `bucket '${b.name}': ${b.objects} rows in storage.objects but ${got.length} objects in ${b.provider_bucket}`);
      }
    } else {
      warn("storage_skipped", "exported with --no-storage: files are NOT in this bundle");
    }
    writeFileSync(`${work}/storage-index.jsonl`, index.join("\n") + (index.length ? "\n" : ""));

    // ── Frontend: the live immutable release, else the legacy mutable tree ────
    const frontend: Manifest["frontend"] = { present: false, source: null, files: 0, bytes: 0, provider_kind: providerKind, ssr: false };
    if (providerKind === "vercel" || providerKind === "cf_pages") {
      frontend.ssr = true;
      warn("ssr_frontend", `the frontend is hosted on ${providerKind} (SSR); the box only serves static files: rebuild it as a static site (dist/)`);
    }
    if (!flags["no-frontend"] && fd?.subdomain) {
      const bucket = env("S3_FRONTEND_BUCKET", "dypai-frontends");
      const client = s3Client(s3, bucket);
      let got: { rel: string; size: number }[] = [];
      if (fd.prefix) {
        got = await downloadPrefix(client, `${fd.prefix}/`, `${work}/frontend/dist`);
        frontend.source = `r2-release:${fd.release_key}`;
      }
      if (!got.length) {
        const sub = String(fd.subdomain);
        const live = await downloadLiveWeb(
          `${work}/frontend/dist`,
          (skip) => downloadPrefix(client, `${sub}/`, `${work}/frontend/dist`, { skip }),
          (rel) => rel.startsWith("releases/") || rel === ".dypai-live.json",
        );
        got = live.got;
        if (live.left) console.log(`  web: ${got.length} file(s); ${live.left} left over from earlier publishes not taken`);
        frontend.source = got.length ? "r2-legacy-tree" : null;
      }
      frontend.present = got.length > 0;
      frontend.files = got.length;
      frontend.bytes = got.reduce((a, o) => a + o.size, 0);
      if (!frontend.present && !frontend.ssr) warn("no_frontend", `no frontend files found in ${bucket}/${fd.subdomain}/`);
      if (frontend.present && !existsSync(`${work}/frontend/dist/index.html`)) warn("no_index_html", "the frontend has no index.html at its root");
    }

    // ── keys.json (sealed) + manifest ─────────────────────────────────────────
    writeFileSync(`${work}/keys.json`, sealKeys(keys, passphrase, projectId), { mode: 0o600 });
    const slug = String(fd?.subdomain || p.frontend_slug || p.name || "app").toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
    const manifest: Manifest = {
      format: BUNDLE_FORMAT,
      format_version: BUNDLE_FORMAT_VERSION,
      created_at: new Date().toISOString(),
      source: { kind: "cloud", exporter_version: EXPORTER_VERSION, engine: engineInfo },
      project: { id: projectId, name: String(p.name || slug), slug, subscription_plan: p.subscription_plan, created_at: p.created_at ? new Date(p.created_at).toISOString() : null },
      domains: {
        frontend_subdomain: fd?.subdomain ? String(fd.subdomain) : null,
        custom: domains.filter((d) => d.status === "active").map((d) => d.domain),
        engine_url: p.engine_url || null,
      },
      db: {
        file: "db.dump", format: "pg_dump-custom", sha256: dumpSha, size_bytes: statSync(`${work}/db.dump`).size,
        server_version: facts.serverVersion, extensions: facts.extensions, extra_roles: facts.extraRoles,
        applied_migrations: facts.appliedMigrations,
      },
      keys: { file: "keys.json", sealed_with: "scrypt+aes-256-gcm" },
      storage: {
        index: "storage-index.jsonl", buckets: bucketsOut,
        objects: bucketsOut.reduce((a, b) => a + b.objects, 0), bytes: bucketsOut.reduce((a, b) => a + b.bytes, 0),
      },
      frontend,
      features: { ...facts.features, ssr_frontend: frontend.ssr },
      counts: facts.counts,
      warnings,
    };
    writeFileSync(`${work}/manifest.json`, JSON.stringify(manifest, null, 2));

    const out = resolve(String(flags.out || `${slug}-${new Date().toISOString().slice(0, 10)}.dypai`));
    mkdirSync(resolve(out, ".."), { recursive: true });
    // --remove-files: each file leaves the work folder as it enters the
    // archive, so the disk holds about one copy of the app, not two.
    // gzip -1: photos and videos barely shrink, so the fastest level costs
    // little size; the result is still a plain .tar.gz.
    await run(["tar", "--remove-files", "--use-compress-program=gzip -1", "-cf", out, "-C", work, "."]);
    console.log("");
    console.log(`Bundle: ${out} (${(statSync(out).size / 1048576).toFixed(1)} MB)`);
    console.log(`  app ${slug} · ${facts.counts.auth_users} users · ${facts.counts.endpoints} endpoints · ${manifest.storage.objects} files · frontend: ${frontend.source || "none"}`);
    console.log(`  ${warnings.length} warning(s) recorded in manifest.json`);
    console.log("  The bundle contains personal data (users, sessions): treat it like a database backup.");
    const uploadUrl = env("DYPAI_BUNDLE_UPLOAD_URL");
    if (uploadUrl) {
      await upload(out, uploadUrl);
      rmSync(out, { force: true });
      console.log("  uploaded; local copy deleted");
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * PUT the bundle to a presigned URL (single PUT: R2/S3 accept up to 5 GiB).
 * curl streams it from disk, so memory stays flat whatever the size (fetch
 * with a file body held the whole bundle in memory: a 2.5 GB app was
 * OOM-killed at 2 GiB). The URL goes to curl on stdin, never in argv or logs.
 */
async function upload(file: string, url: string) {
  const size = statSync(file).size;
  if (size > 5 * 1024 ** 3 - 1) throw new Error(`bundle is ${(size / 1024 ** 3).toFixed(1)} GiB: over the 5 GiB of a single upload`);
  const config = [
    `url = ${JSON.stringify(url)}`,
    `upload-file = ${JSON.stringify(file)}`,
    `header = "content-type: application/octet-stream"`,
    "fail", "silent", "show-error",
    `retry = 3`, `retry-all-errors`, `retry-delay = 5`,
    `connect-timeout = 30`,
    `write-out = "%{http_code}"`,
    `output = "/dev/null"`,
  ].join("\n");
  const proc = Bun.spawn(["curl", "--config", "-"], { stdin: new Blob([config]), stdout: "pipe", stderr: "pipe" });
  const [status, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  // curl's own message never carries the URL's query (the signature): keep only its first line.
  if (code !== 0) throw new Error(`upload of the bundle failed (HTTP ${status.trim() || "?"}, curl ${code}: ${err.split("\n")[0].replace(/https?:\/\/\S+/g, "<url>").trim()})`);
}

main().catch((e) => {
  console.error(`error: ${e?.message || e}`);
  process.exit(1);
});
