/**
 * «Datos»: a read-only look at the tables of one app (public schema only).
 *
 *   GET /panel/api/data/<app>/tables                      tables + approximate rows
 *   GET /panel/api/data/<app>/rows?table=&page=&q=        50 rows a page, filtered by text
 *   GET /panel/api/data/<app>/export?table=&q=            CSV (up to MAX_EXPORT rows)
 *
 * Same boundary as execute_sql: the connection is LOGGED IN as the app's own
 * role (tenant_<db>) inside a READ ONLY transaction with a statement_timeout,
 * so Postgres itself refuses writes and the role cannot see auth/system/storage.
 * Table and column names are never trusted: they must exist in
 * information_schema (as seen by that role) and are quoted as identifiers.
 * The search text always travels as a bind parameter.
 */
import { getApp, HttpError, type App } from "../box";
import { sqlRoleFor, tenantDb } from "../tenant";

export const PAGE_SIZE = 50;
export const MAX_EXPORT = 50_000;
const MAX_PAGE = 20_000;
const COUNT_CAP = 100_000;
const MAX_CELL = 2000;
const MAX_Q = 200;
const TEXT_TYPES = ["text", "character varying", "character", "citext"];

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

async function readOnly<T>(app: App, fn: (tx: any) => Promise<T>): Promise<T> {
  const role = await sqlRoleFor(app);
  if (!role) throw new HttpError(409, "Los datos de esta app no se pueden mostrar: el servidor no está aislando las apps.");
  try {
    return await tenantDb(app, role).begin("read only", async (tx) => {
      await tx.unsafe("SET LOCAL statement_timeout = '15s'");
      return fn(tx);
    });
  } catch (e: any) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(500, /timeout/i.test(e?.message || "") ? "La consulta ha tardado demasiado. Prueba con una búsqueda más concreta." : "No se han podido leer los datos.");
  }
}

async function tableNames(tx: any): Promise<string[]> {
  const r = await tx.unsafe(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`);
  return r.map((x: any) => x.table_name);
}

async function columnsOf(tx: any, table: string): Promise<{ name: string; type: string }[]> {
  const names = await tableNames(tx);
  if (!names.includes(table)) throw new HttpError(400, "Esa tabla no existe en esta app.");
  const r = await tx.unsafe(
    `SELECT column_name, data_type FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`, [table]);
  return r.map((x: any) => ({ name: x.column_name, type: x.data_type }));
}

export async function listTables(app: App) {
  return readOnly(app, async (tx) => {
    const est = await tx.unsafe(
      `SELECT c.relname, c.reltuples::bigint AS n FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')`);
    const stats = new Map<string, number>(est.map((x: any) => [x.relname, Number(x.n)]));
    const out: { name: string; rows: number; exact: boolean }[] = [];
    for (const name of await tableNames(tx)) {
      let n = stats.get(name) ?? -1;
      let exact = false;
      if (n < 0) { // never analyzed: count (bounded) instead of guessing
        const [c] = await tx.unsafe(`SELECT count(*)::int AS n FROM (SELECT 1 FROM public.${ident(name)} LIMIT 100000) t`);
        n = c.n; exact = true;
      }
      out.push({ name, rows: n, exact });
    }
    return out;
  });
}

/** WHERE for the search: the text columns, ILIKE with a bind parameter ($1). */
function search(cols: { name: string; type: string }[], q: string): { where: string; params: string[] } {
  const text = cols.filter((c) => TEXT_TYPES.includes(c.type));
  if (!q || !text.length) return { where: "", params: [] };
  const like = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
  return { where: `WHERE ${text.map((c) => `${ident(c.name)} ILIKE $1`).join(" OR ")}`, params: [like] };
}

const cleanQ = (q: string | null) => (q || "").trim().slice(0, MAX_Q);
const selectList = (cols: { name: string }[], cap: number | null) =>
  cols.map((c) => (cap ? `left(${ident(c.name)}::text, ${cap})` : `${ident(c.name)}::text`) + ` AS ${ident(c.name)}`).join(", ");

export async function readRows(app: App, table: string, pageRaw: number, qRaw: string | null) {
  const page = Math.min(Math.max(Math.floor(pageRaw) || 1, 1), MAX_PAGE);
  const q = cleanQ(qRaw);
  return readOnly(app, async (tx) => {
    const cols = await columnsOf(tx, table);
    if (!cols.length) throw new HttpError(400, "Esa tabla no tiene columnas.");
    const s = search(cols, q);
    const rows = await tx.unsafe(
      `SELECT ${selectList(cols, MAX_CELL)} FROM public.${ident(table)} ${s.where} ORDER BY ctid LIMIT ${PAGE_SIZE + 1} OFFSET ${(page - 1) * PAGE_SIZE}`,
      s.params);
    const pk = new Set<string>((await tx.unsafe(
      `SELECT kcu.column_name FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
       WHERE tc.table_schema = 'public' AND tc.table_name = $1 AND tc.constraint_type = 'PRIMARY KEY'`, [table])).map((x: any) => x.column_name));
    // Total (counted up to a cap, so a huge table cannot be slow).
    const [t] = await tx.unsafe(
      `SELECT count(*)::int AS n FROM (SELECT 1 FROM public.${ident(table)} ${s.where} LIMIT ${COUNT_CAP + 1}) t`, s.params);
    return {
      table, page, page_size: PAGE_SIZE, columns: cols.map((c) => c.name),
      types: cols.map((c) => c.type), primary_key: cols.map((c) => pk.has(c.name)),
      total: Math.min(t.n, COUNT_CAP), total_capped: t.n > COUNT_CAP,
      rows: rows.slice(0, PAGE_SIZE).map((r: any) => cols.map((c) => r[c.name])),
      has_more: rows.length > PAGE_SIZE, searchable: cols.some((c) => TEXT_TYPES.includes(c.type)),
    };
  });
}

/** Excel runs text starting with = + - @ as a formula: neutralise it. */
const cell = (v: unknown) => {
  if (v === null || v === undefined) return "";
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[";\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export async function exportCsv(app: App, table: string, qRaw: string | null) {
  const q = cleanQ(qRaw);
  return readOnly(app, async (tx) => {
    const cols = await columnsOf(tx, table);
    if (!cols.length) throw new HttpError(400, "Esa tabla no tiene columnas.");
    const s = search(cols, q);
    const rows = await tx.unsafe(
      `SELECT ${selectList(cols, null)} FROM public.${ident(table)} ${s.where} ORDER BY ctid LIMIT ${MAX_EXPORT + 1}`, s.params);
    const body = rows.slice(0, MAX_EXPORT);
    const lines = [cols.map((c) => cell(c.name)).join(";"), ...body.map((r: any) => cols.map((c) => cell(r[c.name])).join(";"))];
    // BOM + «;»: Spanish Excel opens it with the columns and accents right.
    return { csv: "﻿" + lines.join("\r\n") + "\r\n", rows: body.length, truncated: rows.length > MAX_EXPORT };
  });
}

/** Router: /panel/api/data/<app>/(tables|rows|export). The session was checked by the caller. */
export async function dataApi(url: URL, json: (d: unknown, s?: number, h?: Record<string, string>) => Response): Promise<Response> {
  const m = url.pathname.match(/^\/panel\/api\/data\/([^/]+)\/(tables|rows|export)$/);
  if (!m) throw new HttpError(404, "not found");
  const app = await getApp(decodeURIComponent(m[1]));
  const table = url.searchParams.get("table") || "";
  if (m[2] === "tables") return json({ app: app.slug, tables: await listTables(app) });
  if (!table) throw new HttpError(400, "Falta la tabla.");
  if (m[2] === "rows") return json(await readRows(app, table, Number(url.searchParams.get("page") || 1), url.searchParams.get("q")));
  const r = await exportCsv(app, table, url.searchParams.get("q"));
  const file = `${app.slug}-${table}`.replace(/[^A-Za-z0-9_.-]/g, "_") + ".csv";
  return new Response(r.csv, {
    headers: {
      "content-type": "text/csv; charset=utf-8", "cache-control": "no-store",
      "content-disposition": `attachment; filename="${file}"`,
      "x-rows": String(r.rows), "x-truncated": r.truncated ? "1" : "0",
    },
  });
}
