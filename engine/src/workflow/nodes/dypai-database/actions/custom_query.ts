import { z } from "zod";
import type { NodeExecutionContext } from "../../types";
import { processRuntimePlaceholders } from "../../../sql/placeholders";
import { resolveLegacyUuid } from "../../../sql/legacy-uuid-bridge";
import { assertSafeRawSql, runUserSql } from "../../../sql/sql-guard";
import { boundDeclaredManySelect, declaredQueryCardinality, executeWithDeclaredContract } from "../query-result-contract";

export const CustomQueryInputSchema = z.object({
  schema_name: z.string().default("public"),
  query: z.string(),
  params: z.record(z.string(), z.any()).default({}),
  limit: z.coerce.number().min(1).max(1000).default(100),
  offset: z.coerce.number().min(0).default(0),
});

/**
 * `custom_query` — LEGACY compat handler.
 *
 * Same SQL semantics as `query`, but with one critical difference: it routes
 * `current_user.id` through `resolveLegacyUuid` so the value bound to
 * `${current_user_id}` is ALWAYS a UUID. This keeps GoTrue-era apps with
 * `${current_user_id}::uuid` casts working when the JWT sub is now a
 * better-auth nanoid.
 *
 * Modern apps should use `operation: query` instead — same power, no compat
 * overhead, no bridge table touched. Migration of an existing legacy app
 * means: change YAML to `operation: query`, drop `::uuid` casts, ALTER
 * `public.<table>.user_id` to TEXT and UPDATE rows via the bridge map.
 */
export const DypaiDatabaseCustomQueryNode = {
  type: "custom_query",
  displayName: "Custom Query (SQL personalizado)",
  run: async (ctx: NodeExecutionContext) => {
    const { input, context, sql } = ctx;
    // Validate the ABI before any database access, including bind inference.
    declaredQueryCardinality(input);
    const validated = CustomQueryInputSchema.parse(input);
    const { query, params, limit, offset } = validated;

    // Construir el input de runtime para los placeholders:
    // - initialData contiene los datos del HTTP request (query params, body)
    // - params contiene los parámetros explícitos del nodo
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

    // 1. Seguridad básica: Solo permitir ciertas operaciones
    const queryUpper = query.trim().toUpperCase();
    const allowedPrefixes = ["SELECT", "INSERT", "UPDATE", "DELETE", "WITH"];
    if (!allowedPrefixes.some(p => queryUpper.startsWith(p))) {
      throw new Error("Query not allowed. Only SELECT, INSERT, UPDATE, DELETE, WITH.");
    }

    // Defense-in-depth: block superuser-only functions/catalogs the prefix check
    // would let through (same guard as `query`). See audit Tier 1.
    assertSafeRawSql(query, "dypai_database.custom_query");

    // 2. COMPAT LAYER — coerce current_user.id to UUID for legacy SQL.
    //    Legacy apps wrote `${current_user_id}::uuid` and have UUID columns.
    //    better-auth's JWT sub is a TEXT nanoid, so the cast would fail.
    //    The bridge returns the user's historical UUID (matched via email
    //    against auth.users) or a stable uuid5 derived from the nanoid.
    //    See `legacy-uuid-bridge.ts` for the full algorithm.
    const compatCurrentUser = context.currentUser
      ? {
          ...context.currentUser,
          // Platform bookkeeping (system.legacy_uuid_map, auth.users): never
          // on the project's SQL role, which cannot write `system`.
          id: await resolveLegacyUuid(
            ctx.platformSql ?? sql,
            context.currentUser.id,
            context.currentUser.email,
          ),
        }
      : context.currentUser;

    // 3. Procesar placeholders y convertirlos en bind params ($1, $2...)
    //    El campo "query" llega RAW (sin resolver por Nunjucks) gracias a renderMode.
    //    processRuntimePlaceholders convierte ${input.search} → $1 de forma segura.
    const { query: finalQueryRaw, params: values } = processRuntimePlaceholders(query, {
      input: runtimeInput,
      params: runtimeParams,
      currentUser: compatCurrentUser,
      recordId: input.record_id ?? context.initialData?.record_id,
      limit,
      offset,
      // Cross-step refs (${vars.x.id}) resolve through the workflow context
      // (cardinality-aware) instead of silently becoming NULL.
      resolveContextPath: (path) => context.getRuntimeValue(path),
    });
    let finalQuery = finalQueryRaw;

    // 3. Aplicar LIMIT/OFFSET de seguridad si es SELECT y no tiene ninguno
    const hasLimit = /\bLIMIT\b/i.test(finalQuery);
    const hasOffset = /\bOFFSET\b/i.test(finalQuery);
    if (queryUpper.startsWith("SELECT") && declaredQueryCardinality(input) === "many") {
      finalQuery = boundDeclaredManySelect(finalQuery, input, limit, offset);
    } else if (queryUpper.startsWith("SELECT") && !hasLimit && !hasOffset) {
      finalQuery = `${finalQuery.trim().replace(/;$/, "")} LIMIT ${limit} OFFSET ${offset}`;
    } else if (queryUpper.startsWith("SELECT") && hasLimit && !hasOffset && offset > 0) {
      finalQuery = `${finalQuery.trim().replace(/;$/, "")} OFFSET ${offset}`;
    }

    // 4. Ejecutar con bind params seguros — RAW text values, sin typed-binds.
    //    Por qué RAW (no typed): las queries legacy combinan `${var}` dentro de
    //    `NULLIF(${var}, '')::uuid`. Si typed-binds tipa el bind como uuid,
    //    PG ve `NULLIF(uuid, text)` e intenta cast '' → uuid → ERROR. Pasando
    //    los binds como text plano, PG hace `NULLIF(text, text) = text` y
    //    luego aplica el cast `::uuid` al resultado, que es lo que el SQL
    //    legacy espera. El bridge ya garantizó que current_user.id es uuid
    //    string, así que `WHERE col = $1::uuid` con bind text castea limpio.
    // Every v2 statement runs inside one transaction so a contract failure rolls back
    // any write, including one hidden behind `SELECT volatile_fn()` (DYP-400).
    // The final text is guarded as well, and `runUserSql` sends it as ONE statement
    // (extended protocol) even when it carries no binds.
    assertSafeRawSql(finalQuery, "dypai_database.custom_query");
    return executeWithDeclaredContract(sql, input, queryUpper, async (db) => {
      const rows = await runUserSql(db, finalQuery, values);
      ctx.sqlRole?.shadow?.statement(finalQuery, values);
      return rows;
    });
  },
};
