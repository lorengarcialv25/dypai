import { z } from "zod";
import type { NodeExecutionContext } from "../../types";
import { processRuntimePlaceholders } from "../../../sql/placeholders";
import { typeBindValuesAuto } from "../../../sql/typed-binds";
import { assertSafeRawSql, runUserSql } from "../../../sql/sql-guard";
import { boundDeclaredManySelect, declaredQueryCardinality, executeWithDeclaredContract } from "../query-result-contract";

/**
 * `query` — canonical SQL operation. Accepts any valid SELECT/INSERT/UPDATE/DELETE/WITH
 * statement, runs it through the placeholder engine (bind params + auto-cast), and
 * executes against the project DB.
 *
 * This is THE escape hatch + power tool. Use for joins, CTEs, subqueries, window
 * functions, multi-table operations, custom aggregations — anything beyond
 * trivial CRUD on one table (use `mutation` for that).
 *
 * Internally identical to the legacy `custom_query`. Kept as a separate action
 * so the canonical name (`query`) is what shows in the catalog while the legacy
 * alias keeps existing endpoints running.
 */
export const QueryInputSchema = z.object({
  schema_name: z.string().default("public"),
  query: z.string(),
  params: z.record(z.string(), z.any()).default({}),
  limit: z.coerce.number().min(1).max(1000).default(100),
  offset: z.coerce.number().min(0).default(0),
});

export const DypaiDatabaseQueryNode = {
  type: "query",
  displayName: "Query (SQL)",
  run: async (ctx: NodeExecutionContext) => {
    const { input, context, sql } = ctx;
    // Validate the ABI before any database access, including bind inference.
    declaredQueryCardinality(input);
    const validated = QueryInputSchema.parse(input);
    const { query, params, limit, offset } = validated;

    const runtimeInput: Record<string, any> = {
      ...context.initialData,
      ...input,
    };
    const runtimeParams: Record<string, any> = { ...params };

    if (runtimeInput.file_path === undefined) {
      if (context.initialData?.file_path !== undefined) {
        runtimeInput.file_path = context.initialData.file_path;
      } else if (Array.isArray(context.initialData?.paths) && context.initialData.paths.length > 0) {
        runtimeInput.file_path = context.initialData.paths[0];
      }
    }
    if (runtimeParams.file_path === undefined && runtimeInput.file_path !== undefined) {
      runtimeParams.file_path = runtimeInput.file_path;
    }

    // Whitelist of SQL prefixes we accept. Same security guard as the legacy
    // custom_query. CREATE/ALTER/DROP/TRUNCATE/RENAME are blocked at runtime
    // (DDL belongs in execute_sql / migrations, not in workflows).
    const queryUpper = query.trim().toUpperCase();
    const allowedPrefixes = ["SELECT", "INSERT", "UPDATE", "DELETE", "WITH"];
    if (!allowedPrefixes.some(p => queryUpper.startsWith(p))) {
      throw new Error("Query not allowed. Only SELECT, INSERT, UPDATE, DELETE, WITH.");
    }

    // Defense-in-depth: the pool DB connection is a shared-cluster superuser, so
    // block superuser-only functions/catalogs (file/program access, dblink,
    // pg_authid, system.credentials) that the prefix check alone would let
    // through. Real fix = non-superuser role per project (audit Tier 2).
    assertSafeRawSql(query);

    // Process placeholders → bind params. Empty strings bind as `''`; only
    // undefined/missing/null become literal NULL. User-authored NULLIF/COALESCE
    // in SQL controls optional-field semantics explicitly.
    //
    // Bind typing uses `typeBindValuesAuto` (Layer 2) which queries Postgres'
    // own type inference via DESCRIBE protocol as the source of truth, with
    // shape detection as fallback when PG returns "unknown" or DESCRIBE fails.
    // This fixes the entire family of typing bugs (UUID-shape vs TEXT column,
    // ambiguous param contexts, etc.) — see `typed-binds.ts` for the full doc.
    //
    // We honor user-written `::cast` hints via `skipTypingIndices` so the
    // legacy `${current_user_id}::uuid` pattern keeps working under better-auth.
    const { query: finalQueryRaw, params: values, skipTypingIndices } = processRuntimePlaceholders(query, {
      input: runtimeInput,
      params: runtimeParams,
      currentUser: context.currentUser,
      recordId: input.record_id ?? context.initialData?.record_id,
      limit,
      offset,
      // Cross-step refs (${vars.x.id}) resolve through the workflow context
      // (cardinality-aware) instead of silently becoming NULL.
      resolveContextPath: (path) => context.getRuntimeValue(path),
    });
    let finalQuery = finalQueryRaw;

    // Safety LIMIT/OFFSET on bare SELECT (avoid accidental full-table scans)
    const hasLimit = /\bLIMIT\b/i.test(finalQuery);
    const hasOffset = /\bOFFSET\b/i.test(finalQuery);
    if (queryUpper.startsWith("SELECT") && declaredQueryCardinality(input) === "many") {
      finalQuery = boundDeclaredManySelect(finalQuery, input, limit, offset);
    } else if (queryUpper.startsWith("SELECT") && !hasLimit && !hasOffset) {
      finalQuery = `${finalQuery.trim().replace(/;$/, "")} LIMIT ${limit} OFFSET ${offset}`;
    } else if (queryUpper.startsWith("SELECT") && hasLimit && !hasOffset && offset > 0) {
      finalQuery = `${finalQuery.trim().replace(/;$/, "")} OFFSET ${offset}`;
    }

    // Guard the text that is actually sent too: placeholders have become binds
    // and LIMIT/OFFSET may have been appended since the template was checked.
    assertSafeRawSql(finalQuery, "dypai_database.query");

    const typedValues = await typeBindValuesAuto(sql, finalQuery, values, skipTypingIndices);
    // Every v2 statement runs inside one transaction so a contract failure rolls back
    // any write, including one hidden behind `SELECT volatile_fn()` (DYP-400).
    // `runUserSql` sends it as ONE statement (extended protocol) even without binds.
    // Shadow mode only: once it succeeded here, check the project's SQL role could have run it.
    return executeWithDeclaredContract(sql, input, queryUpper, async (db) => {
      const rows = await runUserSql(db, finalQuery, typedValues);
      ctx.sqlRole?.shadow?.statement(finalQuery, typedValues);
      return rows;
    });
  },
};
