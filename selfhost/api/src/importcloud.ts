/**
 * Import an app from DYPAI cloud with a move code (`dypai-move-<token>.<passphrase>`,
 * from «Llévate tu app» in the DYPAI dashboard). Used by the MCP tool
 * import_from_cloud and by `./dypai import-cloud`.
 *
 *   POST /v1/import-cloud        {code, app?, domain?}  → 202 {job}
 *   GET  /v1/import-cloud/:job   → {state: running|done|failed, step, log[], app?, web?, api?, error?}
 *
 * Steps: download the bundle (GET <DYPAI_CLOUD_URL>/app-moves/download with the
 * token in a header, then the presigned URL it redirects to, without it) →
 * unpack and check it (no links, manifest, db.dump checksum, passphrase opens
 * the keys) → the same import as `./dypai import` (admin/commands/import.ts),
 * with pg_restore/psql run from this container → delete the file.
 *
 * The code never leaves this process: not in argv of child processes, not in
 * logs, not in the job log. One import at a time.
 */
import crypto from "node:crypto";
import { mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { env, engineFetch, getApp, HttpError, publicUrl, registry } from "./box";

/** Where DYPAI cloud's Core API answers. Open source: point it elsewhere with DYPAI_CLOUD_URL. */
export const DEFAULT_CLOUD_URL = "https://dyapi.dypai.dev";
const cloudUrl = () => env("DYPAI_CLOUD_URL", DEFAULT_CLOUD_URL).replace(/\/+$/, "");
const ROOT = env("DYPAI_SELFHOST_ROOT", "/selfhost");
const ADMIN_LIB = env("SELFHOST_ADMIN_DIR", "/opt/dypai-api/selfhost-admin");
const CODE_RE = /^dypai-move-([A-Za-z0-9_-]{32,64})\.([A-Za-z0-9_-]{12,128})$/;
const MAX_LOG = 400;
// Bundled storage is reached on the compose network (like box.ts), not through
// the public files host (*.localhost would mean this container in local mode).
if (env("STORAGE_MODE", "bundled") === "bundled" && !process.env.S3_INTERNAL_ENDPOINT) process.env.S3_INTERNAL_ENDPOINT = "http://garage:3900";

export function parseMoveCode(code: unknown): { token: string; passphrase: string } {
  const m = CODE_RE.exec(String(code ?? "").trim());
  if (!m) throw new HttpError(400, "that is not a DYPAI move code (it looks like dypai-move-…); copy it again from «Llévate tu app» in DYPAI");
  return { token: m[1], passphrase: m[2] };
}

interface Job {
  id: string; state: "running" | "done" | "failed"; step: string; log: string[];
  started_at: string; finished_at?: string; error?: string; app?: string; web?: string; api?: string;
}
const jobs = new Map<string, Job>();
let busy: string | null = null;

export function importStatus(id: string) {
  const j = jobs.get(id);
  if (!j) throw new HttpError(404, "no such import (the server may have restarted: start it again with the same code)");
  return j;
}

export function startImport(body: any): Job {
  const { token, passphrase } = parseMoveCode(body?.code);
  if (busy) throw new HttpError(409, "another import is running on this server; wait for it to finish", { job: busy });
  const slug = body?.app ? String(body.app) : undefined;
  const domain = body?.domain ? String(body.domain) : undefined;
  if (slug && !/^[a-z][a-z0-9-]{1,30}[a-z0-9]$/.test(slug)) throw new HttpError(400, "app name: 3-32 characters, a-z 0-9 -");
  if (domain && !/^[a-z0-9.-]{3,253}$/i.test(domain)) throw new HttpError(400, "invalid domain");
  const job: Job = { id: crypto.randomUUID(), state: "running", step: "download", log: [], started_at: new Date().toISOString() };
  jobs.set(job.id, job);
  busy = job.id;
  for (const [k, j] of jobs) if (j.state !== "running" && jobs.size > 20) jobs.delete(k);
  const schedulesOn = body?.schedules_on === true;
  void run(job, token, passphrase, slug, domain, schedulesOn).finally(() => { busy = null; });
  return job;
}

// ─── the import ──────────────────────────────────────────────────────────────

async function run(job: Job, token: string, passphrase: string, slug?: string, domain?: string, schedulesOn = false) {
  const say = (line: string) => {
    const clean = line.split(token).join("[code]").split(passphrase).join("[code]");
    job.log.push(clean);
    if (job.log.length > MAX_LOG) job.log.splice(0, job.log.length - MAX_LOG);
  };
  const step = (name: string, line: string) => { job.step = name; say(line); };
  const dir = join(ROOT, ".state", "imports", job.id);
  const file = `${dir}.dypai`;
  const mod = await import(`${ADMIN_LIB}/commands/import.ts`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    step("download", "Downloading the app from DYPAI cloud…");
    await download(token, file, say);

    step("verify", "Checking the file…");
    await sh(["tar", "-xzf", file, "-C", dir, "--no-same-owner", "--no-same-permissions"], "not a valid DYPAI app file");
    rmSync(file, { force: true });
    const links = (await sh(["find", dir, "-type", "l", "-print", "-quit"], "could not read the file")).trim();
    if (links) throw new Error("the file contains symbolic links: refused");

    mod.setImportOutput(say);
    mod.setImportPassphrase(passphrase);
    const args = [dir, ...(slug ? ["--slug", slug] : []), ...(domain ? ["--domain", domain] : []), ...(schedulesOn ? ["--schedules-on"] : [])];
    await mod.importPrepare(args); // checksum of db.dump + the passphrase opens the keys, before touching anything
    const plan = await readPlan(dir);

    step("database", "Restoring the database…");
    try {
      await sh(["pg_restore", "-h", pgHost(), "-U", "postgres", "--no-owner", "--no-privileges", "--exit-on-error",
        "-d", plan.INCOMING_DB, `${dir}/db.dump`], "the database could not be restored", pgEnv());
    } catch (e) {
      await registry.unsafe(`DROP DATABASE IF EXISTS ${ident(plan.INCOMING_DB)} WITH (FORCE)`).catch(() => {});
      throw new Error(`${(e as Error).message}. Nothing was changed.`);
    }
    await mod.importPostRestore([dir]);
    const seed = Bun.spawn(["psql", "-h", pgHost(), "-U", "postgres", "-qAt", "-d", plan.INCOMING_DB, "-f", `${dir}/seed-ontop.sql`],
      { env: pgEnv(), stdout: "ignore", stderr: "pipe" });
    const seedErr = await new Response(seed.stderr).text();
    await seed.exited;
    const skipped = (seedErr.match(/ERROR/g) || []).length;
    if (skipped) say(`  schema: ${skipped} statement(s) of the template skipped`);
    await registry.unsafe(`DROP DATABASE IF EXISTS ${ident(plan.DB_NAME)} WITH (FORCE)`);
    await registry.unsafe(`ALTER DATABASE ${ident(plan.INCOMING_DB)} RENAME TO ${ident(plan.DB_NAME)}`);

    step("register", "Registering the app…");
    await mod.importFinish([dir], {
      writeCaddyfile: async () => {
        const { renderCaddyfile } = await import(`${ADMIN_LIB}/lib/caddyfile.ts`);
        await renderCaddyfile(registry as any, ROOT); // Caddy watches the file
      },
      getApp: async (s: string) => ({ ...(await getApp(s)), api_key: "" }),
      engineInternal: async (a: any, path: string, body: unknown) => {
        const r = await engineFetch(a, path, { body });
        if (!r.ok) throw new Error(`${path} → ${r.status}`);
        return r.json;
      },
      publicUrl,
    });
    const app = await getApp(plan.SLUG);
    job.app = app.slug;
    job.web = publicUrl(app.domain);
    job.api = publicUrl(`api.${app.domain}`);
    job.state = "done";
    job.step = "done";
  } catch (e: any) {
    job.state = "failed";
    job.error = String(e?.message || e).split(token).join("[code]").split(passphrase).join("[code]").slice(0, 2000);
    say(`Error: ${job.error}`);
  } finally {
    mod.setImportPassphrase(null);
    mod.setImportOutput((l: string) => console.log(l));
    rmSync(file, { force: true });
    rmSync(dir, { recursive: true, force: true });
    job.finished_at = new Date().toISOString();
  }
}

async function download(token: string, file: string, say: (l: string) => void) {
  let res: Response;
  try {
    // The token goes in a header (never in a URL: URLs end up in logs), and only to DYPAI cloud.
    res = await fetch(`${cloudUrl()}/app-moves/download`, {
      headers: { authorization: `Bearer ${token}`, "user-agent": "dypai-selfhost" }, redirect: "manual",
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    throw new Error(`could not reach DYPAI cloud (${cloudUrl()}): check this server's internet connection`);
  }
  if (res.status === 404) throw new Error("DYPAI cloud does not recognise this code, or it has expired (codes last 7 days): prepare the move again");
  if (res.status === 429) throw new Error("this code was used too many times or too fast: wait a minute, or prepare the move again");
  const location = res.headers.get("location");
  if (res.status < 300 || res.status > 399 || !location) throw new Error(`DYPAI cloud answered ${res.status}; try again in a few minutes`);
  const target = new URL(location, cloudUrl());
  if (target.protocol !== "https:" && !cloudUrl().startsWith("http://")) throw new Error("DYPAI cloud sent an insecure download address: refused");
  let got: Response;
  try {
    got = await fetch(target, { signal: AbortSignal.timeout(6 * 3600_000) }); // presigned: no credentials of ours
  } catch {
    throw new Error("the download was interrupted; try again with the same code");
  }
  if (!got.ok || !got.body) throw new Error(`the download failed (${got.status}); try again with the same code`);
  await Bun.write(file, got);
  const mb = statSync(file).size / 1048576;
  say(`  downloaded ${mb.toFixed(1)} MB`);
}

// ─── helpers ─────────────────────────────────────────────────────────────────

const pgHost = () => env("POSTGRES_HOST", "postgres");
const pgEnv = () => ({ ...process.env, PGPASSWORD: env("POSTGRES_PASSWORD"), PGCONNECT_TIMEOUT: "10" }) as Record<string, string>;
/** Database names come from plan.env, which import-prepare derived from a checked slug. */
function ident(name: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) throw new Error(`unexpected database name ${name}`);
  return `"${name}"`;
}

async function sh(cmd: string[], failure: string, envVars?: Record<string, string>): Promise<string> {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", env: envVars });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${failure}: ${err.trim().split("\n").slice(-3).join(" ").slice(0, 600)}`);
  return out;
}

async function readPlan(dir: string): Promise<Record<string, string>> {
  const text = await Bun.file(`${dir}/plan.env`).text();
  return Object.fromEntries(text.split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
}

