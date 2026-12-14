/**
 * Old addresses → this server's.
 *
 * Apps keep whole addresses inside their data, their endpoints and their built
 * web: `https://static.dypai.es/<app>/<bucket>/photo.jpg`, the cloud API, the
 * app's free `*.dypai.app` name. The files travel in the bundle but those
 * addresses would keep pointing at the old place, look fine on the day of the
 * move and break when the old place is gone. So an import:
 *
 *   1. copies every public file the app mentions that this server does not have
 *      yet (files DYPAI shared between apps, e.g. recipe photos, are not in the
 *      bundle);
 *   2. rewrites the addresses in the database and in the built web.
 *
 * The public files of a server live at https://files.<domain>/public/<key>
 * (admin/lib/caddyfile.ts).
 */
import type postgres from "postgres";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

export const CLOUD_FILE_HOSTS = ["static.dypai.es", "static.dypai.app"];
export const PUBLIC_FILES_PATH = "/public";

/** `from`: address without its scheme (host, or host/path). `to`: full address. Neither ends in a slash. */
export interface Move { from: string; to: string }

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\\/]/g, "\\$&");
const clean = (s: string) => s.replace(/\/+$/, "");

/**
 * Where this server publishes its public files; null with external storage
 * (the owner's own bucket: only they know its public address, if it has one).
 */
export function publicFilesBase(publicUrl: (host: string) => string): string | null {
  const env = (n: string, d: string) => (process.env[n] || d).trim();
  return env("STORAGE_MODE", "bundled") === "bundled" ? `${publicUrl(env("FILES_HOST", "files.localhost"))}${PUBLIC_FILES_PATH}` : null;
}

/** Drops what is already right; longer addresses first, so host/path wins over host. */
export function moves(list: { from: string; to: string }[]): Move[] {
  const out = new Map<string, Move>();
  for (const m of list) {
    const from = clean(m.from).replace(/^https?:\/\//, ""), to = clean(m.to);
    if (!from || to.replace(/^https?:\/\//, "") === from) continue;
    out.set(from, { from, to });
  }
  return [...out.values()].sort((a, b) => b.from.length - a.from.length);
}

/**
 * How an address can be written: plain, with escaped slashes (JSON inside a
 * text; once or twice), or percent-encoded (as a parameter of another
 * address). The patterns stick to what JavaScript and Postgres read alike.
 */
export function patterns(list: Move[]): { re: string; to: string }[] {
  const out: { re: string; to: string }[] = [];
  const end = "(?![A-Za-z0-9-]|\\.[A-Za-z0-9])";
  for (const m of list) {
    for (const slash of ["/", "\\/", "\\\\/"]) {
      const s = escapeRe(slash);
      out.push({ re: `https?:${s}${s}${m.from.split("/").map(escapeRe).join(s)}${end}`, to: m.to.split("/").join(slash) });
    }
    out.push({ re: `https?%3[Aa]%2[Ff]%2[Ff]${m.from.split("/").map(escapeRe).join("%2[Ff]")}${end}`, to: encodeURIComponent(m.to) });
  }
  return out;
}

export function rewriteText(text: string, list: Move[]): string {
  let out = text;
  for (const p of patterns(list)) out = out.replace(new RegExp(p.re, "g"), () => p.to);
  return out;
}

const TEXT_ASSET = /\.(m?js|cjs|html?|css|json|map|txt|webmanifest|svg|xml)$/i;

function textFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(`${d}/${e.name}`);
      else if (e.isFile() && TEXT_ASSET.test(e.name)) out.push(`${d}/${e.name}`);
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

/** Rewrites a built web in place; the .gz/.br copies of a changed file go (they hold the old address). */
export function rewriteFolder(dir: string, list: Move[]): number {
  let changed = 0;
  if (!list.length) return 0;
  for (const f of textFiles(dir)) {
    const before = readFileSync(f, "utf8");
    const after = rewriteText(before, list);
    if (after === before) continue;
    writeFileSync(f, after);
    rmSync(`${f}.gz`, { force: true });
    rmSync(`${f}.br`, { force: true });
    changed++;
  }
  return changed;
}

// ─── Database ────────────────────────────────────────────────────────────────

interface Col { s: string; t: string; c: string; type: string }

/** Every stored column that can hold text, except the logs of past runs. */
async function textColumns(db: postgres.Sql | postgres.TransactionSql): Promise<Col[]> {
  return await db`
    SELECT n.nspname AS s, c.relname AS t, a.attname AS c, ty.typname AS type
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_type ty ON ty.oid = a.atttypid
     WHERE c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
       AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'
       AND ty.typname IN ('text', 'varchar', 'bpchar', 'citext', 'json', 'jsonb', '_text', '_varchar', '_json', '_jsonb')
       AND NOT (n.nspname = 'system' AND c.relname ~ '(_history|_runs|_effects|_logs?|_artifacts|_executions)$')
     ORDER BY 1, 2, a.attnum` as any;
}

const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
const PLAIN = new Set(["text", "varchar", "bpchar", "citext"]);

/**
 * Rewrites every stored address. Triggers stay quiet (nobody edited these rows:
 * no `updated_at`, no notifications). A column that refuses the new value (too
 * short for it) is left as it was and reported.
 */
export async function rewriteDatabase(db: postgres.Sql, list: Move[]): Promise<{ rows: number; columns: number; refused: string[] }> {
  const res = { rows: 0, columns: 0, refused: [] as string[] };
  const pats = patterns(list);
  if (!pats.length) return res;
  const any = pats.map((p) => p.re).join("|");
  await db.begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    for (const col of await textColumns(tx)) {
      const params: string[] = [any];
      let expr = `${q(col.c)}::text`;
      for (const p of pats) {
        params.push(p.re, p.to.replace(/\\/g, "\\\\"));
        expr = `regexp_replace(${expr}, $${params.length - 1}, $${params.length}, 'g')`;
      }
      const cast = PLAIN.has(col.type) ? "" : `::${col.type.startsWith("_") ? `${col.type.slice(1)}[]` : col.type}`;
      try {
        const n = await tx.savepoint(async (sp) =>
          (await sp.unsafe(`UPDATE ${q(col.s)}.${q(col.t)} SET ${q(col.c)} = (${expr})${cast} WHERE ${q(col.c)}::text ~ $1`, params)).count);
        if (n) { res.rows += n; res.columns++; }
      } catch (e: any) {
        res.refused.push(`${col.s}.${col.t}.${col.c} (${String(e?.message || e).slice(0, 120)})`);
      }
    }
  });
  return res;
}

// ─── Files the app mentions ──────────────────────────────────────────────────

const PATH_CHARS = "[^\\s\"'`<>\\\\|{}$]";
const IMAGE_LITERAL = /["'`]\/?((?:[\w.-]+\/)*[\w.-]+\.(?:png|jpe?g|webp|gif|svg|avif|mp4))["'`]/gi;

/** `https://host/a%20b.jpg?v=1).` → `a b.jpg`; null when it is not the address of a file. */
export function keyOf(path: string): string | null {
  let p = path.split(/[?#]/)[0].replace(/^\/+/, "").replace(/[.,;:!]+$/, "");
  if (p.endsWith(")") && !p.includes("(")) p = p.replace(/\)+$/, "");
  try { p = decodeURIComponent(p); } catch { return null; }
  if (!/\.[a-z0-9]{2,5}$/i.test(p) || p.split("/").some((s) => !s || s === "." || s === "..")) return null;
  return p;
}

/** Keys of the public files mentioned in a text; `bases` collects folder addresses (`…/assets`) joined to a name at run time. */
function keysIn(text: string, hosts: string[], keys: Set<string>, bases?: Set<string>) {
  const plain = text.replace(/\\+\//g, "/");
  const re = new RegExp(`https?://(?:${hosts.map(escapeRe).join("|")})/(${PATH_CHARS}+)`, "g");
  for (const m of plain.matchAll(re)) {
    const k = keyOf(m[1]);
    if (k) keys.add(k);
    else if (bases && /^[\w./-]+$/.test(m[1])) bases.add(clean(m[1]));
  }
}

export async function mentionedFiles(db: postgres.Sql, dist: string | null, hosts: string[]): Promise<{ sure: Set<string>; guesses: Set<string> }> {
  const sure = new Set<string>(), guesses = new Set<string>(), bases = new Set<string>(), names = new Set<string>();
  const find = `https?:[\\\\/]+(?:${hosts.map(escapeRe).join("|")})[\\\\/]+${PATH_CHARS.replace("\\\\", "")}+`;
  for (const col of await textColumns(db)) {
    const rows = await db.unsafe(
      `SELECT DISTINCT m[1] AS u FROM ${q(col.s)}.${q(col.t)}, LATERAL regexp_matches(${q(col.c)}::text, $1, 'g') AS m WHERE ${q(col.c)}::text ~ $2`,
      [`(${find})`, hosts.map(escapeRe).join("|")],
    );
    for (const r of rows) keysIn(r.u, hosts, sure);
  }
  if (dist) {
    for (const f of textFiles(dist)) {
      const text = readFileSync(f, "utf8");
      keysIn(text, hosts, sure, bases);
      for (const m of text.matchAll(IMAGE_LITERAL)) names.add(m[1]);
    }
  }
  // `${BASE}/recetas/x.png` in the web: try each image name under each folder address.
  if (bases.size <= 8) for (const b of bases) for (const n of names) guesses.add(`${b}/${n}`);
  for (const k of sure) guesses.delete(k);
  return { sure, guesses };
}

export interface PublicBucket {
  exists(key: string): Promise<boolean>;
  write(key: string, body: Uint8Array, type: string | null): Promise<unknown>;
}

/**
 * Copies the files this server lacks, 16 at a time, then the ones that failed
 * again calmly: among thousands a few always drop. `missing`: the
 * old place does not have them either.
 */
export async function copyFiles(
  keys: Iterable<string>, source: string, target: PublicBucket,
  onProgress?: (done: number, total: number) => void, pause = 1000,
) {
  let queue = [...keys];
  const total = queue.length;
  const res = { copied: 0, bytes: 0, already: 0, missing: 0, failed: [] as string[], reason: "" };
  let done = 0;
  const one = async (key: string) => {
    if (await target.exists(key)) { res.already++; return; }
    const url = `${clean(source)}/${key.split("/").map(encodeURIComponent).join("/")}`;
    for (let attempt = 1; ; attempt++) {
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(120_000) });
        if (r.status === 404 || r.status === 403 || r.status === 400) { await r.body?.cancel(); res.missing++; return; }
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const body = new Uint8Array(await r.arrayBuffer());
        await target.write(key, body, r.headers.get("content-type"));
        res.copied++; res.bytes += body.byteLength;
        return;
      } catch (e: any) {
        if (attempt >= 4) { res.failed.push(key); res.reason = String(e?.message || e).slice(0, 120); return; }
        await new Promise((ok) => setTimeout(ok, attempt * pause));
      }
    }
  };
  const run = (workers: number) => Promise.all(Array.from({ length: Math.min(workers, queue.length) }, async () => {
    for (let k = queue.pop(); k !== undefined; k = queue.pop()) {
      await one(k);
      if (++done % 1000 === 0 && done <= total) onProgress?.(done, total);
    }
  }));
  await run(16);
  for (let round = 1; round <= 3 && res.failed.length; round++) {
    await new Promise((ok) => setTimeout(ok, round * 5 * pause));
    queue = res.failed.splice(0);
    await run(2);
  }
  return res;
}
