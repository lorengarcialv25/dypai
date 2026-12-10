import { afterAll, beforeAll, expect, test } from "bun:test";
import postgres from "postgres";
import { runWithReadOnlyDatabase } from "../readOnlyDatabase";
import { executeWithDeclaredContract } from "../nodes/dypai-database/query-result-contract";

// Real PostgreSQL (explicit, isolated DSN only): the guarantee is the database's, not a mock's.
const DSN = process.env.ENGINE_READ_ONLY_TEST_DSN;
const maybe = DSN ? test : test.skip;
let sql: ReturnType<typeof postgres>;

beforeAll(async () => {
  if (!DSN) return;
  sql = postgres(DSN, { max: 1, onnotice: () => {} });
  await sql`CREATE SCHEMA IF NOT EXISTS engine_read_only_test`;
  await sql`CREATE TABLE IF NOT EXISTS engine_read_only_test.payments(id serial primary key, amount int)`;
  await sql`TRUNCATE engine_read_only_test.payments`;
  await sql`INSERT INTO engine_read_only_test.payments(amount) VALUES (10)`;
  // A "read" that writes: the shape found in real apps (SELECT public.register_payment(...)).
  await sql.unsafe(`CREATE OR REPLACE FUNCTION engine_read_only_test.register_payment(value int) RETURNS int LANGUAGE sql AS
    'INSERT INTO engine_read_only_test.payments(amount) VALUES (value) RETURNING id'`);
});
afterAll(async () => {
  if (!DSN) return;
  await sql`DROP SCHEMA engine_read_only_test CASCADE`;
  await sql.end();
});

maybe("reads work, including the node's own nested transaction", async () => {
  const rows = await runWithReadOnlyDatabase(sql as any, (db) => db`SELECT count(*)::int AS n FROM engine_read_only_test.payments`);
  expect(rows[0].n).toBe(1);
  const contracted = await runWithReadOnlyDatabase(sql as any, (db) => executeWithDeclaredContract(db,
    { output_cardinality: "single" }, "SELECT", (inner) => inner`SELECT sum(amount)::int AS total FROM engine_read_only_test.payments`));
  expect(contracted).toEqual([{ total: 10 }]);
});

maybe("PostgreSQL refuses every write, also one hidden in a function or a nested transaction", async () => {
  for (const attempt of [
    (db: any) => db`INSERT INTO engine_read_only_test.payments(amount) VALUES (99)`,
    (db: any) => db`SELECT engine_read_only_test.register_payment(99)`,
    (db: any) => db.begin((inner: any) => inner`UPDATE engine_read_only_test.payments SET amount = 0`),
    (db: any) => db.unsafe("SET TRANSACTION READ WRITE"),
  ]) {
    await expect(runWithReadOnlyDatabase(sql as any, attempt)).rejects.toThrow(/read-only transaction|read-write mode/i);
  }
  const [{ n, total }] = await sql`SELECT count(*)::int AS n, sum(amount)::int AS total FROM engine_read_only_test.payments`;
  expect([n, total]).toEqual([1, 10]);
});

// The full node path (stepExecutor → registry node → ctx.sql), not only the helper.
maybe("a learned read run through the real stepExecutor cannot write, even through a function", async () => {
  const { requestSqlStorage } = await import("../../core/db");
  const { stepExecutor } = await import("../stepExecutor");
  const { WorkflowContext } = await import("../context");
  const context = (readOnly: boolean) => {
    const value = new WorkflowContext({}, { id: "u", role: "admin" }, { readOnlyDatabase: readOnly });
    value.secretsLoaded = true;
    return value;
  };
  await requestSqlStorage.run(sql as any, async () => {
    const read = await stepExecutor.executeStep({ id: "q", node_type: "dypai_database",
      parameters: { operation: "query", query: "SELECT count(*)::int AS n FROM engine_read_only_test.payments" } } as any, context(true));
    expect(JSON.stringify(read)).toContain("1");
    await expect(stepExecutor.executeStep({ id: "w", node_type: "dypai_database",
      parameters: { operation: "query", query: "SELECT engine_read_only_test.register_payment(5)" } } as any, context(true)))
      .rejects.toThrow(/read-only transaction/i);
    await expect(stepExecutor.executeStep({ id: "s", node_type: "dypai_storage",
      parameters: { operation: "delete", bucket: "b", path: "x" } } as any, context(true))).rejects.toThrow(/learned read/);
  });
  const [{ n }] = await sql`SELECT count(*)::int AS n FROM engine_read_only_test.payments`;
  expect(n).toBe(1);
});


const ESCAPE_EXPLOIT = "SELECT E'\\''; COMMIT; BEGIN READ WRITE; SELECT engine_read_only_test.register_payment(5); COMMIT; SELECT 'end'";

maybe("several statements can never end the read-only transaction, even if a scanner were fooled", async () => {
  // Independent of any SQL scanner: the extended protocol admits exactly one statement.
  for (const attempt of [
    (db: any) => db.unsafe(ESCAPE_EXPLOIT),
    (db: any) => db.unsafe("SELECT 1; COMMIT; BEGIN READ WRITE; SELECT engine_read_only_test.register_payment(5); COMMIT"),
    (db: any) => db.begin((inner: any) => inner.unsafe("SELECT 1; COMMIT; SELECT engine_read_only_test.register_payment(5)")),
  ]) {
    await expect(runWithReadOnlyDatabase(sql as any, attempt)).rejects.toThrow(/multiple commands|read-only/i);
  }
  const [{ n }] = await sql`SELECT count(*)::int AS n FROM engine_read_only_test.payments`;
  expect(n).toBe(1);
});

maybe("the escape-string exploit through the real stepExecutor is refused and writes nothing", async () => {
  const { requestSqlStorage } = await import("../../core/db");
  const { stepExecutor } = await import("../stepExecutor");
  const { WorkflowContext } = await import("../context");
  const context = new WorkflowContext({}, { id: "u", role: "admin" }, { readOnlyDatabase: true });
  context.secretsLoaded = true;
  await requestSqlStorage.run(sql as any, async () => {
    await expect(stepExecutor.executeStep({ id: "x", node_type: "dypai_database",
      parameters: { operation: "query", query: ESCAPE_EXPLOIT } } as any, context)).rejects.toThrow();
  });
  const [{ n }] = await sql`SELECT count(*)::int AS n FROM engine_read_only_test.payments`;
  expect(n).toBe(1);
});


maybe("non-database nodes of a learned read keep their own connections (no pool self-deadlock)", async () => {
  const { requestSqlStorage } = await import("../../core/db");
  const { stepExecutor } = await import("../stepExecutor");
  const { WorkflowContext } = await import("../context");
  const context = new WorkflowContext({}, { id: "u", role: "admin" }, { readOnlyDatabase: true, learnedEffect: "read" });
  context.secretsLoaded = true;
  const refusing = new Proxy(sql as any, { get: (target, prop) => prop === "begin" ? () => { throw new Error("no transaction expected"); } : target[prop] });
  await requestSqlStorage.run(refusing, async () => {
    const result = await stepExecutor.executeStep({ id: "f", node_type: "set_fields",
      parameters: { operation: "compose", fields: { ok: "yes" } } } as any, context);
    expect(JSON.stringify(result)).toContain("yes");
  });
});


maybe("the binding digest moves with the operation and with the database logic around it", async () => {
  const { ENDPOINT_BINDING_SQL } = await import("../../routers/endpointBinding");
  await sql`CREATE TABLE IF NOT EXISTS engine_read_only_test.endpoints(id uuid primary key, name text, revision bigint, input jsonb,
    allowed_roles text[], workflow_code jsonb, workflow jsonb, is_active boolean, is_tool boolean)`;
  await sql`INSERT INTO engine_read_only_test.endpoints VALUES ('00000000-0000-4000-8000-000000000001', 'list-x', 1, '{}', '{admin}',
    '{"nodes": []}', null, true, false) ON CONFLICT DO NOTHING`;
  const digest = async () => (await sql.unsafe(`SELECT ${ENDPOINT_BINDING_SQL} AS binding FROM engine_read_only_test.endpoints e`))[0].binding;
  const first = await digest();
  expect(first).toMatch(/^[0-9a-f]{64}$/);
  expect(await digest()).toBe(first);
  await sql`CREATE TABLE IF NOT EXISTS public.engine_binding_probe(id int)`;
  await sql.unsafe(`CREATE OR REPLACE FUNCTION public.engine_binding_probe_fn() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'`);
  try {
    const withFunction = await digest();
    expect(withFunction).not.toBe(first);
    await sql.unsafe(`CREATE TRIGGER engine_binding_probe_tg BEFORE INSERT ON public.engine_binding_probe FOR EACH ROW EXECUTE FUNCTION public.engine_binding_probe_fn()`);
    const withTrigger = await digest();
    expect(withTrigger).not.toBe(withFunction);
    await sql`UPDATE engine_read_only_test.endpoints SET workflow_code = '{"nodes": [{"node_type": "set_fields"}]}'`;
    expect(await digest()).not.toBe(withTrigger);
  } finally {
    await sql.unsafe("DROP TABLE IF EXISTS public.engine_binding_probe; DROP FUNCTION IF EXISTS public.engine_binding_probe_fn()");
  }
});
