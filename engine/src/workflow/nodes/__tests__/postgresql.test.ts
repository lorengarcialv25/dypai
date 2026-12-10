import { describe, it, expect, mock, beforeEach } from "bun:test";
import { mockContext } from "./helpers";

/**
 * The node opens a real connection through `createExternalPostgresConnection`,
 * so that module is mocked with a fake `sql` that records what it was asked to
 * run. The fake supports the three shapes postgres.js exposes and the node
 * uses: the template tag (sql`...`), the identifier/values helper (sql(x) and
 * sql(rows, columns)), and sql.unsafe() for raw statements.
 */
const mockRows = [
  { id: 1, name: "Alice", email: "alice@test.com" },
  { id: 2, name: "Bob", email: "bob@test.com" },
];

let lastQuery = "";
let lastValues: any[] = [];
let ended = false;
let lastHelperCall: { value: any; columns: any[] } | null = null;

const FRAGMENT = Symbol("fragment");

function makeSql() {
  const sql: any = (first: any, ...rest: any[]) => {
    // Template tag: sql`SELECT ...`
    if (Array.isArray(first) && "raw" in first) {
      lastQuery = first.join("?").replace(/\s+/g, " ").trim();
      const result: any = Promise.resolve(mockRows);
      result[FRAGMENT] = true;
      return result;
    }
    // Identifier / values helper: sql("col"), sql(rows, ...columns)
    lastHelperCall = { value: first, columns: rest };
    return { [FRAGMENT]: true, value: first, columns: rest };
  };
  sql.unsafe = (query: string, values: any[]) => {
    lastQuery = query;
    lastValues = values ?? [];
    return Promise.resolve(mockRows);
  };
  sql.end = async () => { ended = true; };
  return sql;
}

mock.module("../postgresql/utils", () => ({
  createExternalPostgresConnection: () => makeSql(),
}));

const { PostgresNode, PostgresCredentials } = await import("../postgresql");

const creds = {
  credentials: {
    host: "db.test", port: 5432, database: "testdb",
    username: "test", password: "secret", ssl: "required",
  },
};

beforeEach(() => { lastQuery = ""; lastValues = []; ended = false; lastHelperCall = null; });

describe("PostgreSQL Node", () => {
  describe("metadata", () => {
    it("is registered in the Data category with a credential", () => {
      expect(PostgresNode.type).toBe("postgresql");
      expect(PostgresNode.category).toBe("Data");
      expect(PostgresNode.credentials).toEqual({ type: "postgresql", required: true });
    });

    it("exposes read and write operations", () => {
      const ops = PostgresNode.parameters
        .find((p: any) => p.name === "operation")!
        .options!.map((o: any) => o.value);
      expect(ops).toEqual(["query", "execute", "select", "insert", "update", "delete"]);
    });

    it("marks the SQL field raw so ${...} is not expanded before binding", () => {
      const sqlParam = PostgresNode.parameters.find((p: any) => p.name === "query")!;
      expect(sqlParam.renderMode).toBe("raw");
      expect(sqlParam.typeOptions?.language).toBe("sql");
    });

    it("declares the connection fields on the credential", () => {
      const names = PostgresCredentials.schema_json.properties.map((p: any) => p.name);
      expect(names).toEqual(["host", "port", "database", "username", "password", "ssl"]);
      expect(PostgresCredentials.name).toBe("postgresql");
    });
  });

  describe("query / execute", () => {
    it("runs a SELECT and returns the rows", async () => {
      const ctx = mockContext({ operation: "query", query: "SELECT * FROM users LIMIT 10" }, creds);
      const result = await PostgresNode.run(ctx);

      expect(lastQuery).toBe("SELECT * FROM users LIMIT 10");
      expect(result).toEqual(mockRows);
    });

    it("turns {variable} into a bind param instead of interpolating", async () => {
      const ctx = mockContext(
        { operation: "query", query: "SELECT * FROM users WHERE email = {email}", params: { email: "a@b.com" } },
        creds
      );
      await PostgresNode.run(ctx);

      expect(lastQuery).toContain("$1");
      expect(lastQuery).not.toContain("a@b.com");
      expect(lastValues).toEqual(["a@b.com"]);
    });

    it("runs write statements under execute", async () => {
      const ctx = mockContext(
        { operation: "execute", query: "UPDATE users SET active = true WHERE id = {id}", params: { id: 5 } },
        creds
      );
      await PostgresNode.run(ctx);

      expect(lastQuery).toContain("UPDATE users");
      expect(lastValues).toEqual([5]);
    });

    it("always closes the connection", async () => {
      await PostgresNode.run(mockContext({ operation: "query", query: "SELECT 1" }, creds));
      expect(ended).toBe(true);
    });

    it("closes the connection even when the statement fails", async () => {
      const ctx = mockContext({ operation: "nope" }, creds);
      await expect(PostgresNode.run(ctx)).rejects.toThrow("Unknown operation");
      expect(ended).toBe(true);
    });
  });

  describe("table operations", () => {
    it("builds a SELECT with limit and offset", async () => {
      const ctx = mockContext(
        { operation: "select", schema_name: "public", table_name: "users", limit: 25, offset: 10 },
        creds
      );
      const result = await PostgresNode.run(ctx);

      expect(result).toEqual(mockRows);
      expect(lastQuery).toContain("SELECT * FROM");
      expect(lastQuery).toContain("LIMIT");
      expect(lastQuery).toContain("OFFSET");
    });

    it("adds RETURNING * by default on insert", async () => {
      const ctx = mockContext(
        { operation: "insert", table_name: "users", data: { name: "Ana" } },
        creds
      );
      await PostgresNode.run(ctx);
      expect(lastQuery).toContain("INSERT INTO");
      expect(lastQuery).toContain("RETURNING *");
    });

    it("omits RETURNING when asked", async () => {
      const ctx = mockContext(
        { operation: "insert", table_name: "users", data: { name: "Ana" }, returning: false },
        creds
      );
      await PostgresNode.run(ctx);
      expect(lastQuery).not.toContain("RETURNING");
    });

    it("passes column names as separate args, not as one array", async () => {
      // postgres.js signature is sql(rows, 'a', 'b'); passing ["a","b"] would
      // create a single column literally named "a,b".
      const ctx = mockContext(
        { operation: "insert", table_name: "users", data: { name: "Ana", email: "a@b.com" } },
        creds
      );
      await PostgresNode.run(ctx);

      expect(lastHelperCall!.columns).toEqual(["name", "email"]);
      expect(lastHelperCall!.columns).not.toEqual([["name", "email"]]);
    });

    it("rejects an insert with no columns", async () => {
      const ctx = mockContext({ operation: "insert", table_name: "users", data: {} }, creds);
      await expect(PostgresNode.run(ctx)).rejects.toThrow("no columns to insert");
    });

    it("rejects an update whose data is not an object", async () => {
      const ctx = mockContext(
        { operation: "update", table_name: "users", data: [{ a: 1 }], filters: [{ column: "id", operator: "eq", value: 1 }] },
        creds
      );
      await expect(PostgresNode.run(ctx)).rejects.toThrow("non-empty object");
    });

    it("refuses to touch a blocked schema", async () => {
      const ctx = mockContext({ operation: "select", schema_name: "pg_catalog", table_name: "pg_user" }, creds);
      await expect(PostgresNode.run(ctx)).rejects.toThrow(/not allowed/i);
    });

    it("rejects an injected table name", async () => {
      const ctx = mockContext({ operation: "select", table_name: "users; DROP TABLE x" }, creds);
      await expect(PostgresNode.run(ctx)).rejects.toThrow("Invalid table name");
    });
  });

  it("fails fast when the credential is incomplete", async () => {
    const ctx = mockContext({ operation: "query", query: "SELECT 1" }, { credentials: { host: "db" } });
    await expect(PostgresNode.run(ctx)).rejects.toThrow("credential is incomplete");
  });

  describe("validate()", () => {
    it("blocks an unfiltered update or delete", () => {
      expect(PostgresNode.validate!({ operation: "update", table_name: "users", data: { a: 1 } })[0].detail)
        .toContain("EVERY row");
      expect(PostgresNode.validate!({ operation: "delete", table_name: "users" })[0].detail)
        .toContain("EVERY row");
    });

    it("allows them once filtered", () => {
      expect(PostgresNode.validate!({
        operation: "delete", table_name: "users", filters: [{ column: "id", operator: "eq", value: 1 }],
      })).toEqual([]);
    });

    it("steers write statements away from the read-only Query operation", () => {
      expect(PostgresNode.validate!({ operation: "query", query: "DELETE FROM users" })[0].detail)
        .toContain("Execute operation");
    });

    it("accepts SELECT, WITH and EXPLAIN under Query", () => {
      for (const q of ["SELECT 1", "WITH x AS (SELECT 1) SELECT * FROM x", "EXPLAIN SELECT 1"]) {
        expect(PostgresNode.validate!({ operation: "query", query: q })).toEqual([]);
      }
    });

    it("catches malformed data JSON", () => {
      expect(PostgresNode.validate!({ operation: "insert", table_name: "t", data: "{nope" })[0].detail)
        .toContain("not valid JSON");
    });

    it("rejects unsupported filter operators", () => {
      expect(PostgresNode.validate!({
        operation: "select", table_name: "t", filters: [{ column: "a", operator: "wat" }],
      })[0].detail).toContain("unsupported operator 'wat'");
    });

    it("accepts the filter vocabulary shared with dypai_database", () => {
      expect(PostgresNode.validate!({
        operation: "select", table_name: "t",
        filters: [{ column: "a", operator: "ilike", value: "x" }, { column: "b", operator: "is_null" }],
      })).toEqual([]);
    });

    it("catches a filter with no column", () => {
      expect(PostgresNode.validate!({
        operation: "select", table_name: "t", filters: [{ operator: "eq", value: 1 }],
      })[0].detail).toContain("missing 'column'");
    });
  });

  describe("normalizeError()", () => {
    const norm = (message: string) =>
      PostgresNode.normalizeError!({
        error: new Error(message), step: { node_type: "postgresql" }, input: {}, context: {} as any,
      });

    it("explains connection failures", () => {
      expect(norm("connect ECONNREFUSED 10.0.0.1:5432")).toContain("Check host, port and firewall");
      expect(norm("connect ETIMEDOUT")).toContain("timed out");
    });

    it("explains auth and permission failures", () => {
      expect(norm('password authentication failed for user "app"')).toContain("Check user and password");
      expect(norm("permission denied for table users")).toContain("lacks permission");
    });

    it("explains a missing table", () => {
      expect(norm('relation "users" does not exist')).toContain("Table not found");
    });

    it("explains a self-signed certificate", () => {
      expect(norm("self signed certificate in certificate chain")).toContain("SSL to 'preferred'");
    });

    it("passes unknown errors through untouched", () => {
      expect(norm("something else entirely")).toBe("something else entirely");
    });
  });
});
