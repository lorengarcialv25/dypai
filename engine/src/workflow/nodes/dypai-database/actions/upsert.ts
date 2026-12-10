import { z } from "zod";
import type { NodeExecutionContext } from "../../types";
import { getTableRef, stripUndefined } from "../utils";

export const UpsertInputSchema = z.object({
  schema_name: z.string().default("public"),
  table_name: z.string(),
  id: z.any().optional().nullable(),
  data: z.record(z.string(), z.any()),
  conflict_column: z.string().default("id"),
});

export const DypaiDatabaseUpsertNode = {
  type: "upsert",
  displayName: "Upsert (Insertar o actualizar)",
  run: async (ctx: NodeExecutionContext) => {
    const { input, sql } = ctx;
    const validated = UpsertInputSchema.parse(input);
    const { schema_name, table_name, data, conflict_column } = validated;

    const table = getTableRef(sql, schema_name, table_name);

    const clean = stripUndefined(data);
    if (Object.keys(clean).length === 0) {
      throw new Error(
        "Invalid upsert: no columns to insert or update. Ensure 'data' has fields with defined values."
      );
    }
    if (!(conflict_column in clean)) {
      throw new Error(
        `Invalid upsert: conflict column '${conflict_column}' is missing from 'data'.`
      );
    }

    // En DypaiDatabase, el UPSERT se hace con ON CONFLICT
    const columns = Object.keys(clean);
    const updateColumns = columns.filter(c => c !== conflict_column);

    const result = await sql`
      INSERT INTO ${table} ${sql(clean)}
      ON CONFLICT (${sql(conflict_column)})
      DO UPDATE SET ${sql(clean, ...updateColumns)}
      RETURNING *
    `;

    return result[0];
  },
};
