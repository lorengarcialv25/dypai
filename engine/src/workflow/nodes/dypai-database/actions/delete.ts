import { z } from "zod";
import type { NodeExecutionContext } from "../../types";
import { buildWhereClause, getTableRef } from "../utils";

export const DeleteInputSchema = z.object({
  schema_name: z.string().default("public"),
  table_name: z.string(),
  filters: z.array(z.any()).default([]),
});

export const DypaiDatabaseDeleteNode = {
  type: "delete",
  displayName: "Delete (Eliminar registro)",
  run: async (ctx: NodeExecutionContext) => {
    const { input, sql } = ctx;
    const validated = DeleteInputSchema.parse(input);
    const { schema_name, table_name, filters } = validated;

    const table = getTableRef(sql, schema_name, table_name);
    const where = buildWhereClause(sql, filters);

    if (filters.length === 0) {
      throw new Error("DELETE sin filtros no permitido por seguridad.");
    }

    const result = await sql`
      DELETE FROM ${table}
      ${where}
      RETURNING *
    `;

    return result;
  },
};
