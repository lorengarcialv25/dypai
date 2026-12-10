/**
 * dypai/migrations/*.sql → applied once each, in file-name order, tracked in
 * system.applied_migrations (same table and name/checksum rules as the cloud
 * `run_migration`: name = file name without .sql, checksum = sha256 of the text).
 */
import crypto from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { appDb, type App } from "./box";
import { afterSchemaChange } from "./tenant";

export type MigrationResult = { applied: string[]; already: number; error?: { name: string; message: string }; warnings?: string[] };

const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

export async function pendingMigrations(app: App, folder: string) {
  let files: string[] = [];
  try { files = (await readdir(join(folder, "dypai/migrations"))).filter((f) => f.endsWith(".sql")).sort(); } catch {}
  const sql = appDb(app.db_name);
  const applied = new Map<string, string>(
    (await sql`SELECT name, checksum FROM system.applied_migrations`).map((r: any) => [r.name, r.checksum]),
  );
  const pending: { name: string; body: string; checksum: string }[] = [];
  const changed: string[] = [];
  for (const f of files) {
    const body = await readFile(join(folder, "dypai/migrations", f), "utf8");
    const name = f.replace(/\.sql$/, "");
    const checksum = sha256(body);
    if (!applied.has(name)) { if (body.trim()) pending.push({ name, body, checksum }); }
    else if (applied.get(name) !== checksum) changed.push(f);
  }
  return { pending, changed, already: files.length - pending.length - changed.length };
}

/** Each migration runs in its own transaction together with its tracking row. */
export async function applyMigrations(app: App, folder: string): Promise<MigrationResult> {
  const { pending, changed, already } = await pendingMigrations(app, folder);
  if (changed.length) {
    return {
      applied: [], already,
      error: { name: changed[0], message: `${changed.join(", ")} changed after being applied. Applied migrations are never re-run: put the change in a NEW migration file (next number).` },
    };
  }
  const sql = appDb(app.db_name);
  const applied: string[] = [];
  const done = async (r: MigrationResult): Promise<MigrationResult> =>
    applied.length ? { ...r, warnings: await afterSchemaChange(app) } : r; // hand new tables to the app's role
  for (const m of pending) {
    try {
      await sql.begin(async (tx) => {
        await tx.unsafe("SET LOCAL statement_timeout = '300s'");
        await tx.unsafe(m.body);
        await tx`INSERT INTO system.applied_migrations (name, checksum, statements) VALUES (${m.name}, ${m.checksum}, ${m.body.split(";").filter((s) => s.trim()).length})`;
      });
      applied.push(m.name);
    } catch (e: any) {
      return done({ applied, already, error: { name: m.name, message: e?.message || String(e) } });
    }
  }
  return done({ applied, already });
}
