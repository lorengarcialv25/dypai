import dns from "node:dns/promises";
import { MongoClient } from "mongodb";
import { assertSafeHostName, egressGuardMode, resolveSafeTcpTarget } from "../../../core/net-guard";

/**
 * MongoDB speaks its own binary wire protocol, so the official driver is a
 * required dependency here.
 *
 * PINNED TO v6 ON PURPOSE. mongodb@7 ships bson@7, whose module init calls
 * `v8.startupSnapshot.isBuildingSnapshot()`; Bun does not implement it, so the
 * package throws ERR_NOT_IMPLEMENTED on import. Revisit when Bun adds it.
 */
export const createMongoClient = async (config: any) => {
  const uri = buildMongoUri(config);
  await assertSafeMongoUri(uri);
  const client = new MongoClient(uri, {
    connectTimeoutMS: 10_000,
    serverSelectionTimeoutMS: 10_000,
    maxPoolSize: 1,
  });
  await client.connect();
  return client;
};

/** Hosts named in a MongoDB URI: `mongodb://[user:pass@]h1[:p1],h2[:p2]/db?opts`. */
export function mongoUriHosts(uri: string): { srv: boolean; hosts: string[] } {
  const match = /^(mongodb(?:\+srv)?):\/\/([^/?#]*)/i.exec(uri.trim());
  if (!match) throw new Error("MongoDB connection string must start with mongodb:// or mongodb+srv://.");
  const authority = match[2]!;
  const hostList = authority.slice(authority.lastIndexOf("@") + 1);
  const hosts = hostList.split(",").map((entry) => {
    const item = entry.trim();
    if (item.startsWith("[")) return item.slice(1, item.indexOf("]"));
    const colon = item.lastIndexOf(":");
    return colon === -1 ? item : item.slice(0, colon);
  });
  return { srv: match[1]!.toLowerCase() === "mongodb+srv", hosts };
}

/**
 * Every host a tenant's connection string names must be a public one. For
 * `mongodb+srv` the seed list lives in DNS, so the SRV targets are checked too.
 */
async function assertSafeMongoUri(uri: string): Promise<void> {
  if (egressGuardMode() === "off") return;
  const { srv, hosts } = mongoUriHosts(uri);
  for (const host of hosts) {
    if (!srv) {
      await resolveSafeTcpTarget(host, "mongodb");
      continue;
    }
    // The SRV name is only looked up for SRV/TXT records; its targets are what gets dialled.
    assertSafeHostName(host, "mongodb");
    let records: Array<{ name: string }> = [];
    try {
      records = await dns.resolveSrv(`_mongodb._tcp.${host}`);
    } catch {
      // Let the driver report an unresolvable SRV name in its own words.
    }
    for (const record of records) await resolveSafeTcpTarget(record.name, "mongodb");
  }
}

/**
 * A full connection string wins when supplied; otherwise one is assembled from
 * the discrete fields. Credentials are percent-encoded because passwords
 * routinely contain characters that would otherwise break the URI.
 */
export function buildMongoUri(config: any): string {
  if (config.connectionString) return String(config.connectionString).trim();

  const { host, port, database, username, password, srv } = config;
  if (!host) throw new Error("MongoDB credential needs either a connection string or a host.");

  const scheme = srv === true || srv === "true" ? "mongodb+srv" : "mongodb";
  const auth = username
    ? `${encodeURIComponent(username)}:${encodeURIComponent(password ?? "")}@`
    : "";
  // mongodb+srv resolves the port from DNS and rejects an explicit one.
  const portPart = scheme === "mongodb+srv" ? "" : `:${Number(port) || 27017}`;

  return `${scheme}://${auth}${String(host).trim()}${portPart}/${database ?? ""}`;
}

/**
 * Canonical DYPAI operators mapped onto MongoDB query operators, so a filter
 * written for the SQL nodes also works here.
 */
const OPERATOR_MAP: Record<string, string> = {
  eq: "$eq", equal: "$eq",
  neq: "$ne", not_equal: "$ne",
  gt: "$gt", gte: "$gte", lt: "$lt", lte: "$lte",
  in: "$in",
  like: "$regex", ilike: "$regex",
  is_null: "$eq", not_null: "$ne",
};

export const MONGO_FILTER_OPERATORS = Object.keys(OPERATOR_MAP);

export interface MongoFilter {
  column?: string;
  field?: string;
  operator?: string;
  value?: any;
}

/** Escapes a value so it is matched literally inside a $regex. */
function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Builds a MongoDB query document from the canonical filter list. Multiple
 * conditions on the same field are merged into one operator object rather than
 * overwriting each other.
 */
export function buildMongoQuery(filters: MongoFilter[] | undefined): Record<string, any> {
  if (!Array.isArray(filters) || filters.length === 0) return {};

  const query: Record<string, any> = {};

  filters.forEach((f, index) => {
    const field = f.column || f.field;
    if (!field) {
      throw new Error(
        `Filter at index ${index} is missing 'column'. Expected { column: "name", operator: "eq", value: "..." }.`,
      );
    }
    const op = (f.operator || "eq").toLowerCase();
    const mapped = OPERATOR_MAP[op];
    if (!mapped) {
      throw new Error(
        `Unsupported filter operator '${f.operator}'. Supported: ${MONGO_FILTER_OPERATORS.join(", ")}.`,
      );
    }

    let condition: Record<string, any>;
    if (op === "is_null") condition = { $eq: null };
    else if (op === "not_null") condition = { $ne: null };
    else if (op === "in") {
      condition = { $in: Array.isArray(f.value) ? f.value : String(f.value ?? "").split(",") };
    } else if (mapped === "$regex") {
      // Escaped so a value like "a.b" does not silently become a wildcard.
      condition = { $regex: escapeRegex(String(f.value ?? "")), $options: "i" };
    } else {
      condition = { [mapped]: f.value };
    }

    query[field] = query[field] ? { ...query[field], ...condition } : condition;
  });

  return query;
}
