import { z } from "zod";
import type { NodeExecutionContext } from "../../types";
import { buildWhereClause, getTableRef, stripUndefined } from "../utils";

export const UpdateInputSchema = z.object({
  schema_name: z.string().default("public"),
  table_name: z.string(),
  data: z.record(z.string(), z.any()),
  filters: z.array(z.any()).default([]),
});

export const DypaiDatabaseUpdateNode = {
  type: "update",
  displayName: "Update (Actualizar registros)",
  run: async (ctx: NodeExecutionContext) => {
    const { input, sql } = ctx;
    const validated = UpdateInputSchema.parse(input);
    const { schema_name, table_name, data, filters } = validated;

    const table = getTableRef(sql, schema_name, table_name);
    const where = buildWhereClause(sql, filters);

    if (filters.length === 0) {
      throw new Error("UPDATE without filters is not allowed for security.");
    }

    const clean = stripUndefined(data);
    if (Object.keys(clean).length === 0) {
      throw new Error(
        "Invalid update: no columns to update. Ensure 'data' has fields with defined values."
      );
    }

    const result = await sql`
      UPDATE ${table}
      SET ${sql(clean)}
      ${where}
      RETURNING *
    `;

    return result;
  },
};
