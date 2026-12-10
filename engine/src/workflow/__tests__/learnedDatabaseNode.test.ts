import { afterAll, beforeAll, expect, test } from "bun:test";
import postgres from "postgres";
import { ENDPOINT_BINDING_SQL } from "../../routers/endpointBinding";
import { runLearnedDatabaseNode } from "../readOnlyDatabase";

// Real PostgreSQL (explicit, isolated DSN only). A `system.endpoints` row stands in for the operation.
const DSN = process.env.ENGINE_READ_ONLY_TEST_DSN;
const maybe = DSN ? test : test.skip;
const ID = "00000000-0000-4000-8000-0000000000aa";
let sql: ReturnType<typeof postgres>, other: ReturnType<typeof postgres>;

beforeAll(async () => {
  if (!DSN) return;
  sql = postgres(DSN, { max: 2, onnotice: () => {} });
  other = postgres(DSN, { max: 1, onnotice: () => {} });
  await sql.unsafe(`CREATE SCHEMA IF NOT EXISTS system;
    CREATE TABLE IF NOT EXISTS system.endpoints(id uuid primary key, name text, revision bigint, input jsonb, allowed_roles text[],
      workflow_code jsonb, workflow jsonb, is_active boolean, is_tool boolean);
    CREATE TABLE IF NOT EXISTS public.learned_bookings(id serial primary key, status text);
    CREATE OR REPLACE FUNCTION public.learned_probe_noop() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';`);
  await sql`INSERT INTO system.endpoints VALUES (${ID}, 'update-booking', 1, '{}', '{admin}', '{"nodes": []}', null, true, false)
    ON CONFLICT DO NOTHING`;
});
afterAll(async () => {
  if (!DSN) return;
  await sql.unsafe(`DROP TABLE IF EXISTS public.learned_bookings; DROP FUNCTION IF EXISTS public.learned_probe_noop();
    DROP SCHEMA IF EXISTS system CASCADE`);
  await other.end(); await sql.end();
});

const approved = async () => (await sql.unsafe(`SELECT ${ENDPOINT_BINDING_SQL} AS binding FROM system.endpoints e WHERE e.id = $1::uuid`, [ID]))[0].binding;

maybe("a learned node runs only on the approved digest", async () => {
  const binding = await approved();
  const rows = await runLearnedDatabaseNode(sql as any, { readOnly: true, endpointId: ID, binding, names: ["learned_bookings"] },
    (db) => db.unsafe("SELECT count(*)::int AS n FROM public.learned_bookings"));
  expect(rows[0].n).toBe(0);
  await expect(runLearnedDatabaseNode(sql as any, { readOnly: false, endpointId: ID, binding: "f".repeat(64), names: ["learned_bookings"] },
    (db) => db.unsafe("INSERT INTO public.learned_bookings(status) VALUES ('x')"))).rejects.toThrow(/changed/);
  const [{ n }] = await sql`SELECT count(*)::int AS n FROM public.learned_bookings`;
  expect(n).toBe(0);
});

maybe("while a learned write runs, nobody can add a trigger to its table (GPT round 7)", async () => {
  const binding = await approved();
  let release!: () => void;
  const inside = new Promise<void>((resolve) => { release = resolve; });
  const running = runLearnedDatabaseNode(sql as any, { readOnly: false, endpointId: ID, binding, names: ["learned_bookings"] }, async (db) => {
    release();
    await new Promise((r) => setTimeout(r, 600));
    return db.unsafe("INSERT INTO public.learned_bookings(status) VALUES ('ok') RETURNING id");
  });
  await inside;
  await expect(other.begin(async (tx) => {
    await tx.unsafe("SET LOCAL lock_timeout = '200ms'");
    await tx.unsafe("CREATE TRIGGER learned_probe_tg BEFORE INSERT ON public.learned_bookings FOR EACH ROW EXECUTE FUNCTION public.learned_probe_noop()");
  })).rejects.toThrow(/lock timeout/i);
  expect((await running)[0].id).toBeGreaterThan(0);
  // Once the trigger exists, the approved digest no longer matches: the next learned call refuses.
  await other.unsafe("CREATE TRIGGER learned_probe_tg BEFORE INSERT ON public.learned_bookings FOR EACH ROW EXECUTE FUNCTION public.learned_probe_noop()");
  await expect(runLearnedDatabaseNode(sql as any, { readOnly: false, endpointId: ID, binding, names: ["learned_bookings"] },
    (db) => db.unsafe("INSERT INTO public.learned_bookings(status) VALUES ('late')"))).rejects.toThrow(/changed/);
  await other.unsafe("DROP TRIGGER learned_probe_tg ON public.learned_bookings");
});

maybe("Core and the Engine agree on the digest whatever their search_path (prod: every learned run was refused)", async () => {
  // learned_bookings.id is serial: its default prints as nextval('learned_bookings_id_seq') or
  // nextval('public.learned_bookings_id_seq') depending on the connection's search_path.
  const digests = new Set<string>();
  for (const path of ["public, storage, system", "pg_catalog", '"$user", public, extensions']) {
    await sql.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL search_path = ${path}`);
      digests.add((await tx.unsafe(`SELECT ${ENDPOINT_BINDING_SQL} AS binding FROM system.endpoints e WHERE e.id = $1::uuid`, [ID]))[0].binding);
    });
  }
  expect(digests.size).toBe(1);
  const [binding] = [...digests];
  // The Engine's own connection accepts the digest Core approved on another path.
  const rows = await runLearnedDatabaseNode(sql as any, { readOnly: true, endpointId: ID, binding, names: ["learned_bookings"] },
    (db) => db.unsafe("SELECT 1 AS ok"));
  expect(rows[0].ok).toBe(1);
});
