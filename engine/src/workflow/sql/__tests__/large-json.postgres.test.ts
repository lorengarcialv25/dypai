import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import postgres from "postgres";
import { typeBindValues, typeBindValuesAuto } from "../typed-binds";

// Only opt in against a disposable test database. No project/production URL fallback.
const url = process.env.TEST_TYPED_BINDS_DATABASE_URL;
const sizes = [99_999, 100_000, 100_001, 120_000, 250_000, 1_000_000, 5_000_000, 10_000_000];

describe.skipIf(!url)("large JSON real PostgreSQL persistence", () => {
  let sql: ReturnType<typeof postgres>;
  beforeAll(async () => {
    sql = postgres(url!, { max: 1 });
    await sql`CREATE TEMP TABLE large_json_binds (id int PRIMARY KEY, body jsonb, document json)`;
  });
  afterAll(async () => { if (sql) await sql.end(); });

  for (const size of sizes) {
    it(`preserves every field at ${size} characters through save and reload`, async () => {
      const data = [{ nombre: "Desayuno 🥑", opciones: [{ items: [{ nombre: "ñ", padding: "" }] }] }, { tail: "END" }];
      data[0]!.opciones![0]!.items[0]!.padding = "ñ".repeat(size - JSON.stringify(data).length);
      const encoded = JSON.stringify(data);
      expect(encoded.length).toBe(size);
      const started = performance.now();

      // Same defensive CASE as the affected save-meal-plan, then a new SELECT
      // checks the stored data against PG's own parsing of the original text.
      const save = `INSERT INTO large_json_binds (id, body) VALUES
        (1, CASE WHEN jsonb_typeof($1::jsonb) = 'array' THEN $1::jsonb ELSE '[]'::jsonb END)
        ON CONFLICT (id) DO UPDATE SET body = EXCLUDED.body`;
      await sql.unsafe(save, await typeBindValuesAuto(sql, save, [encoded], new Set([0])));
      const check = async () => {
        const [row] = await sql`SELECT jsonb_typeof(body) AS kind, jsonb_array_length(body) AS entries,
          body = ${encoded}::text::jsonb AS identical FROM large_json_binds WHERE id = 1`;
        expect(row).toEqual({ kind: "array", entries: 2, identical: true });
      };
      await check();

      // Column-inferred OIDs, both jsonb and json, without explicit casts.
      const inferred = "UPDATE large_json_binds SET body = $1, document = $2 WHERE id = 1";
      await sql.unsafe(inferred, await typeBindValuesAuto(sql, inferred, [encoded, encoded]));
      await check();
      const [document] = await sql`SELECT json_typeof(document) AS kind,
        document::jsonb = ${encoded}::text::jsonb AS identical FROM large_json_binds WHERE id = 1`;
      expect(document).toEqual({ kind: "array", identical: true });

      // Legacy/fallback shape inference must also round-trip large objects.
      const object = JSON.stringify({ comidas: data, tail: "END" });
      await sql.unsafe("UPDATE large_json_binds SET body = $1 WHERE id = 1", typeBindValues(sql, [object]) as any[]);
      const [legacy] = await sql`SELECT jsonb_typeof(body) AS kind,
        body = ${object}::text::jsonb AS identical FROM large_json_binds WHERE id = 1`;
      expect(legacy).toEqual({ kind: "object", identical: true });
      console.log(JSON.stringify({ characters: size, bytes: Buffer.byteLength(encoded), roundTrip: true, elapsedMs: Math.round(performance.now() - started) }));
    }, 30_000);
  }
});
