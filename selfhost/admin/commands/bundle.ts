/**
 * DYPAI app bundle (`.dypai`), format v1 — shared by the cloud exporter
 * (selfhost/export/export.ts, runs anywhere with Bun) and the box
 * (`./dypai import` / `./dypai export`, runs in the admin container).
 *
 * ZERO dependencies on purpose (node:crypto + Bun built-ins only): the
 * exporter must run outside the engine image. See selfhost/export/FORMAT.md.
 */
import crypto from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const BUNDLE_FORMAT = "dypai-app-bundle";
export const BUNDLE_FORMAT_VERSION = 1;
export const EXPORTER_VERSION = "1.0.0";

// ─── Fernet (byte-compatible with Python cryptography.fernet) ─────────────────
// Core stores project secrets as Fernet(json.dumps(value)) under
// PLATFORM_ENCRYPTION_KEY; the engine stores credentials as
// Fernet(json.dumps(data)) under the project's engine_encryption_key.

const b64urlDecode = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
const b64urlEncode = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_");

function fernetParts(key: string) {
  const raw = b64urlDecode(key.trim());
  if (raw.length !== 32) throw new Error("Fernet key must be 32 bytes (urlsafe base64)");
  return { signing: raw.subarray(0, 16), encryption: raw.subarray(16) };
}

export function looksLikeFernet(token: string): boolean {
  try {
    const buf = b64urlDecode(token);
    return buf.length >= 57 && buf[0] === 0x80;
  } catch {
    return false;
  }
}

export function fernetEncrypt(plain: string, key: string): string {
  const { signing, encryption } = fernetParts(key);
  const iv = crypto.randomBytes(16);
  const ts = Buffer.alloc(8);
  ts.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000)));
  const cipher = crypto.createCipheriv("aes-128-cbc", encryption, iv);
  const ct = Buffer.concat([cipher.update(Buffer.from(plain, "utf8")), cipher.final()]);
  const body = Buffer.concat([Buffer.from([0x80]), ts, iv, ct]);
  const mac = crypto.createHmac("sha256", signing).update(body).digest();
  return b64urlEncode(Buffer.concat([body, mac]));
}

/** Tries every key (MultiFernet semantics). Throws if none matches. */
export function fernetDecrypt(token: string, keys: string[]): string {
  const buf = b64urlDecode(token.trim());
  if (buf.length < 57 || buf[0] !== 0x80) throw new Error("not a Fernet token");
  const body = buf.subarray(0, buf.length - 32);
  const mac = buf.subarray(buf.length - 32);
  for (const key of keys) {
    const { signing, encryption } = fernetParts(key);
    const expected = crypto.createHmac("sha256", signing).update(body).digest();
    if (!crypto.timingSafeEqual(expected, mac)) continue;
    const iv = body.subarray(9, 25);
    const decipher = crypto.createDecipheriv("aes-128-cbc", encryption, iv);
    return Buffer.concat([decipher.update(body.subarray(25)), decipher.final()]).toString("utf8");
  }
  throw new Error("Fernet token does not match any of the given keys");
}

/** Core's decrypt_data(): Fernet → json.loads. Plain (legacy) values pass through. */
export function platformValue(stored: string | null | undefined, keys: string[], field: string): string {
  if (!stored) throw new Error(`${field} is empty`);
  if (!looksLikeFernet(stored)) return stored;
  let plain: string;
  try {
    plain = fernetDecrypt(stored, keys);
  } catch (e: any) {
    throw new Error(`cannot decrypt ${field}: ${e?.message || e} (wrong PLATFORM_ENCRYPTION_KEY?)`);
  }
  try {
    const parsed = JSON.parse(plain);
    return typeof parsed === "string" ? parsed : plain;
  } catch {
    return plain;
  }
}
/** What Core's encrypt_data(str) writes. */
export const platformSeal = (value: string, key: string) => fernetEncrypt(JSON.stringify(value), key);

// ─── keys.json: scrypt + AES-256-GCM under a passphrase ───────────────────────

export interface BundleKeys {
  jwt_secret: string;
  engine_encryption_key: string;
  api_key: string;
  engine_service_key: string;
}

const SCRYPT = { N: 2 ** 17, r: 8, p: 1, maxmem: 512 * 1024 * 1024 };

function deriveKey(passphrase: string, salt: Buffer, N: number, r: number, p: number): Buffer {
  return crypto.scryptSync(passphrase.normalize("NFC"), salt, 32, { N, r, p, maxmem: SCRYPT.maxmem });
}

export function checkPassphrase(passphrase: string | undefined): string {
  const p = (passphrase || "").trim();
  if (p.length < 12) throw new Error("bundle passphrase missing or shorter than 12 characters (DYPAI_BUNDLE_PASSPHRASE)");
  return p;
}

export function sealKeys(keys: BundleKeys, passphrase: string, projectId: string): string {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const aad = `dypai-bundle-keys:v1:${projectId}`;
  const key = deriveKey(passphrase, salt, SCRYPT.N, SCRYPT.r, SCRYPT.p);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([cipher.update(JSON.stringify(keys), "utf8"), cipher.final()]);
  return JSON.stringify({
    format: "dypai-sealed",
    v: 1,
    kdf: { name: "scrypt", N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: salt.toString("base64") },
    cipher: { name: "aes-256-gcm", iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64") },
    aad,
    ciphertext: ct.toString("base64"),
  }, null, 2);
}

export function openKeys(sealed: string, passphrase: string, projectId: string): BundleKeys {
  const env = JSON.parse(sealed);
  if (env.format !== "dypai-sealed" || env.v !== 1 || env.kdf?.name !== "scrypt" || env.cipher?.name !== "aes-256-gcm") {
    throw new Error("keys.json: unknown envelope");
  }
  const aad = `dypai-bundle-keys:v1:${projectId}`;
  if (env.aad !== aad) throw new Error("keys.json belongs to another project");
  const key = deriveKey(passphrase, Buffer.from(env.kdf.salt, "base64"), env.kdf.N, env.kdf.r, env.kdf.p);
  // Full 16-byte tag only: Node would otherwise accept a truncated one.
  const tag = Buffer.from(env.cipher.tag, "base64");
  if (tag.length !== 16) throw new Error("keys.json: bad authentication tag");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(env.cipher.iv, "base64"), { authTagLength: 16 });
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(tag);
  let plain: string;
  try {
    plain = Buffer.concat([decipher.update(Buffer.from(env.ciphertext, "base64")), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("wrong passphrase (or keys.json was altered)");
  }
  const keys = JSON.parse(plain) as BundleKeys;
  for (const k of ["jwt_secret", "engine_encryption_key", "api_key", "engine_service_key"] as const) {
    if (!keys[k]) throw new Error(`keys.json: ${k} missing`);
  }
  return keys;
}

// ─── Manifest ────────────────────────────────────────────────────────────────

export interface Warning { code: string; message: string }

/**
 * `file` (optional): where the bytes are inside `storage/<bucket>/`, when not at
 * `path`. Object storage allows a key that is both a file and a "folder"
 * (`a.pdf` and `a.pdf/1.pdf`); a disk does not, so those go elsewhere.
 */
export interface StorageIndexEntry { bucket: string; path: string; size: number; content_type?: string; file?: string }

export interface Manifest {
  format: typeof BUNDLE_FORMAT;
  format_version: number;
  created_at: string;
  source: { kind: "cloud" | "selfhost"; exporter_version: string; engine?: Record<string, unknown> | null };
  project: { id: string; name: string; slug: string; subscription_plan?: string | null; created_at?: string | null };
  domains: { frontend_subdomain: string | null; custom: string[]; engine_url: string | null; files_url?: string | null };
  db: {
    file: "db.dump";
    format: "pg_dump-custom";
    sha256: string;
    size_bytes: number;
    server_version: string;
    extensions: string[];
    /** Roles that own privileges/policies in the dump besides the standard ones. */
    extra_roles: string[];
    applied_migrations: string[];
  };
  keys: { file: "keys.json"; sealed_with: "scrypt+aes-256-gcm" };
  storage: { index: "storage-index.jsonl"; buckets: { name: string; public: boolean; objects: number; bytes: number }[]; objects: number; bytes: number };
  frontend: { present: boolean; source: string | null; files: number; bytes: number; provider_kind: string | null; ssr: boolean };
  features: Record<string, boolean | string[]>;
  counts: Record<string, number>;
  warnings: Warning[];
}

export const STANDARD_ROLES = new Set(["postgres", "anon", "authenticated", "service_role", "authenticator", "pg_database_owner"]);
/** Extensions the box's Postgres image (pgvector/pgvector:pg17) ships. */
export const BOX_EXTENSIONS = new Set([
  "plpgsql", "vector", "citext", "pgcrypto", "uuid-ossp", "pg_trgm", "btree_gin", "btree_gist", "hstore",
  "unaccent", "fuzzystrmatch", "intarray", "ltree", "cube", "earthdistance", "tablefunc", "pg_stat_statements",
  "tsm_system_rows", "dict_int", "isn", "seg", "lo", "pgrowlocks", "pgstattuple", "bloom", "postgres_fdw",
]);

// ─── Facts about a project database (cloud or box) ───────────────────────────

export type Query = (text: string) => Promise<any[]>;

async function tryRows(q: Query, text: string): Promise<any[] | null> {
  try { return await q(text); } catch { return null; }
}

const asJson = (v: unknown) => (typeof v === "string" ? (() => { try { return JSON.parse(v); } catch { return v; } })() : v);

function walkNodes(workflow: any, visit: (node: any) => void) {
  const w = asJson(workflow);
  if (!w || typeof w !== "object") return;
  const nodes = Array.isArray(w.nodes) ? w.nodes : [];
  for (const n of nodes) if (n && typeof n === "object") visit(n);
}
const nodeType = (n: any) => String(n.node_type || n.type || n.function || "").toLowerCase().replace(/[.\-]/g, "_");

export interface ProjectFacts {
  serverVersion: string;
  extensions: string[];
  extraRoles: string[];
  appliedMigrations: string[];
  buckets: { id: string; name: string; public: boolean; provider_bucket: string; objects: number; bytes: number }[];
  features: Record<string, boolean | string[]>;
  counts: Record<string, number>;
  warnings: Warning[];
}

export async function collectProjectFacts(q: Query): Promise<ProjectFacts> {
  const warnings: Warning[] = [];
  const warn = (code: string, message: string) => warnings.push({ code, message });
  const counts: Record<string, number> = {};
  const one = async (key: string, text: string) => {
    const r = await tryRows(q, text);
    counts[key] = r ? Number(r[0]?.n ?? 0) : 0;
  };

  const [ver] = await q("SELECT current_setting('server_version') AS v");
  const extensions = (await q("SELECT extname FROM pg_extension ORDER BY extname")).map((r) => String(r.extname));
  const roles = await q(`
    SELECT DISTINCT r.rolname FROM (
      SELECT (aclexplode(relacl)).grantee AS g FROM pg_class WHERE relacl IS NOT NULL
      UNION SELECT (aclexplode(nspacl)).grantee FROM pg_namespace WHERE nspacl IS NOT NULL
      UNION SELECT (aclexplode(proacl)).grantee FROM pg_proc WHERE proacl IS NOT NULL
      UNION SELECT (aclexplode(typacl)).grantee FROM pg_type WHERE typacl IS NOT NULL
      UNION SELECT (aclexplode(defaclacl)).grantee FROM pg_default_acl
      UNION SELECT defaclrole FROM pg_default_acl
      UNION SELECT unnest(polroles) FROM pg_policy
    ) x JOIN pg_roles r ON r.oid = x.g ORDER BY 1`);
  const extraRoles = roles.map((r) => String(r.rolname)).filter((r) => !STANDARD_ROLES.has(r) && !r.startsWith("pg_"));
  const migrations = (await tryRows(q, "SELECT * FROM system.applied_migrations ORDER BY 1")) || [];
  const appliedMigrations = migrations.map((m) => String(m.name ?? m.migration ?? m.id ?? Object.values(m)[0]));

  await one("auth_users", `SELECT count(*) AS n FROM auth."user"`);
  await one("auth_sessions_active", `SELECT count(*) AS n FROM auth.session WHERE "expiresAt" > now()`);
  await one("endpoints", "SELECT count(*) AS n FROM system.endpoints");
  await one("endpoints_active", "SELECT count(*) AS n FROM system.endpoints WHERE is_active");
  await one("schedules_active", "SELECT count(*) AS n FROM system.schedules WHERE is_active");
  await one("credentials", "SELECT count(*) AS n FROM system.credentials");
  await one("webhooks_active", "SELECT count(*) AS n FROM system.webhooks WHERE is_active");
  await one("public_tables", "SELECT count(*) AS n FROM pg_tables WHERE schemaname = 'public'");
  await one("compute_artifacts", "SELECT count(*) AS n FROM system.compute_artifacts WHERE status = 'ready'");

  const bucketRows = (await tryRows(q, `
    SELECT b.id::text, b.name, b.public, b.provider_bucket,
           count(o.id)::bigint AS objects, coalesce(sum(o.size), 0)::bigint AS bytes
    FROM storage.buckets b LEFT JOIN storage.objects o ON o.bucket_id = b.id
    GROUP BY b.id ORDER BY b.name`)) || [];
  const buckets = bucketRows.map((b) => ({
    id: String(b.id), name: String(b.name), public: Boolean(b.public), provider_bucket: String(b.provider_bucket),
    objects: Number(b.objects), bytes: Number(b.bytes),
  }));
  counts.storage_objects = buckets.reduce((a, b) => a + b.objects, 0);

  // Endpoints: walk the executable workflow for things only the cloud has.
  const endpoints = (await tryRows(q, "SELECT name, is_active, workflow_code, workflow, execution_config FROM system.endpoints")) || [];
  const npm: string[] = [], managedAi: string[] = [], mail: string[] = [], pdf: string[] = [], compute: string[] = [], triggers: string[] = [];
  for (const ep of endpoints) {
    const name = String(ep.name);
    const text = JSON.stringify([ep.workflow_code, ep.workflow, ep.execution_config]);
    if (/["'`]npm:|\bnpm:[@a-z]/i.test(text)) npm.push(name);
    if (/artifactHash|compute_artifact|"runtime"\s*:\s*"(deno|compute|cf)/i.test(text)) compute.push(name);
    walkNodes(ep.workflow_code, (n) => {
      const t = nodeType(n);
      const p = (n.parameters && typeof n.parameters === "object") ? n.parameters : {};
      if ((t === "agent" || t === "agent_workspace") && (!p.provider || p.provider === "openrouter")) managedAi.push(name);
      if ((t === "image_generation" || t === "audio_transcription") && !p.credential_id && !p.credential) managedAi.push(name);
      if (t === "dypai_mail") mail.push(name);
      if (t === "pdf_render" || t === "docx_render_template") pdf.push(name);
      if (t.endsWith("_trigger") && t !== "schedule_trigger" && t !== "webhook_trigger") triggers.push(`${name} (${t})`);
    });
  }
  const uniq = (a: string[]) => [...new Set(a)];
  const providers = (await tryRows(q, "SELECT provider, enabled, config FROM system.auth_providers WHERE enabled")) || [];
  const managedOauth = providers.filter((p) => asJson(p.config)?.managed === true).map((p) => String(p.provider));
  const [authCfg] = (await tryRows(q, "SELECT to_jsonb(c) AS c FROM system.auth_config c LIMIT 1")) || [];
  const ac = asJson(authCfg?.c) || {};
  const smtpHost = String(ac.smtp_host || "");
  const managedAuthEmail = !smtpHost || smtpHost === "smtp.resend.com";
  const webhooks = ((await tryRows(q, "SELECT name, provider FROM system.webhooks WHERE is_active ORDER BY name")) || [])
    .map((w) => `${w.name}${w.provider ? ` (${w.provider})` : ""}`);

  const features: Record<string, boolean | string[]> = {
    uses_npm: uniq(npm),
    uses_compute: counts.compute_artifacts > 0 ? uniq([...compute, `${counts.compute_artifacts} compute artifact(s)`]) : uniq(compute),
    uses_managed_ai: uniq(managedAi),
    uses_dypai_mail: uniq(mail),
    uses_managed_pdf: uniq(pdf),
    uses_managed_oauth: managedOauth,
    uses_managed_auth_email: managedAuthEmail && counts.auth_users > 0,
    provider_triggers: uniq(triggers),
    webhooks,
  };

  if ((features.uses_npm as string[]).length) warn("npm_imports", `Endpoints import npm: packages and will fail in the box: ${(features.uses_npm as string[]).join(", ")}`);
  // uses_compute stays in the manifest as a fact, without a warning: the box
  // runs those endpoints' code in its own jsrunner (checked with a real cloud
  // export, 12-dic-2026).
  if ((features.uses_managed_ai as string[]).length) warn("managed_ai", `AI nodes use DYPAI-managed AI; give them your own key (credential) or they fail: ${(features.uses_managed_ai as string[]).join(", ")}`);
  if ((features.uses_dypai_mail as string[]).length) warn("dypai_mail", `Endpoints send mail with DYPAI Mail (cloud only); switch them to SMTP/Resend: ${(features.uses_dypai_mail as string[]).join(", ")}`);
  if ((features.uses_managed_pdf as string[]).length) warn("managed_pdf", `Endpoints use the managed PDF/DOCX renderer (off in the box): ${(features.uses_managed_pdf as string[]).join(", ")}`);
  if (managedOauth.length) warn("managed_oauth", `Sign-in with ${managedOauth.join(", ")} used DYPAI's shared OAuth app; create your own OAuth app and save it as a credential`);
  if (features.uses_managed_auth_email) warn("auth_email", "Auth emails (verify, reset password, magic link) were sent by DYPAI; configure SMTP for this app or they will not be sent");
  if (webhooks.length) warn("webhooks", `Webhook URLs change to https://api.<new domain>/api/v0/webhooks/<name>; update them at each provider: ${webhooks.join(", ")}`);
  if ((features.provider_triggers as string[]).length) warn("provider_triggers", `On import these triggers re-register their webhook with the provider (the cloud copy stops receiving events): ${(features.provider_triggers as string[]).join(", ")}`);
  const missingExt = extensions.filter((e) => !BOX_EXTENSIONS.has(e));
  if (missingExt.length) warn("extensions", `Postgres extensions not available in the box (the restore will FAIL): ${missingExt.join(", ")}`);
  if (extraRoles.length) warn("db_roles", `Cloud-only database roles are stripped on import: ${extraRoles.join(", ")}`);

  return { serverVersion: String(ver?.v || ""), extensions, extraRoles, appliedMigrations, buckets, features, counts, warnings };
}

// ─── Small file helpers ──────────────────────────────────────────────────────

export async function sha256File(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  const stream = Bun.file(path).stream();
  for await (const chunk of stream as any) hasher.update(chunk);
  return hasher.digest("hex");
}

/** Bundle-relative path of a stored object; refuses anything that could escape. */
export function safeRelPath(p: string): string {
  const parts = p.split("/").filter((s) => s !== "" && s !== ".");
  if (!parts.length || parts.some((s) => s === "..")) throw new Error(`unsafe path in bundle: ${p}`);
  return parts.join("/");
}

export async function run(cmd: string[], opts: { env?: Record<string, string>; cwd?: string } = {}) {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", env: { ...process.env, ...(opts.env || {}) }, cwd: opts.cwd });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`${cmd[0]} exited ${code}: ${err.trim() || out.trim()}`);
  return out;
}

// ─── Project database URL (cloud exporter) ────────────────────────────────────
// Cloud projects live in several Postgres clusters: projects.pg_cluster_name
// (empty/NULL = the shared one, like Core). For each project:
//   1. PROJECT_DATABASE_URL_<CLUSTER> (upper case, non-alphanumerics → "_"),
//      e.g. PROJECT_DATABASE_URL_DYPAI_POSTGRES_FREE, when that cluster needs
//      its own host or password;
//   2. else PROJECT_DATABASE_URL with {cluster} and {db} replaced, e.g.
//      postgresql://ro:…@{cluster}-rw.default.svc.cluster.local:5432/{db}.

export const DEFAULT_PG_CLUSTER = "dypai-postgres-free";

export function clusterEnvName(cluster: string): string {
  return `PROJECT_DATABASE_URL_${cluster.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
}

export function projectDatabaseUrl(
  env: Record<string, string | undefined>,
  cluster: string | null | undefined,
  db: string,
): string {
  const name = String(cluster || "").trim() || DEFAULT_PG_CLUSTER;
  // It ends up in a host name: refuse anything that is not a Kubernetes-style name.
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) throw new Error(`invalid pg_cluster_name '${name}'`);
  const specific = (env[clusterEnvName(name)] || "").trim();
  const template = specific || (env.PROJECT_DATABASE_URL || "").trim();
  if (!template) throw new Error(`PROJECT_DATABASE_URL (or ${clusterEnvName(name)}) is required`);
  if (!template.includes("{db}")) throw new Error("the project database URL must contain {db}");
  return template.split("{cluster}").join(name).split("{db}").join(encodeURIComponent(db));
}

// ─── S3 (Bun's built-in client: works against R2, Garage, any S3) ─────────────

export interface S3Conf { endpoint: string; region?: string; accessKeyId: string; secretAccessKey: string }

export const s3Client = (c: S3Conf, bucket: string) =>
  new Bun.S3Client({
    endpoint: c.endpoint,
    region: c.region || "auto",
    accessKeyId: c.accessKeyId,
    secretAccessKey: c.secretAccessKey,
    bucket,
    virtualHostedStyle: false,
  } as any);

export async function* listKeys(client: any, prefix: string): AsyncGenerator<{ key: string; size: number }> {
  let token: string | undefined;
  for (let page = 0; page < 100000; page++) {
    const res: any = await client.list({ prefix, maxKeys: 1000, ...(token ? { continuationToken: token } : {}) });
    for (const o of res.contents || []) yield { key: String(o.key), size: Number(o.size || 0) };
    if (!res.isTruncated || !res.nextContinuationToken) return;
    token = res.nextContinuationToken;
  }
}

/** Where files whose key cannot be a path on disk go, inside a bucket's folder. */
export const CLASHING_OBJECTS_DIR = ".dypai-objects";

/**
 * Local file for an object: its own path, unless the disk cannot hold it
 * there (a file where a folder is needed, or the other way round). Object
 * storage allows `a.pdf` and `a.pdf/1.pdf` side by side; a disk does not.
 */
export function localPathFor(destDir: string, rel: string, seq: number): { path: string; file?: string } {
  const parts = rel.split("/");
  let clash = parts[0] === CLASHING_OBJECTS_DIR;
  for (let i = 1; i < parts.length && !clash; i++) {
    const ancestor = `${destDir}/${parts.slice(0, i).join("/")}`;
    if (existsSync(ancestor) && !statSync(ancestor).isDirectory()) clash = true;
  }
  if (!clash && existsSync(`${destDir}/${rel}`)) clash = true; // already a folder (or a duplicate key)
  if (!clash) return { path: `${destDir}/${rel}` };
  const file = `${CLASHING_OBJECTS_DIR}/${seq}`;
  return { path: `${destDir}/${file}`, file };
}

/** Objects downloaded at once (env DYPAI_DOWNLOAD_CONCURRENCY, 1..64). */
function downloadConcurrency(): number {
  const n = Number(process.env.DYPAI_DOWNLOAD_CONCURRENCY || 16);
  return Number.isFinite(n) ? Math.min(64, Math.max(1, Math.floor(n))) : 16;
}

/**
 * Downloads every object under `prefix` to `destDir/<key minus prefix>`, or to
 * `destDir/<file>` when that path cannot exist on disk (returned as `file`).
 *
 * Paths are chosen one by one in listing order, as if downloads ran one at a
 * time: each chosen path is reserved on disk with an empty file before the
 * next is chosen, so clashes resolve the same way. The bytes then download
 * several at a time: apps with thousands of small files spend most of the
 * time waiting on each request, not moving bytes.
 */
export async function downloadPrefix(
  client: any,
  prefix: string,
  destDir: string,
  opts: { skip?: (rel: string) => boolean; withType?: boolean } = {},
): Promise<{ rel: string; size: number; content_type?: string; file?: string }[]> {
  const out: { rel: string; size: number; content_type?: string; file?: string }[] = [];
  const limit = downloadConcurrency();
  const running = new Set<Promise<void>>();
  let failure: unknown = null;
  let done = 0;
  const fetchOne = async (key: string, path: string, entry: (typeof out)[number]) => {
    const f = client.file(key);
    if (opts.withType) {
      try { entry.content_type = (await f.stat()).type || undefined; } catch {}
    }
    await Bun.write(path, f);
    done++;
    if (done % 2000 === 0) console.log(`    ${done} files`);
  };
  for await (const o of listKeys(client, prefix)) {
    if (failure) break;
    const relRaw = o.key.slice(prefix.length);
    if (!relRaw || relRaw.endsWith("/")) continue;
    if (opts.skip?.(relRaw)) continue;
    const rel = safeRelPath(relRaw);
    // Objects listed after a clash keep their own path when they can: only
    // the one that does not fit moves.
    const local = localPathFor(destDir, rel, out.length);
    mkdirSync(dirname(local.path), { recursive: true });
    writeFileSync(local.path, ""); // reserve the path for the clash checks
    const entry: (typeof out)[number] = { rel, size: o.size, ...(local.file ? { file: local.file } : {}) };
    out.push(entry);
    const p: Promise<void> = fetchOne(o.key, local.path, entry)
      .catch((e) => { failure ??= e; })
      .finally(() => { running.delete(p); });
    running.add(p);
    if (running.size >= limit) await Promise.race(running);
  }
  await Promise.all(running);
  if (failure) throw failure;
  return out;
}
