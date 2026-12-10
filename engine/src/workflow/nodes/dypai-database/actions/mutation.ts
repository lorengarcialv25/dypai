import { z } from "zod";
import type { NodeExecutionContext } from "../../types";
import { getTableRef, stripUndefined } from "../utils";

/**
 * `mutation` — single declarative entry point for all CRUD WRITES (insert / update /
 * delete / upsert). The shape of the YAML decides which operation runs:
 *
 *   insert: { ... }                            → INSERT
 *   insert: { ... } + on_conflict: { ... }     → UPSERT (INSERT ... ON CONFLICT)
 *   update: { ... } + where: { ... }           → UPDATE
 *   delete: true   + where: { ... }            → DELETE
 *
 * Always uses bind params via the postgres.js tagged template — type-safe,
 * injection-safe by construction. For READS or anything multi-table / complex
 * (joins, CTEs, window functions, custom aggregations) → use `operation: query`.
 *
 * Internally maps to the existing insert / update / delete / upsert actions
 * (no logic duplication). Adds: cleaner API surface, auto-routing, single name.
 */
export const MutationInputSchema = z.object({
  schema_name: z.string().default("public"),
  table: z.string().min(1, "table is required"),
  // The SHAPE drives which action runs. Exactly one of these must be present.
  insert: z.union([z.record(z.string(), z.any()), z.array(z.record(z.string(), z.any()))]).optional(),
  update: z.record(z.string(), z.any()).optional(),
  delete: z.literal(true).optional(),
  // Filters for update/delete — Postgres WHERE built from key/value pairs.
  where: z.record(z.string(), z.any()).optional(),
  // Upsert config (only valid when `insert` is set).
  on_conflict: z.object({
    columns: z.union([z.string(), z.array(z.string())]).default("id"),
    action: z.enum(["update", "ignore"]).default("update"),
    update_columns: z.array(z.string()).optional(),
  }).optional(),
  // RETURNING — string ("*", "id", "id, name") or array of cols. Default "*".
  returning: z.union([z.string(), z.array(z.string())]).default("*"),
  // Multi-row mode for insert when `insert` is an array (auto-detected from shape).
  // Kept so explicit single-row inserts of array-of-1 still work intuitively.
  mode: z.enum(["single", "bulk"]).optional(),
});

type MutationInput = z.infer<typeof MutationInputSchema>;

/** Build a WHERE fragment from a {col: value} object using bind params. */
function buildWhere(sql: any, where: Record<string, any> | undefined) {
  if (!where || Object.keys(where).length === 0) {
    throw new Error(
      "mutation: 'where' is required for update/delete (refusing to operate on every row in the table)."
    );
  }
  const entries = Object.entries(where).filter(([, v]) => v !== undefined);
  if (entries.length === 0) {
    throw new Error("mutation: 'where' has no defined values after stripping undefined.");
  }
  // Build the AND chain via the postgres.js fragment composition.
  // Each pair becomes `${col} = ${value}` with proper bind binding.
  return entries.reduce((acc, [col, val], idx) => {
    const fragment = sql`${sql(col)} = ${val}`;
    return idx === 0 ? sql`${fragment}` : sql`${acc} AND ${fragment}`;
  }, sql``);
}

/** Normalize `returning` config to a SQL fragment. */
function buildReturning(sql: any, returning: string | string[]) {
  if (returning === "*" || (Array.isArray(returning) && returning.length === 0)) {
    return sql`*`;
  }
  if (typeof returning === "string") {
    // Allow comma-separated string ("id, name") — split + quote each
    const cols = returning.split(",").map(c => c.trim()).filter(Boolean);
    if (cols.length === 1 && cols[0] === "*") return sql`*`;
    return sql(cols);
  }
  return sql(returning);
}

export const DypaiDatabaseMutationNode = {
  type: "mutation",
  displayName: "Mutation (CRUD: insert / update / delete / upsert)",
  run: async (ctx: NodeExecutionContext) => {
    const { input, sql } = ctx;
    const validated = MutationInputSchema.parse(input);
    const { schema_name, table, insert, update, on_conflict, where, returning, mode } = validated;
    const wantsDelete = validated.delete === true;

    // Exactly one of insert / update / delete must be present
    const ops = [
      insert !== undefined ? "insert" : null,
      update !== undefined ? "update" : null,
      wantsDelete ? "delete" : null,
    ].filter(Boolean);
    if (ops.length === 0) {
      throw new Error(
        "mutation: must specify exactly one of `insert: {...}`, `update: {...}`, or `delete: true`. " +
        "For SELECT or complex queries use `operation: query`."
      );
    }
    if (ops.length > 1) {
      throw new Error(
        `mutation: specify exactly one of insert/update/delete (got ${ops.join(", ")}). Use separate nodes for separate operations.`
      );
    }

    const tableRef = getTableRef(sql, schema_name, table);
    const returningFragment = buildReturning(sql, returning);

    // ── INSERT (with optional ON CONFLICT for upsert) ──
    if (insert !== undefined) {
      const isArray = Array.isArray(insert);
      const explicitMode = mode || (isArray ? "bulk" : "single");

      if (explicitMode === "bulk" || isArray) {
        const records = (Array.isArray(insert) ? insert : [insert]).map(stripUndefined);
        if (records.length === 0) {
          throw new Error("mutation insert (bulk): the array is empty.");
        }
        if (records.some(r => Object.keys(r).length === 0)) {
          throw new Error("mutation insert (bulk): one or more records have no defined columns.");
        }
        if (on_conflict) {
          // Bulk + on_conflict not supported in this minimal builder. Use `query` for that.
          throw new Error("mutation: on_conflict is not supported with bulk inserts. Use `operation: query` for upsert + bulk.");
        }
        return await sql`
          INSERT INTO ${tableRef} ${sql(records as any)}
          RETURNING ${returningFragment}
        `;
      }

      const clean = stripUndefined(insert as Record<string, any>);
      if (Object.keys(clean).length === 0) {
        throw new Error("mutation insert: no columns with defined values.");
      }

      if (on_conflict) {
        const conflictCols = Array.isArray(on_conflict.columns) ? on_conflict.columns : [on_conflict.columns];
        if (on_conflict.action === "ignore") {
          return await sql`
            INSERT INTO ${tableRef} ${sql(clean)}
            ON CONFLICT (${sql(conflictCols)}) DO NOTHING
            RETURNING ${returningFragment}
          `;
        }
        // Default: update
        const updateCols = on_conflict.update_columns
          ?? Object.keys(clean).filter(c => !conflictCols.includes(c));
        if (updateCols.length === 0) {
          throw new Error("mutation upsert: nothing to update on conflict (all columns are conflict columns).");
        }
        return await sql`
          INSERT INTO ${tableRef} ${sql(clean)}
          ON CONFLICT (${sql(conflictCols)})
          DO UPDATE SET ${sql(clean, ...updateCols)}
          RETURNING ${returningFragment}
        `;
      }

      const result = await sql`
        INSERT INTO ${tableRef} ${sql(clean)}
        RETURNING ${returningFragment}
      `;
      return result[0];
    }

    // ── UPDATE ──
    if (update !== undefined) {
      const clean = stripUndefined(update);
      if (Object.keys(clean).length === 0) {
        throw new Error("mutation update: no columns with defined values.");
      }
      const whereFragment = buildWhere(sql, where);
      return await sql`
        UPDATE ${tableRef} SET ${sql(clean)}
        WHERE ${whereFragment}
        RETURNING ${returningFragment}
      `;
    }

    // ── DELETE ──
    if (wantsDelete) {
      const whereFragment = buildWhere(sql, where);
      return await sql`
        DELETE FROM ${tableRef}
        WHERE ${whereFragment}
        RETURNING ${returningFragment}
      `;
    }

    throw new Error("mutation: unreachable");
  },
};
