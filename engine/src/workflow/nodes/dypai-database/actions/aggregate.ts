import { z } from "zod";
import type { NodeExecutionContext } from "../../types";
import { buildWhereClause, getTableRef } from "../utils";

export const AggregateInputSchema = z.object({
  schema_name: z.string().default("public"),
  table_name: z.string(),
  operation: z.enum(["COUNT", "SUM", "AVG", "MIN", "MAX"]),
  column: z.string().optional().nullable(),
  filters: z.array(z.any()).default([]),
});

export const DypaiDatabaseAggregateNode = {
  type: "aggregate",
  displayName: "Aggregate (Agregación)",
  run: async (ctx: NodeExecutionContext) => {
    const { input, sql } = ctx;
    const validated = AggregateInputSchema.parse(input);
    const { schema_name, table_name, operation, column, filters } = validated;

    const table = getTableRef(sql, schema_name, table_name);
    const where = buildWhereClause(sql, filters);

    // Construir la expresión de agregación (sin sql.unsafe)
    let aggExpr;
    if (!column && operation !== "COUNT") {
      throw new Error(`La operación ${operation} requiere una columna.`);
    }
    switch (operation) {
      case "COUNT":
        aggExpr = column ? sql`COUNT(${sql(column)})` : sql`COUNT(*)`;
        break;
      case "SUM":
        aggExpr = sql`SUM(${sql(column!)})`;
        break;
      case "AVG":
        aggExpr = sql`AVG(${sql(column!)})`;
        break;
      case "MIN":
        aggExpr = sql`MIN(${sql(column!)})`;
        break;
      case "MAX":
        aggExpr = sql`MAX(${sql(column!)})`;
        break;
    }

    const [result] = await sql`
      SELECT ${aggExpr} as value
      FROM ${table}
      ${where}
    `;

    return result;
  },
};
