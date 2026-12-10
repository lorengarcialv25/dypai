import { databaseInfrastructureResponse } from "../core/database-infrastructure-error";
import { Hono } from "hono";
import { z } from "zod";
import { sql } from "../core/db";
import { requireServiceRole } from "../core/security";
import { logger } from "../core/logger";
import { assertUserSqlAllowed } from "../workflow/sql/sql-guard";
import { noteTenantSqlError, resolveClientSql, type ClientSqlRoute } from "../core/project-sql-role";
import {
  getTableRef,
  buildWhereClause,
  stripUndefined,
  normalizeDatabaseErrorMessage,
  type FilterCondition,
} from "../workflow/nodes/dypai-database/utils";

const db = new Hono();

// ---------------------------------------------------------------------------
// Middleware: require service_role for all routes
// ---------------------------------------------------------------------------
db.use("*", async (c, next) => {
  try {
    requireServiceRole(c.req.header("Authorization"));
  } catch (err: any) {
    return c.json({ error: err.message || "Unauthorized" }, 401);
  }
  await next();
});

// ---------------------------------------------------------------------------
// POST /query — Structured CRUD operations
// ---------------------------------------------------------------------------

const QueryBodySchema = z.object({
  operation: z.enum(["select", "insert", "update", "delete", "upsert"]),
  schema_name: z.string().default("public"),
  table_name: z.string().min(1),
  // select
  columns: z.string().optional(), // comma-separated column names, default: * (all)
  filters: z.array(z.any()).optional().default([]),
  limit: z.coerce.number().min(1).max(10000).optional().default(100),
  offset: z.coerce.number().min(0).optional().default(0),
  sort_by: z.string().optional().nullable(),
  order: z.enum(["ASC", "DESC"]).optional().default("ASC"),
  // insert / update / upsert
  data: z
    .union([z.record(z.string(), z.any()), z.array(z.record(z.string(), z.any()))])
    .optional(),
  mode: z.enum(["single", "bulk"]).optional().default("single"),
  // upsert
  conflict_column: z.string().optional().default("id"),
});

db.post("/query", async (c) => {
  try {
    const body = await c.req.json();
    const input = QueryBodySchema.parse(body);
    const { operation, schema_name, table_name } = input;

    const table = getTableRef(sql, schema_name, table_name);

    let result: any;

    switch (operation) {
      case "select": {
        const where = buildWhereClause(sql, input.filters as FilterCondition[]);
        const orderBy = input.sort_by
          ? sql`ORDER BY ${sql(input.sort_by)} ${input.order === "DESC" ? sql`DESC` : sql`ASC`}`
          : sql``;
        // Column selection: parse "col1, col2" or default to *
        const cols = input.columns
          ? sql`${sql(input.columns.split(",").map((c: string) => c.trim()).filter(Boolean))}`
          : sql`*`;
        result = await sql`
          SELECT ${cols} FROM ${table}
          ${where}
          ${orderBy}
          LIMIT ${input.limit!}
          OFFSET ${input.offset!}
        `;
        break;
      }

      case "insert": {
        if (!input.data) throw new Error("'data' is required for insert.");
        if (input.mode === "bulk" || Array.isArray(input.data)) {
          const records = (Array.isArray(input.data) ? input.data : [input.data]).map(stripUndefined);
          if (records.length === 0) throw new Error("Empty data array.");
          result = await sql`INSERT INTO ${table} ${sql(records as any)} RETURNING *`;
        } else {
          const clean = stripUndefined(input.data);
          if (Object.keys(clean).length === 0) throw new Error("No columns to insert.");
          result = await sql`INSERT INTO ${table} ${sql(clean as any)} RETURNING *`;
          result = result[0];
        }
        break;
      }

      case "update": {
        if (!input.data) throw new Error("'data' is required for update.");
        if (!input.filters || input.filters.length === 0) {
          throw new Error("UPDATE without filters is not allowed.");
        }
        const clean = stripUndefined(input.data as Record<string, any>);
        if (Object.keys(clean).length === 0) throw new Error("No columns to update.");
        const where = buildWhereClause(sql, input.filters as FilterCondition[]);
        result = await sql`UPDATE ${table} SET ${sql(clean)} ${where} RETURNING *`;
        break;
      }

      case "delete": {
        if (!input.filters || input.filters.length === 0) {
          throw new Error("DELETE without filters is not allowed.");
        }
        const where = buildWhereClause(sql, input.filters as FilterCondition[]);
        result = await sql`DELETE FROM ${table} ${where} RETURNING *`;
        break;
      }

      case "upsert": {
        if (!input.data) throw new Error("'data' is required for upsert.");
        const clean = stripUndefined(input.data as Record<string, any>);
        if (Object.keys(clean).length === 0) throw new Error("No columns to upsert.");
        const conflictCol = input.conflict_column!;
        if (!(conflictCol in clean)) {
          throw new Error(`Conflict column '${conflictCol}' is missing from 'data'.`);
        }
        const updateColumns = Object.keys(clean).filter((c) => c !== conflictCol);
        result = await sql`
          INSERT INTO ${table} ${sql(clean)}
          ON CONFLICT (${sql(conflictCol)})
          DO UPDATE SET ${sql(clean, ...updateColumns)}
          RETURNING *
        `;
        result = result[0];
        break;
      }
    }

    return c.json(result);
  } catch (err: any) {
    const infrastructure = databaseInfrastructureResponse(err, "query", "");
    if (infrastructure) return c.json(infrastructure, 503);
    const message = normalizeDatabaseErrorMessage(err.message || "Unknown error", {
      operation: "direct_query",
    });
    logger.error(`[DB Direct] Error: ${message}`);
    const status = err.message?.includes("not allowed") ? 400 : 500;
    return c.json({ message }, status);
  }
});

// ---------------------------------------------------------------------------
// POST /sql — Raw SQL execution with bind parameters
// ---------------------------------------------------------------------------

const SqlBodySchema = z.object({
  query: z.string().min(1),
  params: z.array(z.any()).optional().default([]),
  limit: z.coerce.number().min(1).max(10000).optional().default(1000),
});

db.post("/sql", async (c) => {
  let route: ClientSqlRoute | undefined;
  try {
    const body = await c.req.json();
    const input = SqlBodySchema.parse(body);
    let { query, params, limit } = input;

    // Security: block access to system schemas in raw SQL
    const BLOCKED_SCHEMAS = ["system", "auth", "storage", "extensions", "pg_catalog", "information_schema", "pg_toast"];
    const queryLower = query.toLowerCase();

    // Block schema.table references (e.g. system.endpoints, auth.users)
    const schemaRefPattern = new RegExp(
      `(?:"|')?(?:${BLOCKED_SCHEMAS.join("|")})(?:"|')?\\s*\\.`, "i"
    );
    if (schemaRefPattern.test(query)) {
      throw new Error("Access to internal schemas (system, auth, storage) is not allowed.");
    }

    // Block DDL on internal schemas (DROP SCHEMA, ALTER SCHEMA, etc.)
    const schemaDdlPattern = new RegExp(
      `(?:drop|alter|create)\\s+schema\\s+(?:if\\s+(?:not\\s+)?exists\\s+)?(?:"|')?(?:${BLOCKED_SCHEMAS.join("|")})`, "i"
    );
    if (schemaDdlPattern.test(query)) {
      throw new Error("Modifying internal schemas is not allowed.");
    }

    // Block SET search_path to prevent schema bypass
    if (/set\s+(?:local\s+)?search_path/i.test(query)) {
      throw new Error("Changing search_path is not allowed.");
    }

    // The project connection is a cluster superuser in pool mode. A service key
    // may run ordinary DDL here, but not what only a superuser can do
    // (COPY PROGRAM / server files, DO, extensions, roles, ALTER SYSTEM…).
    assertUserSqlAllowed(query, { surface: "admin.db.sql", profile: "admin" });

    // Auto-add LIMIT to SELECT without one
    const queryUpper = query.trim().toUpperCase();
    if (queryUpper.startsWith("SELECT") && !/\bLIMIT\b/i.test(query)) {
      query = `${query.trim().replace(/;$/, "")} LIMIT ${limit}`;
    }

    // The service key's SQL is still the customer's: on the project's SQL
    // role in enforce mode (fails closed when it is unavailable).
    route = await resolveClientSql(sql, "admin.db.sql")
      .catch((error) => { noteTenantSqlError({ sql, role: "tenant" }, "admin.db.sql", error, query); throw error; });

    // Execute with 30s timeout to prevent runaway queries
    const result = await route.sql.begin(async (tx) => {
      await tx`SET LOCAL statement_timeout = '30s'`;
      return await tx.unsafe(query, params);
    });
    route.shadow?.statement(query, params);

    return c.json(result);
  } catch (err: any) {
    noteTenantSqlError(route, "admin.db.sql", err);
    if (err?.code === "PROJECT_SQL_ROLE_UNAVAILABLE") {
      return c.json({ message: err.message, code: err.code }, 503);
    }
    const infrastructure = databaseInfrastructureResponse(err, "query", "");
    if (infrastructure) return c.json(infrastructure, 503);
    const message = normalizeDatabaseErrorMessage(err.message || "Unknown error", {
      operation: "raw_sql",
      query: "***",
    });
    logger.error(`[DB Direct SQL] Error: ${message}`);
    const status = err.message?.includes("not allowed") ? 400 : 500;
    return c.json({ message }, status);
  }
});

export default db;
