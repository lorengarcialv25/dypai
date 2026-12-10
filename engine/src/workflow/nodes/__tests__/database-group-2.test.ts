import { describe, it, expect, mock, beforeEach } from "bun:test";
import { mockContext } from "./helpers";
import { buildMsSqlWhere, quoteIdentifier } from "../microsoft-sql/utils";
import { buildMongoQuery, buildMongoUri } from "../mongodb/utils";

// ─── Pure helpers ────────────────────────────────────────────────

describe("Microsoft SQL helpers", () => {
  describe("quoteIdentifier", () => {
    it("brackets a valid identifier", () => {
      expect(quoteIdentifier("Users")).toBe("[Users]");
      expect(quoteIdentifier("_col$1")).toBe("[_col$1]");
    });
    it("rejects anything that could break out of the brackets", () => {
      for (const bad of ["a]; DROP TABLE x --", "a b", "a-b", "a.b", "", "1abc"]) {
        expect(() => quoteIdentifier(bad)).toThrow("Invalid SQL Server identifier");
      }
    });
  });

  describe("buildMsSqlWhere", () => {
    it("returns nothing for an empty list", () => {
      expect(buildMsSqlWhere([])).toEqual({ clause: "", params: {} });
    });

    it("binds values to named parameters", () => {
      const { clause, params } = buildMsSqlWhere([
        { column: "Status", operator: "eq", value: "A" },
        { column: "Age", operator: "gte", value: 18 },
      ]);
      expect(clause).toBe(" WHERE [Status] = @p0 AND [Age] >= @p1");
      expect(params).toEqual({ p0: "A", p1: 18 });
    });

    it("uses <> for not-equal, as T-SQL prefers", () => {
      expect(buildMsSqlWhere([{ column: "A", operator: "neq", value: 1 }]).clause)
        .toBe(" WHERE [A] <> @p0");
    });

    it("continues numbering from an offset so SET binds do not collide", () => {
      const { clause, params } = buildMsSqlWhere([{ column: "Id", operator: "eq", value: 7 }], 3);
      expect(clause).toBe(" WHERE [Id] = @p3");
      expect(params).toEqual({ p3: 7 });
    });

    it("emits IS NULL without a bind", () => {
      const { clause, params } = buildMsSqlWhere([{ column: "D", operator: "is_null" }]);
      expect(clause).toBe(" WHERE [D] IS NULL");
      expect(params).toEqual({});
    });

    it("expands IN into one named bind per item", () => {
      const { clause, params } = buildMsSqlWhere([{ column: "Id", operator: "in", value: [1, 2] }]);
      expect(clause).toBe(" WHERE [Id] IN (@p0,@p1)");
      expect(params).toEqual({ p0: 1, p1: 2 });
    });

    it("never interpolates a value into the SQL", () => {
      const { clause, params } = buildMsSqlWhere([
        { column: "Name", operator: "eq", value: "'; DROP TABLE Users; --" },
      ]);
      expect(clause).toBe(" WHERE [Name] = @p0");
      expect(clause).not.toContain("DROP");
      expect(params.p0).toBe("'; DROP TABLE Users; --");
    });
  });
});

describe("MongoDB helpers", () => {
  describe("buildMongoUri", () => {
    it("prefers an explicit connection string", () => {
      expect(buildMongoUri({ connectionString: "mongodb://a/b" })).toBe("mongodb://a/b");
    });
    it("assembles a standard URI", () => {
      expect(buildMongoUri({ host: "db.test", port: 27018, database: "app", username: "u", password: "p" }))
        .toBe("mongodb://u:p@db.test:27018/app");
    });
    it("omits the port for SRV, which resolves it from DNS", () => {
      expect(buildMongoUri({ host: "cluster.mongodb.net", database: "app", username: "u", password: "p", srv: "true" }))
        .toBe("mongodb+srv://u:p@cluster.mongodb.net/app");
    });
    it("percent-encodes credentials that would break the URI", () => {
      expect(buildMongoUri({ host: "h", database: "d", username: "a@b", password: "p/w:d" }))
        .toBe("mongodb://a%40b:p%2Fw%3Ad@h:27017/d");
    });
    it("omits auth when no user is given", () => {
      expect(buildMongoUri({ host: "h", database: "d" })).toBe("mongodb://h:27017/d");
    });
    it("errors with neither a string nor a host", () => {
      expect(() => buildMongoUri({})).toThrow("connection string or a host");
    });
  });

  describe("buildMongoQuery", () => {
    it("returns an empty query for no filters", () => {
      expect(buildMongoQuery([])).toEqual({});
    });

    it("maps operators to Mongo's dollar form", () => {
      expect(buildMongoQuery([
        { column: "status", operator: "eq", value: "a" },
        { column: "age", operator: "gte", value: 18 },
      ])).toEqual({ status: { $eq: "a" }, age: { $gte: 18 } });
    });

    it("merges two conditions on the same field instead of overwriting", () => {
      expect(buildMongoQuery([
        { column: "age", operator: "gte", value: 10 },
        { column: "age", operator: "lte", value: 20 },
      ])).toEqual({ age: { $gte: 10, $lte: 20 } });
    });

    it("escapes regex metacharacters so like stays a literal match", () => {
      expect(buildMongoQuery([{ column: "n", operator: "like", value: "a.b*" }]))
        .toEqual({ n: { $regex: "a\\.b\\*", $options: "i" } });
    });

    it("maps null checks onto null comparisons", () => {
      expect(buildMongoQuery([{ column: "d", operator: "is_null" }])).toEqual({ d: { $eq: null } });
      expect(buildMongoQuery([{ column: "d", operator: "not_null" }])).toEqual({ d: { $ne: null } });
    });

    it("splits a comma string for IN", () => {
      expect(buildMongoQuery([{ column: "id", operator: "in", value: "1,2" }]))
        .toEqual({ id: { $in: ["1", "2"] } });
    });

    it("rejects a missing column and an unknown operator", () => {
      expect(() => buildMongoQuery([{ operator: "eq", value: 1 }])).toThrow("missing 'column'");
      expect(() => buildMongoQuery([{ column: "a", operator: "wat" }])).toThrow("Unsupported filter operator");
    });
  });
});

// ─── Microsoft SQL node: connection mocked ───────────────────────

let lastStatement = "";
let lastInputs: Record<string, any> = {};
let poolClosed = false;

mock.module("../microsoft-sql/utils", () => ({
  ...require("../microsoft-sql/utils"),
  createMsSqlConnection: async () => ({
    request: () => {
      const inputs: Record<string, any> = {};
      const req: any = {
        input: (k: string, v: any) => { inputs[k] = v; return req; },
        query: (q: string) => {
          lastStatement = q.replace(/\s+/g, " ").trim();
          lastInputs = inputs;
          return Promise.resolve({ recordset: [{ Id: 1 }] });
        },
      };
      return req;
    },
    close: async () => { poolClosed = true; },
  }),
}));

const { MsSqlNode } = await import("../microsoft-sql");
const msCreds = { credentials: { host: "sql.test", database: "app", username: "u", password: "p" } };

beforeEach(() => { lastStatement = ""; lastInputs = {}; poolClosed = false; });

describe("Microsoft SQL Node", () => {
  it("passes named parameters through on a raw query", async () => {
    await MsSqlNode.run(mockContext(
      { operation: "query", query: "SELECT * FROM Users WHERE Id = @id", params: { id: 7 } }, msCreds));

    expect(lastStatement).toBe("SELECT * FROM Users WHERE Id = @id");
    expect(lastInputs).toEqual({ id: 7 });
  });

  it("uses OFFSET/FETCH with a synthetic ORDER BY when none is given", async () => {
    await MsSqlNode.run(mockContext(
      { operation: "select", table_name: "Users", limit: 25, offset: 10 }, msCreds));

    expect(lastStatement).toBe(
      "SELECT * FROM [dbo].[Users] ORDER BY (SELECT NULL) OFFSET 10 ROWS FETCH NEXT 25 ROWS ONLY");
  });

  it("honours an explicit sort column", async () => {
    await MsSqlNode.run(mockContext(
      { operation: "select", table_name: "Users", sort_by: "Created", order: "DESC" }, msCreds));
    expect(lastStatement).toContain("ORDER BY [Created] DESC");
  });

  it("refuses a non-integer limit rather than interpolating it", async () => {
    await expect(MsSqlNode.run(mockContext(
      { operation: "select", table_name: "U", limit: "10; DROP TABLE X" }, msCreds)))
      .rejects.toThrow("non-negative integers");
  });

  it("returns the inserted row through OUTPUT INSERTED", async () => {
    await MsSqlNode.run(mockContext(
      { operation: "insert", table_name: "Users", data: { Name: "Ana", Age: 30 } }, msCreds));

    expect(lastStatement).toBe(
      "INSERT INTO [dbo].[Users] ([Name],[Age]) OUTPUT INSERTED.* VALUES (@v0,@v1)");
    expect(lastInputs).toEqual({ v0: "Ana", v1: 30 });
  });

  it("keeps SET and WHERE binds from colliding on update", async () => {
    await MsSqlNode.run(mockContext(
      { operation: "update", table_name: "Users", data: { Name: "Nuevo" },
        filters: [{ column: "Id", operator: "eq", value: 7 }] },
      msCreds));

    expect(lastStatement).toBe(
      "UPDATE [dbo].[Users] SET [Name] = @v0 OUTPUT INSERTED.* WHERE [Id] = @p1");
    expect(lastInputs).toEqual({ v0: "Nuevo", p1: 7 });
  });

  it("honours a non-default schema", async () => {
    await MsSqlNode.run(mockContext(
      { operation: "select", schema_name: "ventas", table_name: "Pedidos" }, msCreds));
    expect(lastStatement).toContain("[ventas].[Pedidos]");
  });

  it("always closes the pool, including on failure", async () => {
    await MsSqlNode.run(mockContext({ operation: "query", query: "SELECT 1" }, msCreds));
    expect(poolClosed).toBe(true);

    poolClosed = false;
    await expect(MsSqlNode.run(mockContext({ operation: "nope" }, msCreds))).rejects.toThrow();
    expect(poolClosed).toBe(true);
  });

  it("blocks an unfiltered update or delete", () => {
    expect(MsSqlNode.validate!({ operation: "delete", table_name: "U" })[0].detail).toContain("EVERY row");
  });

  it("normalizes SQL Server errors", () => {
    const norm = (m: string) => MsSqlNode.normalizeError!({
      error: new Error(m), step: { node_type: "microsoft_sql" }, input: {}, context: {} as any,
    });
    expect(norm("Login failed for user 'u'")).toContain("Check user and password");
    expect(norm("Invalid object name 'Users'")).toContain("Table not found");
    expect(norm("self signed certificate")).toContain("Trust Server Certificate");
  });
});

// ─── MongoDB node: client mocked ─────────────────────────────────

const mongoCalls: { method: string; args: any[] }[] = [];
let mongoClosed = false;
let findResult: any[] = [];
let findOneResult: any = null;

function fakeCollection() {
  const cursor: any = {
    sort: (...a: any[]) => { mongoCalls.push({ method: "sort", args: a }); return cursor; },
    skip: (...a: any[]) => { mongoCalls.push({ method: "skip", args: a }); return cursor; },
    limit: (...a: any[]) => { mongoCalls.push({ method: "limit", args: a }); return cursor; },
    toArray: async () => findResult,
  };
  const rec = (method: string, result: any) => (...args: any[]) => {
    mongoCalls.push({ method, args });
    return Promise.resolve(result);
  };
  return {
    find: (...a: any[]) => { mongoCalls.push({ method: "find", args: a }); return cursor; },
    findOne: rec("findOne", findOneResult),
    insertOne: rec("insertOne", { insertedId: "id1" }),
    insertMany: rec("insertMany", { insertedCount: 2, insertedIds: { 0: "a", 1: "b" } }),
    updateOne: rec("updateOne", { matchedCount: 1, modifiedCount: 1 }),
    updateMany: rec("updateMany", { matchedCount: 3, modifiedCount: 3 }),
    deleteOne: rec("deleteOne", { deletedCount: 1 }),
    deleteMany: rec("deleteMany", { deletedCount: 4 }),
    countDocuments: rec("countDocuments", 12),
    aggregate: (...a: any[]) => { mongoCalls.push({ method: "aggregate", args: a }); return cursor; },
  };
}

mock.module("../mongodb/utils", () => ({
  ...require("../mongodb/utils"),
  createMongoClient: async () => ({
    db: () => ({
      collection: () => fakeCollection(),
      listCollections: () => ({ toArray: async () => [{ name: "users" }, { name: "orders" }] }),
    }),
    close: async () => { mongoClosed = true; },
  }),
}));

const { MongoDbNode } = await import("../mongodb");
const mongoCreds = { credentials: { host: "db.test", database: "app" } };

beforeEach(() => {
  mongoCalls.length = 0;
  mongoClosed = false;
  findResult = [];
  findOneResult = null;
});

describe("MongoDB Node", () => {
  it("finds with filters, projection, sort and paging", async () => {
    findResult = [{ _id: 1 }, { _id: 2 }];
    const result = await MongoDbNode.run(mockContext(
      {
        operation: "find", collection: "users",
        filters: [{ column: "status", operator: "eq", value: "a" }],
        projection: { name: 1 }, sort: { created: -1 }, limit: 10, skip: 5,
      },
      mongoCreds));

    expect(result.documents).toHaveLength(2);
    const find = mongoCalls.find((c) => c.method === "find")!;
    expect(find.args[0]).toEqual({ status: { $eq: "a" } });
    expect(find.args[1]).toEqual({ projection: { name: 1 } });
    expect(mongoCalls.find((c) => c.method === "sort")!.args[0]).toEqual({ created: -1 });
    expect(mongoCalls.find((c) => c.method === "skip")!.args[0]).toBe(5);
    expect(mongoCalls.find((c) => c.method === "limit")!.args[0]).toBe(10);
  });

  it("merges a raw query over the filter-built one", async () => {
    await MongoDbNode.run(mockContext(
      {
        operation: "find", collection: "users",
        filters: [{ column: "a", operator: "eq", value: 1 }],
        query: { b: { $exists: true } },
      },
      mongoCreds));

    expect(mongoCalls.find((c) => c.method === "find")!.args[0])
      .toEqual({ a: { $eq: 1 }, b: { $exists: true } });
  });

  it("errors instead of returning null when find_one matches nothing", async () => {
    await expect(MongoDbNode.run(mockContext(
      { operation: "find_one", collection: "users" }, mongoCreds)))
      .rejects.toThrow("No document matched");
  });

  it("picks insertMany for an array and insertOne for a document", async () => {
    const many = await MongoDbNode.run(mockContext(
      { operation: "insert", collection: "users", data: [{ a: 1 }, { a: 2 }] }, mongoCreds));
    expect(many.inserted).toBe(2);
    expect(mongoCalls.some((c) => c.method === "insertMany")).toBe(true);

    mongoCalls.length = 0;
    const one = await MongoDbNode.run(mockContext(
      { operation: "insert", collection: "users", data: { a: 1 } }, mongoCreds));
    expect(one.id).toBe("id1");
    expect(mongoCalls.some((c) => c.method === "insertOne")).toBe(true);
  });

  it("wraps plain fields in $set", async () => {
    await MongoDbNode.run(mockContext(
      { operation: "update", collection: "users", data: { name: "Ana" },
        filters: [{ column: "_id", operator: "eq", value: 1 }] },
      mongoCreds));

    expect(mongoCalls.find((c) => c.method === "updateOne")!.args[1]).toEqual({ $set: { name: "Ana" } });
  });

  it("passes an operator payload through untouched", async () => {
    await MongoDbNode.run(mockContext(
      { operation: "update", collection: "users", data: { $inc: { views: 1 } },
        filters: [{ column: "_id", operator: "eq", value: 1 }] },
      mongoCreds));

    expect(mongoCalls.find((c) => c.method === "updateOne")!.args[1]).toEqual({ $inc: { views: 1 } });
  });

  it("switches to the many variants when asked", async () => {
    await MongoDbNode.run(mockContext(
      { operation: "delete", collection: "users", many: true,
        filters: [{ column: "old", operator: "eq", value: true }] },
      mongoCreds));
    expect(mongoCalls.some((c) => c.method === "deleteMany")).toBe(true);
  });

  it("runs an aggregation pipeline", async () => {
    findResult = [{ _id: "a", n: 3 }];
    const result = await MongoDbNode.run(mockContext(
      { operation: "aggregate", collection: "orders", pipeline: [{ $match: { a: 1 } }] }, mongoCreds));

    expect(result.documents).toHaveLength(1);
    expect(mongoCalls.find((c) => c.method === "aggregate")!.args[0]).toEqual([{ $match: { a: 1 } }]);
  });

  it("lists collections", async () => {
    const result = await MongoDbNode.run(mockContext({ operation: "list_collections" }, mongoCreds));
    expect(result.collections).toEqual(["users", "orders"]);
  });

  it("always closes the client", async () => {
    await MongoDbNode.run(mockContext({ operation: "list_collections" }, mongoCreds));
    expect(mongoClosed).toBe(true);

    mongoClosed = false;
    await expect(MongoDbNode.run(mockContext({ operation: "nope", collection: "c" }, mongoCreds)))
      .rejects.toThrow();
    expect(mongoClosed).toBe(true);
  });

  describe("validate()", () => {
    it("blocks an unfiltered bulk update or delete", () => {
      expect(MongoDbNode.validate!({ operation: "delete", collection: "c", many: true })[0].detail)
        .toContain("EVERY document");
      expect(MongoDbNode.validate!({ operation: "update", collection: "c", many: true, data: {} })[0].detail)
        .toContain("EVERY document");
    });

    it("allows a bulk operation once filtered", () => {
      expect(MongoDbNode.validate!({
        operation: "delete", collection: "c", many: true,
        filters: [{ column: "a", operator: "eq", value: 1 }],
      })).toEqual([]);
    });

    it("allows a single-document operation without filters", () => {
      expect(MongoDbNode.validate!({ operation: "delete", collection: "c", many: false })).toEqual([]);
    });

    it("requires the pipeline to be an array", () => {
      expect(MongoDbNode.validate!({ operation: "aggregate", pipeline: '{"$match":{}}' })[0].detail)
        .toContain("must be a JSON array");
    });
  });

  it("normalizes Atlas and Mongo errors", () => {
    const norm = (m: string) => MongoDbNode.normalizeError!({
      error: new Error(m), step: { node_type: "mongodb" }, input: {}, context: {} as any,
    });
    expect(norm("ServerSelectionTimeoutError")).toContain("Network Access");
    expect(norm("E11000 duplicate key error")).toContain("Unique index violation");
    expect(norm("Authentication failed")).toContain("Check user and password");
  });
});
