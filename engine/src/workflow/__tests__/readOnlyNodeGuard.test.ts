import { expect, test } from "bun:test";
import { assertLearnedNode, assertReadOnlyNode } from "../readOnlyDatabase";

test("reading nodes run", () => {
  for (const [type, params] of [["set_fields", { operation: "compose" }], ["logic", { operation: "if" }], ["start_trigger", {}],
    ["dypai_database", { operation: "query", query: "SELECT * FROM t WHERE id = ${input.id} AND note = 'a;b'" }],
    ["dypai_database", { operation: "select", table: "t" }], ["dypai_database", { query: "SELECT 1;" }],
    ["dypai_storage", { operation: "list" }], ["dypai_storage", { operation: "download" }]] as const) {
    expect(() => assertReadOnlyNode(type, params as any)).not.toThrow();
  }
});

test("anything else is refused on the parameters about to run", () => {
  for (const [type, params] of [["dypai_storage", { operation: "delete" }], ["dypai_storage", { operation: "upload" }],
    ["dypai_storage", {}], ["dypai_database", { operation: "mutation", table: "t" }], ["dypai_database", { operation: "delete" }],
    ["dypai_database", { query: "SELECT 1; COMMIT; BEGIN READ WRITE; SELECT * FROM v" }],
    ["dypai_database", { query: "SELECT 1 /* x */" }], ["dypai_database", { query: "SELECT $$x$$" }],
    ["dypai_database", { query: "SELECT E'\\''; COMMIT; BEGIN READ WRITE; SELECT public.f(5); COMMIT; SELECT 'end'" }],
    ["dypai_database", { query: "SELECT U&'d\\0061t'" }], ["dypai_database", { operation: "custom_query", query: "SELECT 1" }],
    ["http_request", { method: "GET" }], ["javascript_code", {}], ["dypai_mail", {}], ["agent", {}], ["unknown_node", {}]] as const) {
    expect(() => assertReadOnlyNode(type, params as any)).toThrow(/learned read/);
  }
});


test("a learned write may insert or update the app's own tables, nothing more", () => {
  for (const [type, params] of [["dypai_database", { operation: "mutation", table: "bookings", update: { a: 1 }, where: { id: 1 } }],
    ["dypai_database", { operation: "mutation", table: "bookings", insert: { a: 1 }, delete: false }],
    ["dypai_database", { query: "UPDATE bookings SET status = 'done' WHERE id = ${input.id}" }],
    ["dypai_storage", { operation: "upload" }], ["set_fields", {}]] as const) {
    expect(() => assertLearnedNode("write", type, params as any)).not.toThrow();
  }
  for (const [type, params] of [["dypai_database", { operation: "mutation", table: "bookings", delete: true, where: { id: 1 } }],
    // GPT round 5: a delete switch resolved at run time.
    ["dypai_database", { operation: "mutation", table: "bookings", delete: "true", where: { id: 1 } }],
    ["dypai_database", { operation: "delete", table: "bookings" }],
    ["dypai_database", { query: "DELETE FROM bookings WHERE id = 1" }],
    // GPT round 5: identity data is administration.
    ["dypai_database", { query: "UPDATE auth.\"user\" SET role='admin' WHERE id=${input.id}" }],
    ["dypai_database", { operation: "mutation", table: "auth.user", update: { role: "admin" } }],
    ["dypai_database", { operation: "select", table: "users", schema_name: "auth" }],
    ["dypai_database", { query: "TRUNCATE bookings" }], ["dypai_database", { query: "GRANT ALL ON t TO public" }],
    ["dypai_storage", { operation: "delete" }], ["http_request", {}], ["javascript_code", {}], ["dypai_mail", {}]] as const) {
    expect(() => assertLearnedNode("write", type, params as any)).toThrow(/learned write/);
  }
  expect(() => assertReadOnlyNode("dypai_database", { operation: "mutation", table: "bookings", update: { a: 1 } })).toThrow(/learned read/);
  expect(() => assertReadOnlyNode("dypai_database", { query: "SELECT email FROM auth.users" })).toThrow(/learned read/);
});


test("semantic search is not a learned read (it sends text to an external model)", () => {
  expect(() => assertLearnedNode("read", "dypai_database", { operation: "semantic_search", search_query: "x" })).toThrow(/learned read/);
});

test("a learned run never loads project secrets", async () => {
  const { requestSqlStorage } = await import("../../core/db");
  const { stepExecutor } = await import("../stepExecutor");
  const { WorkflowContext } = await import("../context");
  const context = new WorkflowContext({}, { id: "u", role: "admin" }, { learnedEffect: "read" });
  // Any database access (e.g. reading system.credentials) would throw here.
  const noDatabase: any = new Proxy(function () {}, { apply: () => { throw new Error("database touched"); },
    get: () => { throw new Error("database touched"); } });
  const result = await requestSqlStorage.run(noDatabase, () => stepExecutor.executeStep({ id: "f", node_type: "set_fields",
    parameters: { operation: "compose", fields: { token: "${secrets.API_KEY}" } } } as any, context));
  expect(context.projectSecrets).toEqual({});
  expect(JSON.stringify(result)).not.toContain("database touched");
});
