import * as actions from "./actions";
import type { DypaiNodeDefinition, NodeExecutionContext, NodeNormalizeErrorArgs, NodeSafeLogContextArgs, NodeValidationIssue } from "../types";
import { userLogDatabase } from "../../../core/userLog";
import { logger } from "../../../core/logger";
import { getSafeQueryPreview, normalizeDatabaseErrorMessage } from "./utils";
import type { TablePrivilegeCheck } from "../../../core/project-sql-role";

// Extraer todas las acciones exportadas que terminan en "Node"
const databaseActions = Object.entries(actions)
  .filter(([name, action]) => name.endsWith("Node") && typeof action === "object")
  .map(([_, action]) => action as any);

// ── Catalog visibility ──────────────────────────────────────────────────────
// We only show canonical operations to the agent. Everything else (insert /
// update / delete / upsert / select / aggregate / copy_to / custom_query) is
// legacy: still runnable, no longer surfaced as choices.
const CANONICAL_OPS = new Set(["query", "mutation", "semantic_search"]);
const LEGACY_OPS = new Set(["select", "insert", "update", "delete", "upsert", "aggregate", "copy_to", "custom_query"]);

// Operation aliases — consumed at runtime when a legacy op needs transparent
// routing to a different handler.
//
// `custom_query` USED TO alias to `query` (since they shared the same internal
// implementation). That alias was REMOVED so `custom_query` and `query` can
// have different runtime behaviour:
//
//   - `query`         → modern mode. JWT sub bound as-is (TEXT). Queries
//                       expect TEXT user_id, no `::uuid` casts.
//   - `custom_query`  → legacy compat mode. Bridges JWT sub → UUID via
//                       `system.legacy_uuid_map` so existing apps with
//                       `${current_user_id}::uuid` casts keep working unchanged
//                       even when the JWT sub is a better-auth nanoid.
//
// To migrate a legacy app: change its YAML `operation: custom_query` →
// `operation: query`, drop the `::uuid` casts, ALTER the public.* user_id
// columns to TEXT and UPDATE rows via the bridge map. Then the app uses the
// modern path with zero compat overhead.
const LEGACY_OPERATION_ALIAS: Record<string, string> = {
  // (intentionally empty — see comment above)
};

// Operaciones agrupadas por campo para displayOptions (legacy form fields)
const OPS_WITH_TABLE = ["select", "insert", "update", "delete", "aggregate", "upsert"];
const OPS_WITH_FILTERS = ["select", "update", "delete", "aggregate", "copy_to"];
const OPS_WITH_DATA = ["insert", "update", "upsert"];
const OPS_WITH_LIMIT = ["select", "query", "custom_query", "semantic_search"];
const OPS_WITH_OFFSET = ["select", "query", "custom_query"];

function getDatabaseSafeLogContext({ input }: NodeSafeLogContextArgs): Record<string, any> {
  const context: Record<string, any> = {};
  if (input.operation) context.operation = input.operation;
  if (input.table_name || input.table) context.table = input.table_name || input.table;
  if (input.schema_name) context.schema = input.schema_name;
  if (input.query) context.query_preview = getSafeQueryPreview(String(input.query));
  return context;
}

function normalizeDatabaseNodeError({ error, input }: NodeNormalizeErrorArgs): string {
  const operation = input.operation || "dypai_database";
  const table = input.table_name || input.table || "unknown";
  return normalizeDatabaseErrorMessage(error.message || "Unknown error", {
    operation,
    table,
    schema: input.schema_name,
    query: input.query,
  });
}

export const DypaiDatabaseNode = {
  type: "dypai_database",
  displayName: "DYPAI Database",
  description: "Acceso directo a la base de datos de tu proyecto DYPAI.",
  icon: "lucide:database",
  color: "#3b82f6",
  version: "1.1.0",
  category: "Database",
  getSafeLogContext: getDatabaseSafeLogContext,
  normalizeError: normalizeDatabaseNodeError,
  emitUserErrorLog: ({ input, normalizedMessage }: NodeNormalizeErrorArgs & { normalizedMessage: string }) => {
    const operation = input.operation || "dypai_database";
    const table = input.table_name || input.table || "unknown";
    userLogDatabase.queryError(operation, table, normalizedMessage);
  },
  parameters: [
    // ── Selector de operación ──
    // Public catalog only shows the 2 canonical operations. Legacy operations
    // (insert/update/delete/upsert/select/aggregate/copy_to/custom_query)
    // still execute when set explicitly — they're just not offered as choices.
    {
      name: "operation",
      displayName: "Operación",
      type: "options",
      options: databaseActions
        .filter((action) => CANONICAL_OPS.has(action.type))
        .map((action) => ({
          name: action.displayName || action.type,
          value: action.type,
        })),
      required: true,
    },
    {
      name: "output_cardinality",
      displayName: "Output cardinality (optional)",
      type: "options",
      options: [
        { name: "Auto (infer from SQL)", value: "" },
        { name: "Single row", value: "single" },
        { name: "Zero or one row", value: "zero_or_one" },
        { name: "Many rows", value: "many" },
      ],
      default: "",
      required: false,
      description:
        "Optional hint for validators and placeholders. For query/custom_query use with LIMIT 1, aggregates without GROUP BY, or INSERT ... RETURNING when declaring single/zero_or_one.",
      displayOptions: { show: { operation: ["query", "custom_query"] } },
    },

    {
      name: "result_contract_version",
      displayName: "SQL result contract version",
      type: "number",
      required: false,
      description: "Omitted/1 preserves legacy arrays and page defaults. Version 2 enforces explicit cardinality and detects many-result overflow. Never upgrade existing flows implicitly.",
      displayOptions: { show: { operation: ["query", "custom_query"] } },
    },

    // ── Campos compartidos ──
    {
      name: "schema_name",
      displayName: "Schema",
      type: "string",
      default: "public",
      description: "Nombre del schema de la base de datos.",
      required: false,
      displayOptions: { show: { operation: [...OPS_WITH_TABLE, "custom_query", "copy_to"] } },
    },
    {
      name: "table_name",
      displayName: "Tabla",
      type: "string",
      description: "Nombre de la tabla sobre la que operar.",
      required: true,
      placeholder: "ej: users",
      displayOptions: { show: { operation: [...OPS_WITH_TABLE, "semantic_search"] } },
    },
    {
      name: "filters",
      displayName: "Filtros",
      type: "filter_list",
      description: "Condiciones para filtrar los registros.",
      default: [],
      required: false,
      displayOptions: { show: { operation: OPS_WITH_FILTERS } },
    },
    // ── Campos de escritura (Insert, Update, Upsert) ──
    {
      name: "data",
      displayName: "Datos (Columnas)",
      type: "collection",
      description: "Pares columna-valor para insertar o actualizar.",
      default: {},
      required: true,
      validateNonEmpty: true,
      allowEmptyWhen: { input_mode: ["passthrough"] },
      displayOptions: { show: { operation: OPS_WITH_DATA } },
    },
    {
      name: "mode",
      displayName: "Modo de inserción",
      type: "options",
      options: [
        { name: "Un solo registro", value: "single" },
        { name: "Múltiples registros", value: "bulk" },
      ],
      default: "single",
      required: false,
      displayOptions: { show: { operation: ["insert"] } },
    },
    {
      name: "input_mode",
      displayName: "Fuente de datos",
      type: "options",
      options: [
        { name: "Explícito (usar 'data')", value: "explicit" },
        { name: "Passthrough (usar body de entrada si data está vacío)", value: "passthrough" },
      ],
      default: "explicit",
      required: false,
      description: "Controla de dónde toma los datos el insert cuando 'data' está vacío.",
      displayOptions: { show: { operation: ["insert"] } },
    },

    // ── Paginación y ordenamiento (Select, Custom Query) ──
    {
      name: "limit",
      displayName: "Límite",
      type: "number",
      default: 100,
      description: "Número máximo de registros a devolver.",
      required: false,
      displayOptions: { show: { operation: OPS_WITH_LIMIT } },
    },
    {
      name: "offset",
      displayName: "Offset",
      type: "number",
      default: 0,
      description: "Número de registros a saltar.",
      required: false,
      displayOptions: { show: { operation: OPS_WITH_OFFSET } },
    },
    {
      name: "sort_by",
      displayName: "Ordenar por",
      type: "string",
      description: "Columna por la que ordenar los resultados.",
      placeholder: "ej: created_at",
      required: false,
      displayOptions: { show: { operation: ["select"] } },
    },
    {
      name: "order",
      displayName: "Dirección",
      type: "options",
      options: [
        { name: "Ascendente", value: "ASC" },
        { name: "Descendente", value: "DESC" },
      ],
      default: "ASC",
      required: false,
      displayOptions: { show: { operation: ["select"] } },
    },

    // ── Aggregate ──
    {
      name: "aggregate_function",
      displayName: "Función de agregación",
      type: "options",
      options: [
        { name: "COUNT", value: "COUNT" },
        { name: "SUM", value: "SUM" },
        { name: "AVG", value: "AVG" },
        { name: "MIN", value: "MIN" },
        { name: "MAX", value: "MAX" },
      ],
      required: true,
      description: "Tipo de agregación a ejecutar.",
      displayOptions: { show: { operation: ["aggregate"] } },
    },
    {
      name: "column",
      displayName: "Columna",
      type: "string",
      description: "Columna sobre la que aplicar la agregación. Para COUNT(*) puede dejarse vacío.",
      placeholder: "ej: price",
      required: false,
      displayOptions: { show: { operation: ["aggregate"] } },
    },

    // ── Upsert ──
    {
      name: "conflict_column",
      displayName: "Columna de conflicto",
      type: "string",
      default: "id",
      description: "Columna única usada para detectar si el registro ya existe (ON CONFLICT).",
      required: false,
      displayOptions: { show: { operation: ["upsert"] } },
    },

    // ── Copy To ──
    {
      name: "source_table",
      displayName: "Tabla origen",
      type: "string",
      description: "Nombre de la tabla de la que copiar registros.",
      placeholder: "ej: staging_users",
      required: true,
      displayOptions: { show: { operation: ["copy_to"] } },
    },
    {
      name: "target_table",
      displayName: "Tabla destino",
      type: "string",
      description: "Nombre de la tabla a la que copiar registros.",
      placeholder: "ej: users",
      required: true,
      displayOptions: { show: { operation: ["copy_to"] } },
    },

    // ── Query (canonical) + custom_query (legacy alias, same params) ──
    {
      name: "query",
      displayName: "Query SQL",
      type: "string",
      description: "SQL query. Use ${input.field}, ${current_user_id}, ${nodes.x.y} placeholders. ${current_user_id} is TEXT (auth user id) — do not cast it to ::uuid. UUID-shaped input values may auto-bind as uuid; business entity ids may use ::uuid in SQL.",
      required: true,
      typeOptions: { editor: true, editorLanguage: "sql", rows: 8 },
      renderMode: "raw",
      displayOptions: { show: { operation: ["query", "custom_query"] } },
    },
    {
      name: "search_query",
      displayName: "Semantic query",
      type: "string",
      description: "Natural-language search query embedded by DYPAI and matched against a table enabled with manage_table_semantics.",
      required: true,
      displayOptions: { show: { operation: ["semantic_search"] } },
    },
    {
      name: "params",
      displayName: "Query params",
      type: "collection",
      description: "Extra key/value pairs available as ${params.X} inside the query.",
      default: {},
      required: false,
      displayOptions: { show: { operation: ["query", "custom_query"] } },
    },

    // ── Mutation (canonical declarative CRUD) ──
    {
      name: "table",
      displayName: "Table",
      type: "string",
      description: "Target table for the CRUD write.",
      placeholder: "ej: orders",
      required: true,
      displayOptions: { show: { operation: ["mutation"] } },
    },
    {
      name: "insert",
      displayName: "Insert (object or array)",
      type: "collection",
      description: "Column → value pairs to insert. Use an array for bulk insert. Mutually exclusive with update/delete.",
      required: false,
      displayOptions: { show: { operation: ["mutation"] } },
    },
    {
      name: "update",
      displayName: "Update (object)",
      type: "collection",
      description: "Column → value pairs to update. Requires `where`. Mutually exclusive with insert/delete.",
      required: false,
      displayOptions: { show: { operation: ["mutation"] } },
    },
    {
      name: "delete",
      displayName: "Delete (true)",
      type: "boolean",
      description: "Set to true to delete rows matching `where`. Mutually exclusive with insert/update.",
      default: false,
      required: false,
      displayOptions: { show: { operation: ["mutation"] } },
    },
    {
      name: "where",
      displayName: "Where (filters)",
      type: "collection",
      description: "Column → value filters for update/delete. Combined with AND. REQUIRED for update and delete.",
      required: false,
      displayOptions: { show: { operation: ["mutation"] } },
    },
    {
      name: "on_conflict",
      displayName: "On conflict (upsert)",
      type: "collection",
      description: "Optional. Set { columns: ['id'], action: 'update' } to make insert behave as upsert.",
      required: false,
      displayOptions: { show: { operation: ["mutation"] } },
    },
    {
      name: "returning",
      displayName: "Returning",
      type: "string",
      description: "Columns to return after mutation. Default '*' (all). Pass 'id' or 'id, name' to limit.",
      default: "*",
      required: false,
      displayOptions: { show: { operation: ["mutation"] } },
    },
  ],

  validate: (params: Record<string, any>): NodeValidationIssue[] => {
    const issues: NodeValidationIssue[] = [];
    const { operation, data, input_mode, mode, source_table, target_table } = params;

    const hasPlaceholder = typeof data === "string" && data.includes("${");
    const isEmptyData = data === undefined || data === null
      || (typeof data === "object" && !Array.isArray(data) && Object.keys(data).length === 0)
      || (Array.isArray(data) && data.length === 0);

    // ── insert ────────────────────────────────────────────────────────────────
    if (operation === "insert") {
      const isExplicit = !input_mode || input_mode === "explicit";

      // data faltante o vacío sin placeholder ni passthrough
      if (isExplicit && isEmptyData && !hasPlaceholder) {
        issues.push({
          error: "parameter_missing",
          detail: "Missing 'data' for insert. Map the fields explicitly (e.g. data: { name: \"${input.name}\" }) or use input_mode='passthrough' to use the request body.",
        });
      }

      // Validar coherencia mode vs tipo de data
      if (isExplicit && !isEmptyData && !hasPlaceholder) {
        if (mode === "single" && Array.isArray(data)) {
          issues.push({
            error: "invalid_parameter",
            detail: "'data' must be an object for mode=single, not an array. Use mode=bulk to insert multiple records.",
          });
        }
        if (mode === "bulk" && !Array.isArray(data) && typeof data === "object") {
          issues.push({
            error: "invalid_parameter",
            detail: "'data' must be an array of objects for mode=bulk, not a plain object. Use mode=single to insert a single record.",
          });
        }
      }
    }

    // ── update ────────────────────────────────────────────────────────────────
    if (operation === "update") {
      // data faltante
      if (isEmptyData && !hasPlaceholder) {
        issues.push({
          error: "parameter_missing",
          detail: "Missing 'data' for update. Map the fields to update (e.g. data: { status: \"${input.status}\" }).",
        });
      }

      // filtros faltantes
      const filters = params.filters;
      const noFilters = !filters || (Array.isArray(filters) && filters.length === 0);
      if (noFilters) {
        issues.push({
          error: "invalid_parameter",
          detail: "Update without filters will update ALL records in the table. Add at least one filter (e.g. filters: [{ column: 'id', operator: 'eq', value: '${input.id}' }]).",
        });
      }
    }

    // ── upsert ────────────────────────────────────────────────────────────────
    if (operation === "upsert") {
      if (isEmptyData && !hasPlaceholder) {
        issues.push({
          error: "parameter_missing",
          detail: "Missing 'data' for upsert. Map the fields (e.g. data: { id: \"${input.id}\", name: \"${input.name}\" }).",
        });
      }
    }

    // ── delete sin filtros ────────────────────────────────────────────────────
    if (operation === "delete") {
      const filters = params.filters;
      const noFilters = !filters || (Array.isArray(filters) && filters.length === 0);
      if (noFilters) {
        issues.push({
          error: "invalid_parameter",
          detail: "Delete without filters will remove ALL records from the table. Add at least one filter (e.g. filters: [{ column: 'id', operator: 'eq', value: '${input.id}' }]).",
        });
      }
    }

    // ── copy_to: source y target no pueden ser iguales ────────────────────────
    if (operation === "copy_to" && source_table && target_table && source_table === target_table) {
      issues.push({
        error: "invalid_parameter",
        detail: "'source_table' and 'target_table' cannot be the same table.",
      });
    }

    if (operation === "semantic_search") {
      if (!params.table_name && !params.table) {
        issues.push({
          error: "parameter_missing",
          detail: "semantic_search: 'table_name' is required. Enable the table first with manage_table_semantics.",
        });
      }
      const searchQuery = params.search_query ?? params.query;
      if (typeof searchQuery !== "string" || !searchQuery.trim()) {
        issues.push({
          error: "parameter_missing",
          detail: "semantic_search: 'search_query' is required.",
        });
      }
    }

    // ── mutation: validar que el shape declare exactamente una operación ──────
    if (operation === "mutation") {
      const wantsInsert = params.insert !== undefined && params.insert !== null;
      const wantsUpdate = params.update !== undefined && params.update !== null;
      const wantsDelete = params.delete === true;
      const ops = [wantsInsert, wantsUpdate, wantsDelete].filter(Boolean).length;

      if (ops === 0) {
        issues.push({
          error: "parameter_missing",
          detail: "mutation: specify exactly one of insert/update/delete. For SELECT or complex queries use operation: query.",
        });
      } else if (ops > 1) {
        issues.push({
          error: "invalid_parameter",
          detail: "mutation: specify exactly one of insert/update/delete (not multiple). Use separate nodes for separate operations.",
        });
      }

      if ((wantsUpdate || wantsDelete) && (!params.where || (typeof params.where === "object" && Object.keys(params.where).length === 0))) {
        issues.push({
          error: "invalid_parameter",
          detail: `mutation: 'where' is required for ${wantsUpdate ? "update" : "delete"} (refusing to operate on every row in the table). Add e.g. where: { id: \${input.id} }.`,
        });
      }

      if (params.on_conflict !== undefined && !wantsInsert) {
        issues.push({
          error: "invalid_parameter",
          detail: "mutation: 'on_conflict' is only valid alongside 'insert'. For UPDATE/DELETE remove on_conflict.",
        });
      }

      if (!params.table) {
        issues.push({
          error: "parameter_missing",
          detail: "mutation: 'table' is required.",
        });
      }
    }

    return issues;
  },

  run: async (ctx: NodeExecutionContext) => {
    const { operation: rawOp, ...params } = ctx.input;

    // Resolve legacy operation alias to canonical name. The agent might still
    // be sending operation: custom_query — we transparently route to `query`.
    const operation = LEGACY_OPERATION_ALIAS[rawOp] || rawOp;
    if (rawOp !== operation) {
      logger.debug(`[dypai_database] Legacy operation '${rawOp}' aliased → '${operation}'`);
    }

    const action = databaseActions.find((a: any) => a.type === operation);

    if (!action) {
      throw new Error(
        `Database operation '${rawOp}' is not registered. ` +
        `Use one of: query, mutation, semantic_search. (Legacy operations select/insert/update/delete/upsert/aggregate/copy_to/custom_query also accepted but hidden from the catalog.)`
      );
    }

    // ── DB Storage Quota Check ──
    // Block write operations when quota is exceeded.
    // Reads and deletes are always allowed so users can clean up.
    const LEGACY_WRITE_OPS = new Set(["insert", "update", "upsert", "copy_to"]);
    const isMutationWrite = operation === "mutation"
      && (params.insert !== undefined || params.update !== undefined);
    const isWriteCustomQuery = (operation === "query" || operation === "custom_query")
      && typeof params.query === "string"
      && /\b(INSERT|UPDATE|CREATE|ALTER|DROP|TRUNCATE)\b/i.test(params.query);

    if (LEGACY_WRITE_OPS.has(operation) || isMutationWrite || isWriteCustomQuery) {
      const { storageQuotaManager } = await import("../../../core/storageQuota");
      const { currentProjectId } = await import("../../../core/current-project");
      const projectId = currentProjectId();
      const exceeded = await storageQuotaManager.isDbQuotaExceeded(projectId);
      if (exceeded) {
        throw new Error(
          "Database storage quota exceeded. Delete data or upgrade your plan to continue writing. " +
          "Read and delete operations are still allowed."
        );
      }
    }

    // Remapear aggregate_function → operation para la acción aggregate (legacy)
    if (operation === "aggregate" && params.aggregate_function) {
      params.operation = params.aggregate_function;
      delete params.aggregate_function;
    }

    const result = await action.run({ ...ctx, input: params });
    // Shadow mode only: could the project's SQL role have done this CRUD?
    // (query/custom_query probe their own statement text.)
    ctx.sqlRole?.shadow?.tables(crudPrivilegeChecks(operation, params));
    return result;
  }
} satisfies DypaiNodeDefinition;

/** Table privileges an engine-built CRUD operation needs (RETURNING needs SELECT). */
export function crudPrivilegeChecks(operation: string, params: Record<string, any>): TablePrivilegeCheck[] {
  const schema = typeof params.schema_name === "string" && params.schema_name ? params.schema_name : "public";
  const one = (table: unknown, privileges: string[]): TablePrivilegeCheck[] =>
    typeof table === "string" && table ? [{ schema, table, privileges }] : [];
  switch (operation) {
    case "select":
    case "aggregate":
    case "semantic_search":
      return one(params.table_name ?? params.table, ["SELECT"]);
    case "insert":
      return one(params.table_name, ["INSERT", "SELECT"]);
    case "update":
      return one(params.table_name, ["UPDATE", "SELECT"]);
    case "delete":
      return one(params.table_name, ["DELETE", "SELECT"]);
    case "upsert":
      return one(params.table_name, ["INSERT", "UPDATE", "SELECT"]);
    case "copy_to":
      return [...one(params.source_table, ["SELECT"]), ...one(params.target_table, ["INSERT"])];
    case "mutation": {
      const privilege = params.insert !== undefined && params.insert !== null ? "INSERT"
        : params.update !== undefined && params.update !== null ? "UPDATE" : "DELETE";
      const extra = privilege === "INSERT" && params.on_conflict ? ["UPDATE"] : [];
      return one(params.table, [privilege, ...extra, "SELECT"]);
    }
    default:
      return [];
  }
}

// También exportamos las acciones individuales para mantener compatibilidad si es necesario
export * from "./actions";
