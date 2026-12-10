import { z } from "zod";
import type { NodeExecutionContext } from "../../types";
import { buildWhereClause, getTableRef } from "../utils";

export const SelectInputSchema = z.object({
  schema_name: z.string().default("public"),
  table_name: z.string(),
  filters: z.array(z.any()).default([]),
  limit: z.coerce.number().min(1).max(1000).default(100),
  offset: z.coerce.number().min(0).default(0),
  sort_by: z.string().optional().nullable(),
  order: z.enum(["ASC", "DESC"]).default("ASC"),
});

export const DypaiDatabaseSelectNode = {
  type: "select",
  displayName: "Select (Buscar registros)",
  run: async (ctx: NodeExecutionContext) => {
    const { input, sql } = ctx;
    const validated = SelectInputSchema.parse(input);
    const { schema_name, table_name, filters, limit, offset, sort_by, order } = validated;

    const table = getTableRef(sql, schema_name, table_name);
    const where = buildWhereClause(sql, filters);
    
    const orderBy = sort_by
      ? sql`ORDER BY ${sql(sort_by)} ${order === "DESC" ? sql`DESC` : sql`ASC`}`
      : sql``;

    const result = await sql`
      SELECT * FROM ${table}
      ${where}
      ${orderBy}
      LIMIT ${limit}
      OFFSET ${offset}
    `;

    return result;
  },
};
