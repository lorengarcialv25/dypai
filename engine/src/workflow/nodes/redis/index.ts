import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import { createRedisConnection } from "./utils";

// ─── Credentials ─────────────────────────────────────────────────

export const RedisCredentials = defineCredentials({
  name: "redis",
  display_name: "Redis",
  description: "Connection details for a Redis server.",
  icon: "lucide:zap",
  logo_url: "https://static.dypai.es/icons/redis.png?v=20260812",
  schema_json: {
    properties: [
      { name: "host", displayName: "Host", type: "string", required: true, placeholder: "redis.empresa.com" },
      { name: "port", displayName: "Port", type: "number", required: false, description: "Defaults to 6379.", placeholder: "6379" },
      { name: "password", displayName: "Password", type: "string", required: false, placeholder: "••••••••" },
      { name: "username", displayName: "User", type: "string", required: false, description: "Only for Redis 6+ ACLs." },
      { name: "database", displayName: "Database Index", type: "number", required: false, description: "Defaults to 0." },
      { name: "tls", displayName: "TLS", type: "string", required: false, description: "Set to \"true\" for rediss:// connections." },
    ],
  },
});

// ─── Node Definition ─────────────────────────────────────────────

export const RedisNode = defineNode({
  type: "redis",
  displayName: "Redis",
  description: "Read and write keys, hashes, lists and sets in Redis, and publish messages.",
  icon: "https://static.dypai.es/icons/redis.png?v=20260812",
  logo_url: "https://static.dypai.es/icons/redis.png?v=20260812",
  color: "#DC382D",
  version: "1.0.0",
  category: "Data",
  callableByAgent: true,

  credentials: { type: "redis", required: true },

  parameters: [
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Get", value: "get" },
        { name: "Set", value: "set" },
        { name: "Delete", value: "delete" },
        { name: "Exists", value: "exists" },
        { name: "Increment", value: "incr" },
        { name: "Expire", value: "expire" },
        { name: "Get Keys", value: "keys" },
        { name: "Hash Get All", value: "hgetall" },
        { name: "Hash Set", value: "hset" },
        { name: "List Push", value: "push" },
        { name: "List Range", value: "lrange" },
        { name: "Publish", value: "publish" },
      ],
      default: "get",
      required: true,
    },
    {
      name: "key",
      displayName: "Key",
      type: "string",
      required: true,
      displayOptions: {
        show: {
          operation: [
            "get", "set", "delete", "exists", "incr", "expire",
            "hgetall", "hset", "push", "lrange",
          ],
        },
      },
    },
    {
      name: "value",
      displayName: "Value",
      type: "string",
      required: true,
      description: "Objects and arrays are stored as JSON.",
      displayOptions: { show: { operation: ["set", "push"] } },
    },
    {
      name: "ttl",
      displayName: "TTL (seconds)",
      type: "number",
      required: false,
      description: "Expire the key after this many seconds. Empty means no expiry.",
      displayOptions: { show: { operation: ["set"] } },
    },
    {
      name: "ttl",
      displayName: "TTL (seconds)",
      type: "number",
      required: true,
      displayOptions: { show: { operation: ["expire"] } },
    },
    {
      name: "parse_json",
      displayName: "Parse JSON",
      type: "boolean",
      default: true,
      description: "Try to JSON.parse the stored value before returning it.",
      displayOptions: { show: { operation: ["get", "lrange"] } },
    },
    {
      name: "amount",
      displayName: "Amount",
      type: "number",
      default: 1,
      description: "Use a negative number to decrement.",
      displayOptions: { show: { operation: ["incr"] } },
    },
    {
      name: "pattern",
      displayName: "Pattern",
      type: "string",
      required: true,
      default: "*",
      description: "Glob pattern, e.g. session:*. Scanned in batches, never with the blocking KEYS command.",
      displayOptions: { show: { operation: ["keys"] } },
    },
    {
      name: "fields",
      displayName: "Fields",
      type: "json",
      required: true,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: "Field-value object for the hash.",
      displayOptions: { show: { operation: ["hset"] } },
    },
    {
      name: "side",
      displayName: "Push To",
      type: "options",
      options: [
        { name: "Tail (right)", value: "right" },
        { name: "Head (left)", value: "left" },
      ],
      default: "right",
      displayOptions: { show: { operation: ["push"] } },
    },
    {
      name: "start",
      displayName: "Start",
      type: "number",
      default: 0,
      displayOptions: { show: { operation: ["lrange"] } },
    },
    {
      name: "stop",
      displayName: "Stop",
      type: "number",
      default: -1,
      description: "-1 means the last element.",
      displayOptions: { show: { operation: ["lrange"] } },
    },
    {
      name: "channel",
      displayName: "Channel",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["publish"] } },
    },
    {
      name: "message",
      displayName: "Message",
      type: "string",
      required: true,
      description: "Objects and arrays are published as JSON.",
      displayOptions: { show: { operation: ["publish"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 100,
      description: "Maximum number of keys to return.",
      displayOptions: { show: { operation: ["keys"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const i = ctx.input;
    const { operation } = i;
    const creds = ctx.credentials || {};
    if (!creds.host) throw new Error("Redis credential is incomplete — host is required.");

    const redis = await createRedisConnection(creds);

    /** Values go in as strings; objects are serialised so they survive a round trip. */
    const serialise = (v: any): string =>
      v === null || v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v);

    const maybeParse = (v: any): any => {
      if (i.parse_json === false || typeof v !== "string") return v;
      try {
        return JSON.parse(v);
      } catch {
        return v;
      }
    };

    try {
      switch (operation) {
        case "get": {
          const value = await redis.get(i.key);
          return { key: i.key, value: value === null ? null : maybeParse(value), found: value !== null };
        }

        case "set": {
          const ttl = Number(i.ttl);
          if (i.ttl !== undefined && i.ttl !== "" && Number.isFinite(ttl) && ttl > 0) {
            await redis.set(i.key, serialise(i.value), "EX", Math.floor(ttl));
          } else {
            await redis.set(i.key, serialise(i.value));
          }
          return { ok: true, key: i.key };
        }

        case "delete": {
          const removed = await redis.del(i.key);
          return { ok: true, key: i.key, deleted: removed };
        }

        case "exists":
          return { key: i.key, exists: (await redis.exists(i.key)) === 1 };

        case "incr": {
          const by = Number(i.amount ?? 1);
          if (!Number.isFinite(by)) throw new Error("'amount' must be a number.");
          const value = Number.isInteger(by)
            ? await redis.incrby(i.key, by)
            : await redis.incrbyfloat(i.key, by);
          return { key: i.key, value: Number(value) };
        }

        case "expire": {
          const ttl = Math.floor(Number(i.ttl));
          if (!Number.isFinite(ttl) || ttl <= 0) throw new Error("'ttl' must be a positive number of seconds.");
          const applied = await redis.expire(i.key, ttl);
          return { key: i.key, ok: applied === 1, ttl };
        }

        case "keys": {
          // SCAN instead of KEYS: KEYS blocks the server on large keyspaces.
          const limit = Number(i.limit ?? 100);
          const found: string[] = [];
          let cursor = "0";
          do {
            const [next, batch] = await redis.scan(cursor, "MATCH", i.pattern || "*", "COUNT", 250);
            cursor = next;
            for (const k of batch) {
              if (found.length >= limit) break;
              found.push(k);
            }
          } while (cursor !== "0" && found.length < limit);
          return { keys: found, total: found.length };
        }

        case "hgetall": {
          const hash = await redis.hgetall(i.key);
          const empty = !hash || Object.keys(hash).length === 0;
          return { key: i.key, fields: hash ?? {}, found: !empty };
        }

        case "hset": {
          const fields = typeof i.fields === "string" ? JSON.parse(i.fields) : i.fields;
          if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
            throw new Error("'fields' must be an object of field-value pairs.");
          }
          const flat: string[] = [];
          for (const [k, v] of Object.entries(fields)) flat.push(k, serialise(v));
          if (flat.length === 0) throw new Error("'fields' has no entries to set.");
          await redis.hset(i.key, ...flat);
          return { ok: true, key: i.key, fields_set: flat.length / 2 };
        }

        case "push": {
          const length = i.side === "left"
            ? await redis.lpush(i.key, serialise(i.value))
            : await redis.rpush(i.key, serialise(i.value));
          return { ok: true, key: i.key, length };
        }

        case "lrange": {
          const items = await redis.lrange(i.key, Number(i.start ?? 0), Number(i.stop ?? -1));
          return { key: i.key, items: items.map(maybeParse), total: items.length };
        }

        case "publish": {
          const receivers = await redis.publish(i.channel, serialise(i.message));
          return { ok: true, channel: i.channel, receivers };
        }

        default:
          throw new Error(`Unknown operation: ${operation}`);
      }
    } finally {
      // quit() drains in-flight commands; disconnect() would drop them.
      await redis.quit().catch(() => redis.disconnect());
    }
  },

  validate: (params) => {
    const issues: { error: "parameter_missing" | "invalid_parameter" | "invalid_operation"; detail: string }[] = [];

    if (params.operation === "keys" && (params.pattern === "*" || !params.pattern)) {
      issues.push({
        error: "invalid_parameter",
        detail: "A '*' pattern scans the entire keyspace. Narrow it (e.g. session:*) unless you really mean every key.",
      });
    }

    if (params.operation === "hset" && typeof params.fields === "string" && params.fields.trim()) {
      try {
        const parsed = JSON.parse(params.fields);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          issues.push({ error: "invalid_parameter", detail: "'fields' must be a JSON object." });
        }
      } catch {
        issues.push({ error: "invalid_parameter", detail: "'fields' is not valid JSON." });
      }
    }

    if (params.operation === "expire" && params.ttl !== undefined && params.ttl !== "") {
      const ttl = Number(params.ttl);
      if (!Number.isFinite(ttl) || ttl <= 0) {
        issues.push({ error: "invalid_parameter", detail: "'ttl' must be a positive number of seconds." });
      }
    }

    return issues;
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("ECONNREFUSED")) return "Cannot reach the Redis server. Check host, port and firewall rules.";
    if (msg.includes("ETIMEDOUT") || msg.includes("Connection timeout")) return "Connection to Redis timed out.";
    if (msg.includes("NOAUTH") || msg.includes("WRONGPASS")) return "Redis rejected the credentials. Check the password (and user, on Redis 6+).";
    if (msg.includes("WRONGTYPE")) return "That key holds a different Redis type — e.g. using Get on a hash or list.";
    if (msg.includes("not an integer")) return "The key does not hold a number, so it cannot be incremented.";
    return msg;
  },

  getSafeLogContext: ({ input }) => ({
    operation: input.operation,
    // The key name can carry identifiers, so only its shape is logged.
    key_prefix: typeof input.key === "string" ? input.key.split(":")[0] : undefined,
  }),
});
