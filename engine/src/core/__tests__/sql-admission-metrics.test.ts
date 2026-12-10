import { expect, test } from "bun:test";
import postgres from "postgres";
import { admitSql, SqlAdmission } from "../sql-admission";

test("native lazy query, transaction and reserve failures count once and release the slot", async () => {
  const failures: string[] = [];
  const raw = postgres("postgres://fixture:fixture@127.0.0.1:1/fixture", { max: 1, connect_timeout: 1 });
  const gate = new SqlAdmission(1, 20, 1, undefined, kind => failures.push(kind));
  const sql = admitSql(raw, gate);
  try {
    const lazy = sql`SELECT 1`;
    expect(gate.active).toBe(0); expect(failures).toEqual([]);
    await expect(Promise.resolve(lazy)).rejects.toBeDefined();
    expect(gate.active).toBe(0); expect(failures).toEqual(["operation"]);
    await expect(sql.begin(async tx => { await tx`SELECT 1`; })).rejects.toBeDefined();
    await expect(sql.reserve()).rejects.toBeDefined();
    expect(gate.active).toBe(0); expect(failures).toEqual(["operation", "operation", "operation"]);
    const release = await gate.acquire();
    await expect(Promise.resolve(sql`SELECT 2`)).rejects.toHaveProperty("code", "DB_POOL_TIMEOUT");
    release();
    expect(failures).toEqual(["operation", "operation", "operation", "acquire_timeout"]);
  } finally { await gate.close(); await raw.end({ timeout: 0 }); }
});
