import { z } from "zod";
import type { NodeExecutionContext } from "../../types";
import { getTableRef, stripUndefined } from "../utils";

export const InsertInputSchema = z.object({
  schema_name: z.string().min(1).default("public"),
  table_name: z.string().min(1),
  input_mode: z.enum(["explicit", "passthrough"]).default("explicit"),
  mode: z.enum(["single", "bulk"]).default("single"),
  data: z.union([z.record(z.string(), z.any()), z.array(z.record(z.string(), z.any()))]).optional(),
});

export type InsertInput = z.infer<typeof InsertInputSchema>;

const CONTROL_KEYS = new Set(["limit", "offset", "sort_by", "order", "__trigger__"]);

const getPassthroughInput = (ctx: NodeExecutionContext): Record<string, any> => {
  const source = (ctx.context?.initialData || {}) as Record<string, any>;
  const filtered = Object.fromEntries(
    Object.entries(source).filter(([key]) => !CONTROL_KEYS.has(key))
  );
  return stripUndefined(filtered);
};

export const DypaiDatabaseInsertNode = {
  type: "insert",
  displayName: "Insert (Insertar registro)",
  run: async (ctx: NodeExecutionContext) => {
    const { input, sql } = ctx;
    // Validar entrada base (data puede venir vacío y resolverse por passthrough)
    const validatedInput = InsertInputSchema.parse(input);
    const { schema_name, table_name, input_mode, mode } = validatedInput;
    let data = validatedInput.data;

    if (data === undefined && input_mode === "passthrough") {
      const passthrough = getPassthroughInput(ctx);
      if (Object.keys(passthrough).length > 0) {
        data = passthrough;
      }
    }

    if (data === undefined) {
      if (input_mode === "passthrough") {
        throw new Error(
          "Insert inválido: 'data' no está definido y el passthrough no aportó campos. Mapea 'data' explícitamente o envía body con columnas."
        );
      }
      throw new Error(
        "Insert inválido: falta 'data'. Debe ser un objeto (registro) o un array de objetos."
      );
    }

    const table = getTableRef(sql, schema_name, table_name);

    if (mode === "bulk" || Array.isArray(data)) {
      const records = (Array.isArray(data) ? data : [data]).map(stripUndefined);
      if (records.length === 0) {
        throw new Error("Insert bulk inválido: 'data' está vacío.");
      }
      if (records.some((r) => Object.keys(r).length === 0)) {
        throw new Error(
          "Insert bulk inválido: uno o más registros no tienen columnas (todos los valores son undefined o faltan)."
        );
      }
      const result = await sql`
        INSERT INTO ${table} ${sql(records as any)}
        RETURNING *
      `;
      return result;
    } else {
      let clean = stripUndefined(data as Record<string, any>);
      if (Object.keys(clean).length === 0 && input_mode === "passthrough") {
        const passthrough = getPassthroughInput(ctx);
        if (Object.keys(passthrough).length > 0) {
          clean = passthrough;
        }
      }
      if (Object.keys(clean).length === 0) {
        throw new Error(
          "Insert inválido: no hay columnas para insertar. Revisa que 'data' tenga campos con valores definidos."
        );
      }
      const result = await sql`
        INSERT INTO ${table} ${sql(clean as any)}
        RETURNING *
      `;
      return result[0];
    }
  },
};
