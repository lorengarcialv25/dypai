import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import { createMongoClient, buildMongoQuery, MONGO_FILTER_OPERATORS } from "./utils";

// ─── Credentials ─────────────────────────────────────────────────

export const MongoDbCredentials = defineCredentials({
  name: "mongodb",
  display_name: "MongoDB",
  description: "Connection string, or host and credentials, for a MongoDB deployment.",
  icon: "lucide:database",
  logo_url: "https://static.dypai.es/icons/mongodb.png?v=20260812",
  schema_json: {
    properties: [
      { name: "connectionString", displayName: "Connection String", type: "string", required: false, description: "Full URI. When set, the fields below are ignored.", placeholder: "mongodb+srv://user:pass@cluster.mongodb.net/db" },
      { name: "host", displayName: "Host", type: "string", required: false, placeholder: "cluster.mongodb.net" },
      { name: "port", displayName: "Port", type: "number", required: false, description: "Defaults to 27017. Ignored for SRV." },
      { name: "database", displayName: "Database", type: "string", required: true, placeholder: "produccion" },
      { name: "username", displayName: "User", type: "string", required: false },
      { name: "password", displayName: "Password", type: "string", required: false },
      { name: "srv", displayName: "Use SRV", type: "string", required: false, description: "\"true\" for mongodb+srv:// (Atlas)." },
    ],
  },
});

// ─── Node Definition ─────────────────────────────────────────────

function parseJson(value: any, field: string): any {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`'${field}' is not valid JSON.`);
  }
}

export const MongoDbNode = defineNode({
  type: "mongodb",
  displayName: "MongoDB",
  description: "Find, insert, update, delete and aggregate documents in MongoDB.",
  icon: "https://static.dypai.es/icons/mongodb.png?v=20260812",
  logo_url: "https://static.dypai.es/icons/mongodb.png?v=20260812",
  color: "#47A248",
  version: "1.0.0",
  category: "Data",
  callableByAgent: true,

  credentials: { type: "mongodb", required: true },

  parameters: [
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Find", value: "find" },
        { name: "Find One", value: "find_one" },
        { name: "Insert", value: "insert" },
        { name: "Update", value: "update" },
        { name: "Delete", value: "delete" },
        { name: "Count", value: "count" },
        { name: "Aggregate", value: "aggregate" },
        { name: "List Collections", value: "list_collections" },
      ],
      default: "find",
      required: true,
    },
    {
      name: "collection",
      displayName: "Collection",
      type: "string",
      required: true,
      displayOptions: {
        show: { operation: ["find", "find_one", "insert", "update", "delete", "count", "aggregate"] },
      },
    },
    {
      name: "filters",
      displayName: "Filters",
      type: "filter_list",
      default: [],
      required: false,
      typeOptions: { widget: "filter_builder" },
      description: "Conditions as { column, operator, value }. Same format as the DYPAI Database node.",
      displayOptions: { show: { operation: ["find", "find_one", "update", "delete", "count"] } },
    },
    {
      name: "query",
      displayName: "Raw Query",
      type: "json",
      required: false,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: "Raw MongoDB query document. Merged over the Filters above when both are set.",
      displayOptions: { show: { operation: ["find", "find_one", "update", "delete", "count"] } },
    },
    {
      name: "data",
      displayName: "Document",
      type: "json",
      required: true,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: "Document to insert, or an array of documents for a bulk insert.",
      displayOptions: { show: { operation: ["insert"] } },
    },
    {
      name: "data",
      displayName: "Update",
      type: "json",
      required: true,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: 'Fields to set. Wrapped in $set unless you supply your own operators, e.g. {"$inc":{"n":1}}.',
      displayOptions: { show: { operation: ["update"] } },
    },
    {
      name: "pipeline",
      displayName: "Pipeline",
      type: "json",
      required: true,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: 'Aggregation stages, e.g. [{"$match":{"a":1}},{"$group":{"_id":"$b","n":{"$sum":1}}}].',
      displayOptions: { show: { operation: ["aggregate"] } },
    },
    {
      name: "many",
      displayName: "Apply to All Matches",
      type: "boolean",
      default: false,
      description: "Off affects only the first match; on affects every matching document.",
      displayOptions: { show: { operation: ["update", "delete"] } },
    },
    {
      name: "upsert",
      displayName: "Insert If Missing",
      type: "boolean",
      default: false,
      displayOptions: { show: { operation: ["update"] } },
    },
    {
      name: "projection",
      displayName: "Fields",
      type: "json",
      required: false,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: 'Projection document, e.g. {"name":1,"email":1}.',
      displayOptions: { show: { operation: ["find", "find_one"] } },
    },
    {
      name: "sort",
      displayName: "Sort",
      type: "json",
      required: false,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: 'Sort document, e.g. {"created_at":-1}.',
      displayOptions: { show: { operation: ["find"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 50,
      displayOptions: { show: { operation: ["find", "aggregate"] } },
    },
    {
      name: "skip",
      displayName: "Skip",
      type: "number",
      default: 0,
      displayOptions: { show: { operation: ["find"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const i = ctx.input;
    const { operation } = i;
    const creds = ctx.credentials || {};
    if (!creds.database) {
      throw new Error("MongoDB credential is incomplete — the database name is required.");
    }

    const client = await createMongoClient(creds);

    try {
      const db = client.db(creds.database);

      if (operation === "list_collections") {
        const names = await db.listCollections({}, { nameOnly: true }).toArray();
        return { collections: names.map((c: any) => c.name), total: names.length };
      }

      const col = db.collection(i.collection);

      // Filters build the base query; a raw query document is merged on top so
      // anything the filter vocabulary cannot express stays reachable.
      const query = () => {
        const base = buildMongoQuery(i.filters);
        const raw = parseJson(i.query, "query");
        if (raw && typeof raw === "object") return { ...base, ...raw };
        return base;
      };

      switch (operation) {
        case "find": {
          let cursor = col.find(query(), { projection: parseJson(i.projection, "projection") });
          const sort = parseJson(i.sort, "sort");
          if (sort) cursor = cursor.sort(sort);
          if (i.skip) cursor = cursor.skip(Number(i.skip));
          cursor = cursor.limit(Number(i.limit ?? 50) || 50);

          const docs = await cursor.toArray();
          return { documents: docs, total: docs.length };
        }

        case "find_one": {
          const doc = await col.findOne(query(), { projection: parseJson(i.projection, "projection") });
          if (!doc) throw new Error("No document matched the given filters.");
          return doc;
        }

        case "insert": {
          const data = parseJson(i.data, "data");
          if (Array.isArray(data)) {
            if (data.length === 0) throw new Error("'data' is an empty array — nothing to insert.");
            const res = await col.insertMany(data);
            return { ok: true, inserted: res.insertedCount, ids: Object.values(res.insertedIds) };
          }
          if (!data || typeof data !== "object") {
            throw new Error("'data' must be a document object, or an array of them.");
          }
          const res = await col.insertOne(data);
          return { ok: true, inserted: 1, id: res.insertedId, ...data };
        }

        case "update": {
          const data = parseJson(i.data, "data");
          if (!data || typeof data !== "object" || Array.isArray(data)) {
            throw new Error("'data' must be an object of fields to update.");
          }
          // A payload of plain fields is wrapped in $set; one that already uses
          // update operators is passed through untouched.
          const usesOperators = Object.keys(data).some((k) => k.startsWith("$"));
          const update = usesOperators ? data : { $set: data };
          const options = { upsert: i.upsert === true };

          const res = i.many === true
            ? await col.updateMany(query(), update, options)
            : await col.updateOne(query(), update, options);

          return {
            ok: true,
            matched: res.matchedCount,
            modified: res.modifiedCount,
            upserted_id: res.upsertedId ?? undefined,
          };
        }

        case "delete": {
          const res = i.many === true
            ? await col.deleteMany(query())
            : await col.deleteOne(query());
          return { ok: true, deleted: res.deletedCount };
        }

        case "count":
          return { count: await col.countDocuments(query()) };

        case "aggregate": {
          const pipeline = parseJson(i.pipeline, "pipeline");
          if (!Array.isArray(pipeline)) throw new Error("'pipeline' must be a JSON array of stages.");
          const docs = await col.aggregate(pipeline).limit(Number(i.limit ?? 50) || 50).toArray();
          return { documents: docs, total: docs.length };
        }

        default:
          throw new Error(`Unknown operation: ${operation}`);
      }
    } finally {
      await client.close();
    }
  },

  validate: (params) => {
    const issues: { error: "parameter_missing" | "invalid_parameter" | "invalid_operation"; detail: string }[] = [];

    // An unfiltered updateMany/deleteMany rewrites or wipes the collection.
    if (["update", "delete"].includes(params.operation) && params.many === true) {
      const hasFilters = Array.isArray(params.filters) && params.filters.length > 0;
      const hasQuery = params.query !== undefined && params.query !== "" &&
        params.query !== "{}" && JSON.stringify(params.query) !== "{}";
      if (!hasFilters && !hasQuery) {
        issues.push({
          error: "parameter_missing",
          detail: `'${params.operation}' with "Apply to All Matches" and no filters would affect EVERY document in the collection.`,
        });
      }
    }

    for (const field of ["data", "query", "pipeline", "projection", "sort"]) {
      const raw = params[field];
      if (typeof raw !== "string" || !raw.trim()) continue;
      try {
        const parsed = JSON.parse(raw);
        if (field === "pipeline" && !Array.isArray(parsed)) {
          issues.push({ error: "invalid_parameter", detail: "'pipeline' must be a JSON array of stages." });
        }
      } catch {
        issues.push({ error: "invalid_parameter", detail: `'${field}' is not valid JSON.` });
      }
    }

    if (Array.isArray(params.filters)) {
      const allowed = new Set(MONGO_FILTER_OPERATORS);
      params.filters.forEach((f: any, idx: number) => {
        if (!f?.column && !f?.field) {
          issues.push({ error: "invalid_parameter", detail: `Filter at index ${idx} is missing 'column'.` });
          return;
        }
        const op = (f.operator || "eq").toLowerCase();
        if (!allowed.has(op)) {
          issues.push({
            error: "invalid_parameter",
            detail: `Filter at index ${idx} uses unsupported operator '${f.operator}'. Supported: ${MONGO_FILTER_OPERATORS.join(", ")}.`,
          });
        }
      });
    }

    return issues;
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("Authentication failed")) return "MongoDB rejected the credentials. Check user and password.";
    if (msg.includes("ECONNREFUSED")) return "Cannot reach the MongoDB server. Check the host and port.";
    if (msg.includes("ServerSelectionTimeout") || msg.includes("connect ETIMEDOUT")) {
      return "Could not reach the MongoDB cluster. On Atlas, check that DYPAI's IP is allowed in Network Access.";
    }
    if (msg.includes("E11000") || msg.includes("duplicate key")) {
      return "Unique index violation — a document with that key already exists.";
    }
    if (msg.includes("not authorized")) return "The user lacks permission on that database or collection.";
    if (msg.includes("Unknown modifier")) return "An update operator is not valid. Use $set, $inc, $push and similar.";
    return msg;
  },

  getSafeLogContext: ({ input }) => ({
    operation: input.operation,
    collection: input.collection,
    many: input.many === true,
    filter_count: Array.isArray(input.filters) ? input.filters.length : 0,
  }),
});
