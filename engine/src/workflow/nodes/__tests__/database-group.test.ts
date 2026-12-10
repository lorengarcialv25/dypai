import { describe, it, expect, mock, beforeEach } from "bun:test";
import { mockContext } from "./helpers";
import { buildMySqlWhere, quoteIdentifier } from "../mysql/utils";

// ─── MySQL: pure helpers need no connection ──────────────────────

describe("MySQL helpers", () => {
  describe("quoteIdentifier", () => {
    it("backticks a valid identifier", () => {
      expect(quoteIdentifier("users")).toBe("`users`");
      expect(quoteIdentifier("col_1$")).toBe("`col_1$`");
    });

    it("rejects anything that could break out of the quotes", () => {
      for (const bad of ["users`; DROP TABLE x --", "a b", "a-b", "a.b", "", "a'b"]) {
        expect(() => quoteIdentifier(bad)).toThrow("Invalid MySQL identifier");
      }
    });
  });

  describe("buildMySqlWhere", () => {
    it("returns nothing for an empty filter list", () => {
      expect(buildMySqlWhere([])).toEqual({ clause: "", values: [] });
    });

    it("ANDs conditions and binds every value", () => {
      const { clause, values } = buildMySqlWhere([
        { column: "status", operator: "eq", value: "active" },
        { column: "age", operator: "gte", value: 18 },
      ]);
      expect(clause).toBe(" WHERE `status` = ? AND `age` >= ?");
      expect(values).toEqual(["active", 18]);
    });

    it("wraps LIKE values in wildcards unless the author supplied them", () => {
      expect(buildMySqlWhere([{ column: "n", operator: "like", value: "ana" }]).values).toEqual(["%ana%"]);
      expect(buildMySqlWhere([{ column: "n", operator: "like", value: "ana%" }]).values).toEqual(["ana%"]);
    });

    it("emits IS NULL without a bind", () => {
      const { clause, values } = buildMySqlWhere([{ column: "deleted_at", operator: "is_null" }]);
      expect(clause).toBe(" WHERE `deleted_at` IS NULL");
      expect(values).toEqual([]);
    });

    it("expands IN into one placeholder per item", () => {
      const { clause, values } = buildMySqlWhere([{ column: "id", operator: "in", value: [1, 2, 3] }]);
      expect(clause).toBe(" WHERE `id` IN (?,?,?)");
      expect(values).toEqual([1, 2, 3]);
    });

    it("never interpolates a value into the SQL string", () => {
      const { clause, values } = buildMySqlWhere([
        { column: "name", operator: "eq", value: "'; DROP TABLE users; --" },
      ]);
      expect(clause).toBe(" WHERE `name` = ?");
      expect(clause).not.toContain("DROP");
      expect(values[0]).toBe("'; DROP TABLE users; --");
    });

    it("rejects an injected column name", () => {
      expect(() => buildMySqlWhere([{ column: "a`; DROP TABLE x --", operator: "eq", value: 1 }]))
        .toThrow("Invalid MySQL identifier");
    });

    it("rejects a filter with no column and an unknown operator", () => {
      expect(() => buildMySqlWhere([{ operator: "eq", value: 1 }])).toThrow("missing 'column'");
      expect(() => buildMySqlWhere([{ column: "a", operator: "wat" }])).toThrow("Unsupported filter operator");
    });
  });
});

// ─── MySQL node: connection mocked ───────────────────────────────

let lastQuery = "";
let lastValues: any[] = [];
let mysqlEnded = false;

mock.module("../mysql/utils", () => ({
  ...require("../mysql/utils"),
  createMySqlConnection: () => ({
    unsafe: (q: string, v: any[]) => {
      lastQuery = q;
      lastValues = v ?? [];
      return Promise.resolve([{ id: 1 }]);
    },
    end: async () => { mysqlEnded = true; },
  }),
}));

const { MySqlNode } = await import("../mysql");

const myCreds = {
  credentials: { host: "db.test", port: 3306, database: "app", username: "u", password: "p" },
};

beforeEach(() => { lastQuery = ""; lastValues = []; mysqlEnded = false; });

describe("MySQL Node", () => {
  it("passes ? parameters straight through on a raw query", async () => {
    await MySqlNode.run(mockContext(
      { operation: "query", query: "SELECT * FROM users WHERE id = ?", params: [7] }, myCreds));

    expect(lastQuery).toBe("SELECT * FROM users WHERE id = ?");
    expect(lastValues).toEqual([7]);
  });

  it("builds a SELECT with quoted identifiers and bound filters", async () => {
    await MySqlNode.run(mockContext(
      { operation: "select", table_name: "users", filters: [{ column: "status", operator: "eq", value: "a" }],
        sort_by: "created_at", order: "DESC", limit: 25, offset: 5 },
      myCreds));

    expect(lastQuery).toBe(
      "SELECT * FROM `users` WHERE `status` = ? ORDER BY `created_at` DESC LIMIT 25 OFFSET 5");
    expect(lastValues).toEqual(["a"]);
  });

  it("refuses a non-integer limit rather than interpolating it", async () => {
    await expect(MySqlNode.run(mockContext(
      { operation: "select", table_name: "users", limit: "10; DROP TABLE x" }, myCreds)))
      .rejects.toThrow("non-negative integers");
  });

  it("builds a multi-row insert with one placeholder group per row", async () => {
    await MySqlNode.run(mockContext(
      { operation: "insert", table_name: "users", data: [{ name: "A", age: 1 }, { name: "B", age: 2 }] },
      myCreds));

    expect(lastQuery).toBe("INSERT INTO `users` (`name`,`age`) VALUES (?,?),(?,?)");
    expect(lastValues).toEqual(["A", 1, "B", 2]);
  });

  it("fills missing columns with null on a bulk insert", async () => {
    await MySqlNode.run(mockContext(
      { operation: "insert", table_name: "t", data: [{ a: 1, b: 2 }, { a: 3 }] }, myCreds));
    expect(lastValues).toEqual([1, 2, 3, null]);
  });

  it("orders SET values before WHERE values on update", async () => {
    await MySqlNode.run(mockContext(
      { operation: "update", table_name: "users", data: { name: "Nuevo" },
        filters: [{ column: "id", operator: "eq", value: 7 }] },
      myCreds));

    expect(lastQuery).toBe("UPDATE `users` SET `name` = ? WHERE `id` = ?");
    expect(lastValues).toEqual(["Nuevo", 7]);
  });

  it("always closes the connection, including on failure", async () => {
    await MySqlNode.run(mockContext({ operation: "query", query: "SELECT 1" }, myCreds));
    expect(mysqlEnded).toBe(true);

    mysqlEnded = false;
    await expect(MySqlNode.run(mockContext({ operation: "nope" }, myCreds))).rejects.toThrow();
    expect(mysqlEnded).toBe(true);
  });

  it("fails fast on an incomplete credential", async () => {
    await expect(MySqlNode.run(mockContext({ operation: "query", query: "SELECT 1" },
      { credentials: { host: "h" } }))).rejects.toThrow("credential is incomplete");
  });

  describe("validate()", () => {
    it("blocks an unfiltered update or delete", () => {
      expect(MySqlNode.validate!({ operation: "delete", table_name: "t" })[0].detail).toContain("EVERY row");
    });
    it("steers writes away from the read-only Query operation", () => {
      expect(MySqlNode.validate!({ operation: "query", query: "DROP TABLE t" })[0].detail)
        .toContain("Execute operation");
    });
    it("accepts SHOW and DESCRIBE as reads", () => {
      expect(MySqlNode.validate!({ operation: "query", query: "SHOW TABLES" })).toEqual([]);
    });
    it("catches malformed JSON in data and params", () => {
      expect(MySqlNode.validate!({ operation: "insert", table_name: "t", data: "{no" })[0].detail)
        .toContain("'data' is not valid JSON");
    });
  });

  it("normalizes MySQL error codes", () => {
    const norm = (m: string) => MySqlNode.normalizeError!({
      error: new Error(m), step: { node_type: "mysql" }, input: {}, context: {} as any,
    });
    expect(norm("ER_ACCESS_DENIED_ERROR")).toContain("Check user and password");
    expect(norm("ER_DUP_ENTRY: Duplicate entry")).toContain("Unique constraint violation");
    expect(norm("connect ECONNREFUSED")).toContain("Check host, port and firewall");
  });
});

// ─── Redis node: client mocked ───────────────────────────────────

const redisCalls: { cmd: string; args: any[] }[] = [];
let redisQuit = false;
let scanScript: any[][] = [];
let getReturn: any = null;

function fakeRedis() {
  const record = (cmd: string, result: any) => (...args: any[]) => {
    redisCalls.push({ cmd, args });
    return Promise.resolve(result);
  };
  let scanIdx = 0;
  return {
    get: record("get", getReturn),
    set: record("set", "OK"),
    del: record("del", 1),
    exists: record("exists", 1),
    incrby: record("incrby", 5),
    incrbyfloat: record("incrbyfloat", "2.5"),
    expire: record("expire", 1),
    hgetall: record("hgetall", { a: "1" }),
    hset: record("hset", 1),
    lpush: record("lpush", 3),
    rpush: record("rpush", 3),
    lrange: record("lrange", ['{"a":1}', "texto"]),
    publish: record("publish", 2),
    scan: (...args: any[]) => {
      redisCalls.push({ cmd: "scan", args });
      return Promise.resolve(scanScript[scanIdx++] ?? ["0", []]);
    },
    quit: async () => { redisQuit = true; return "OK"; },
    disconnect: () => {},
  };
}

mock.module("../redis/utils", () => ({ createRedisConnection: () => fakeRedis() }));
const { RedisNode } = await import("../redis");

const redisCreds = { credentials: { host: "redis.test", port: 6379 } };

beforeEach(() => {
  redisCalls.length = 0;
  redisQuit = false;
  scanScript = [];
  getReturn = null;
});

describe("Redis Node", () => {
  it("parses stored JSON on get by default", async () => {
    getReturn = '{"a":1}';
    const result = await RedisNode.run(mockContext({ operation: "get", key: "k" }, redisCreds));
    expect(result).toEqual({ key: "k", value: { a: 1 }, found: true });
  });

  it("returns plain strings untouched", async () => {
    getReturn = "hola";
    const result = await RedisNode.run(mockContext({ operation: "get", key: "k" }, redisCreds));
    expect(result.value).toBe("hola");
  });

  it("reports a miss instead of pretending the value is null", async () => {
    getReturn = null;
    const result = await RedisNode.run(mockContext({ operation: "get", key: "k" }, redisCreds));
    expect(result).toEqual({ key: "k", value: null, found: false });
  });

  it("serialises objects on set and applies a TTL", async () => {
    await RedisNode.run(mockContext(
      { operation: "set", key: "k", value: { a: 1 }, ttl: 60 }, redisCreds));
    const call = redisCalls.find((c) => c.cmd === "set")!;
    expect(call.args).toEqual(["k", '{"a":1}', "EX", 60]);
  });

  it("omits the TTL when none is given", async () => {
    await RedisNode.run(mockContext({ operation: "set", key: "k", value: "v" }, redisCreds));
    expect(redisCalls.find((c) => c.cmd === "set")!.args).toEqual(["k", "v"]);
  });

  it("uses SCAN rather than the blocking KEYS command", async () => {
    scanScript = [["12", ["a", "b"]], ["0", ["c"]]];
    const result = await RedisNode.run(mockContext(
      { operation: "keys", pattern: "session:*", limit: 100 }, redisCreds));

    expect(result.keys).toEqual(["a", "b", "c"]);
    expect(redisCalls.filter((c) => c.cmd === "scan")).toHaveLength(2);
    expect(redisCalls.some((c) => c.cmd === "keys")).toBe(false);
  });

  it("stops scanning once the limit is reached", async () => {
    scanScript = [["12", ["a", "b", "c"]], ["0", ["d"]]];
    const result = await RedisNode.run(mockContext(
      { operation: "keys", pattern: "s:*", limit: 2 }, redisCreds));
    expect(result.keys).toEqual(["a", "b"]);
  });

  it("picks incrby for integers and incrbyfloat for decimals", async () => {
    await RedisNode.run(mockContext({ operation: "incr", key: "k", amount: 2 }, redisCreds));
    expect(redisCalls.some((c) => c.cmd === "incrby")).toBe(true);

    redisCalls.length = 0;
    await RedisNode.run(mockContext({ operation: "incr", key: "k", amount: 0.5 }, redisCreds));
    expect(redisCalls.some((c) => c.cmd === "incrbyfloat")).toBe(true);
  });

  it("flattens a hash object into field/value pairs", async () => {
    await RedisNode.run(mockContext(
      { operation: "hset", key: "h", fields: { a: 1, b: "x" } }, redisCreds));
    expect(redisCalls.find((c) => c.cmd === "hset")!.args).toEqual(["h", "a", "1", "b", "x"]);
  });

  it("pushes to the head or the tail as asked", async () => {
    await RedisNode.run(mockContext({ operation: "push", key: "l", value: "v", side: "left" }, redisCreds));
    expect(redisCalls.some((c) => c.cmd === "lpush")).toBe(true);

    redisCalls.length = 0;
    await RedisNode.run(mockContext({ operation: "push", key: "l", value: "v" }, redisCreds));
    expect(redisCalls.some((c) => c.cmd === "rpush")).toBe(true);
  });

  it("parses JSON items in a list range", async () => {
    const result = await RedisNode.run(mockContext({ operation: "lrange", key: "l" }, redisCreds));
    expect(result.items).toEqual([{ a: 1 }, "texto"]);
  });

  it("closes the client even when the operation fails", async () => {
    await expect(RedisNode.run(mockContext({ operation: "nope" }, redisCreds))).rejects.toThrow();
    expect(redisQuit).toBe(true);
  });

  describe("validate()", () => {
    it("warns about scanning the whole keyspace", () => {
      expect(RedisNode.validate!({ operation: "keys", pattern: "*" })[0].detail)
        .toContain("entire keyspace");
      expect(RedisNode.validate!({ operation: "keys", pattern: "session:*" })).toEqual([]);
    });

    it("rejects a non-object hash payload", () => {
      expect(RedisNode.validate!({ operation: "hset", fields: "[1,2]" })[0].detail)
        .toContain("must be a JSON object");
    });

    it("rejects a non-positive TTL", () => {
      expect(RedisNode.validate!({ operation: "expire", ttl: 0 })[0].detail).toContain("positive number");
      expect(RedisNode.validate!({ operation: "expire", ttl: 60 })).toEqual([]);
    });
  });

  it("normalizes Redis errors", () => {
    const norm = (m: string) => RedisNode.normalizeError!({
      error: new Error(m), step: { node_type: "redis" }, input: {}, context: {} as any,
    });
    expect(norm("WRONGTYPE Operation against a key")).toContain("different Redis type");
    expect(norm("NOAUTH Authentication required")).toContain("rejected the credentials");
  });
});
