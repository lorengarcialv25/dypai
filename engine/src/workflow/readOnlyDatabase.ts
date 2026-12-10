import type { Sql } from "postgres";
import { ENDPOINT_BINDING_SQL } from "../routers/endpointBinding";

/**
 * Run one node with the project database in a READ ONLY transaction.
 *
 * Used when Core grants an operation only to READ (a capability the owner let
 * the Mate learn). PostgreSQL itself then refuses any write, including one
 * hidden in a function, a view or a trigger the static analysis could not see.
 * Nested transactions inside the node become savepoints of this one.
 */
export async function runWithReadOnlyDatabase<T>(sql: Sql, run: (db: Sql) => Promise<T>): Promise<T> {
  return sql.begin(async (tx) => {
    await tx.unsafe("SET TRANSACTION READ ONLY");
    // Take the snapshot now: from here PostgreSQL refuses "SET TRANSACTION READ WRITE",
    // so nothing inside the node can switch the mode back.
    await tx.unsafe("SELECT 1");
    return run(oneStatementOnly(tx as unknown as Sql));
  }) as Promise<T>;
}

/** Every identifier a database node could name (conservative superset), as Core's referenced_names. */
export function referencedNames(parameters: Record<string, any> | undefined): string[] {
  const names = new Set<string>();
  for (const key of ["table", "table_name", "source_table", "target_table"]) {
    const value = parameters?.[key];
    if (typeof value === "string") names.add(value.split(".").pop()!.replace(/"/g, ""));
  }
  for (const key of ["query", "sql", "custom_query"]) {
    const text = parameters?.[key];
    if (typeof text !== "string") continue;
    const bare = text.replace(/'(?:[^']|'')*'/g, "''").replace(/\$\{[^}]*\}/g, "0");
    for (const match of bare.matchAll(/"([^"]+)"|\b([a-z_][a-z0-9_]*)\b/gi)) names.add(match[1] ?? match[2]!.toLowerCase());
  }
  return [...names].filter(Boolean).sort();
}

export class LearnedBindingChangedError extends Error {
  readonly code = "LEARNED_CAPABILITY_CHANGED";
}

/**
 * One database node of a learned capability, in one transaction:
 * 1. READ ONLY for a learned read;
 * 2. lock every relation the node names (ACCESS SHARE for a read, ROW EXCLUSIVE for a
 *    write), so triggers, rules, defaults and constraints cannot change until commit;
 * 3. recompute PostgreSQL's binding digest and compare it with the one the owner approved;
 * 4. run the node with one statement per query.
 */
export async function runLearnedDatabaseNode<T>(sql: Sql, options: {
  readOnly: boolean; endpointId: string; binding: string; names: string[];
}, run: (db: Sql) => Promise<T>): Promise<T> {
  return sql.begin(async (tx) => {
    if (options.readOnly) await tx.unsafe("SET TRANSACTION READ ONLY");
    await tx.unsafe("SET LOCAL lock_timeout = '5s'");
    const relations = await tx.unsafe(`SELECT quote_ident(n.nspname) || '.' || quote_ident(c.relname) AS name
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND left(n.nspname, 3) <> 'pg_'
        AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND c.relname = ANY($1::text[]) ORDER BY 1`, [options.names]);
    const mode = options.readOnly ? "ACCESS SHARE" : "ROW EXCLUSIVE";
    for (const relation of relations) await tx.unsafe(`LOCK TABLE ${relation.name} IN ${mode} MODE`);
    const [current] = await tx.unsafe(`SELECT ${ENDPOINT_BINDING_SQL} AS binding FROM system.endpoints e WHERE e.id = $1::uuid`,
      [options.endpointId]);
    if (!current || current.binding !== options.binding) {
      throw new LearnedBindingChangedError("learned capability: the operation or its database logic changed");
    }
    return run(oneStatementOnly(tx as unknown as Sql));
  }) as Promise<T>;
}

/**
 * Every raw query uses the extended protocol, which PostgreSQL limits to ONE statement:
 * nothing can end this transaction ("...; COMMIT; BEGIN READ WRITE; ...") whatever the
 * SQL text hides. Nested transactions become savepoints with the same limit.
 */
function oneStatementOnly(db: Sql): Sql {
  const raw = (db as any).unsafe.bind(db);
  const savepoint = (db as any).savepoint.bind(db);
  return Object.assign(db, {
    unsafe: (query: string, args: any = [], options: any = {}) => {
      if (!Array.isArray(args)) { options = args; args = []; }
      return raw(query, args, { ...options, simple: false });
    },
    begin: (fn: (inner: Sql) => Promise<unknown>) => savepoint((inner: Sql) => fn(oneStatementOnly(inner))),
    savepoint: (fn: (inner: Sql) => Promise<unknown>) => savepoint((inner: Sql) => fn(oneStatementOnly(inner))),
  }) as unknown as Sql;
}

// What a learned capability may run; must match Core's flow_effects.
const PURE_NODES = new Set(["set_fields", "filter", "logic", "merge", "datetime", "foreach", "wait_delay", "options",
  "start_trigger", "webhook_trigger", "schedule_trigger"]);
// custom_query is excluded (its legacy identity bridge writes a mapping table) and so is
// semantic_search (it sends the search text to an external model).
const DATABASE_READS = new Set(["query", "select", "aggregate"]);
const DATABASE_WRITES = new Set(["mutation", "insert", "update", "upsert"]);
const STORAGE_READS = new Set(["list", "read", "download"]);
const SQL_DESTROY = /\bdelete\b/i;
const SQL_ADMIN = /\b(alter|create|drop|truncate|grant|revoke|copy|call|do|lock|refresh|vacuum|cluster|reindex|comment|security|set_config|set\s+role|set\s+session|reset|listen|notify)\b/i;
const SENSITIVE_SCHEMA = /(^|[^a-z0-9_$])"?(auth|system|storage|vault|extensions|pg_catalog|information_schema|pg_toast|cron|net|supabase_functions|graphql)"?\s*\.|\bpg_[a-z_]+/i;

export type LearnedEffect = "read" | "write";

export class ReadOnlyRunError extends Error {
  readonly code = "LEARNED_CAPABILITY_VIOLATION";
}

function unsafeSql(text: string): boolean {
  // Escape strings (E'\'') and backslashes break simple quote matching: refuse them first.
  if (/\\/.test(text) || /(^|[^a-z0-9_])[eu]&?'/i.test(text)) return true;
  const bare = text.replace(/'(?:[^']|'')*'/g, "''").replace(/\$\{[^}]*\}/g, "0");
  // Several statements could end the read-only transaction ("...; COMMIT; BEGIN"); comments
  // and dollar quoting could hide them. A learned capability runs exactly one plain statement.
  return /;\s*\S/.test(bare) || /\/\*|--/.test(bare) || /\$[a-z_]*\$/i.test(bare)
    || SQL_ADMIN.test(bare) || SENSITIVE_SCHEMA.test(bare);
}

function refuse(effect: LearnedEffect, nodeType: string, operation: string): never {
  throw new ReadOnlyRunError(`learned ${effect}: '${nodeType}' (${operation || "default"}) is not permitted`);
}

/**
 * Boundary for a capability the owner let the Mate learn, on the parameters about to
 * execute (already resolved, so a `${input.op}` that turns into "delete" is caught here).
 * A learned read runs only reading nodes; a learned write may also insert/update, but
 * never delete, touch identity/platform schemas, administer, or leave the app's database.
 */
export function assertLearnedNode(effect: LearnedEffect, nodeType: string, parameters: Record<string, any> | undefined): void {
  if (PURE_NODES.has(nodeType)) return;
  const operation = String(parameters?.operation ?? (nodeType === "dypai_database" ? "query" : "")).toLowerCase();
  if (nodeType === "dypai_database") {
    const allowed = DATABASE_READS.has(operation) || (effect === "write" && DATABASE_WRITES.has(operation));
    if (!allowed) refuse(effect, nodeType, operation);
    for (const key of ["query", "sql", "custom_query"]) {
      const text = parameters?.[key];
      if (typeof text === "string" && (unsafeSql(text) || SQL_DESTROY.test(text))) refuse(effect, nodeType, operation);
    }
    for (const key of ["table", "table_name", "schema_name", "source_table", "target_table"]) {
      const value = parameters?.[key];
      if (value !== undefined && (typeof value !== "string" || SENSITIVE_SCHEMA.test(value)
        || (key === "schema_name" && value.replace(/"/g, "").toLowerCase() !== "public"))) refuse(effect, nodeType, operation);
    }
    if (parameters?.delete !== undefined && parameters.delete !== false) refuse(effect, nodeType, operation);
    return;
  }
  if (nodeType === "dypai_storage" && (STORAGE_READS.has(operation) || (effect === "write" && operation === "upload"))) return;
  refuse(effect, nodeType, operation);
}

/** Back-compat name used by older call sites/tests: a read-only run. */
export function assertReadOnlyNode(nodeType: string, parameters: Record<string, any> | undefined): void {
  assertLearnedNode("read", nodeType, parameters);
}
