import { z } from "zod";
import type { NodeExecutionContext } from "../../types";
import { buildWhereClause, getTableRef } from "../utils";

export const CopyToInputSchema = z.object({
  schema_name: z.string().default("public"),
  source_table: z.string(),
  target_table: z.string(),
  filters: z.array(z.any()).default([]),
});

export const DypaiDatabaseCopyToNode = {
  type: "copy_to",
  displayName: "Copy To (Copiar a otra tabla)",
  run: async (ctx: NodeExecutionContext) => {
    const { input, sql } = ctx;
    const validated = CopyToInputSchema.parse(input);
    const { schema_name, source_table, target_table, filters } = validated;
    const source = getTableRef(sql, schema_name, source_table);
    const target = getTableRef(sql, schema_name, target_table);
    const where = buildWhereClause(sql, filters);
    return await sql`INSERT INTO ${target} SELECT * FROM ${source} ${where} RETURNING *`;
  },
};
