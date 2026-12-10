import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

// ─── Credentials ─────────────────────────────────────────────────

export const SupabaseCredentials = defineCredentials({
  name: "supabase",
  display_name: "Supabase",
  description: "Project URL and secret key for the Supabase Data API (PostgREST).",
  logo_url: "https://static.dypai.es/icons/supabase.png?v=20260812",
  schema_json: {
    properties: [
      {
        name: "host",
        displayName: "Project URL",
        type: "string",
        required: true,
        description: "Your Supabase project URL, without the /rest/v1 suffix.",
        placeholder: "https://abcdefgh.supabase.co",
      },
      {
        name: "serviceRole",
        displayName: "Secret Key",
        type: "string",
        required: true,
        description: "Project secret key (or legacy service_role key). Bypasses RLS — keep it server-side.",
        placeholder: "sb_secret_... / eyJhbGci...",
      },
    ],
  },
});

// ─── Filters → PostgREST ─────────────────────────────────────────

/**
 * Same filter vocabulary as `dypai_database` (see dypai-database/utils.ts), so
 * a filter written for one node is valid in the other. Mapped here onto
 * PostgREST's `column=operator.value` query syntax.
 */
const OPERATOR_MAP: Record<string, string> = {
  eq: "eq", equal: "eq",
  neq: "neq", not_equal: "neq",
  gt: "gt", gte: "gte", lt: "lt", lte: "lte",
  like: "like", ilike: "ilike",
  in: "in",
  contains: "cs", contained_by: "cd",
  overlaps: "ov",
  fts: "fts", plfts: "plfts", phfts: "phfts",
  is_null: "is", not_null: "not.is",
};

export interface SupabaseFilter {
  column?: string;
  field?: string;
  operator?: string;
  value?: any;
  or?: SupabaseFilter[];
}

/** Renders one filter as PostgREST's `operator.value` right-hand side. */
function filterValue(f: SupabaseFilter): string {
  const op = (f.operator || "eq").toLowerCase();
  const mapped = OPERATOR_MAP[op];
  if (!mapped) {
    throw new Error(
      `Unsupported filter operator '${f.operator}'. Supported: ${Object.keys(OPERATOR_MAP).join(", ")}.`,
    );
  }
  if (op === "is_null") return "is.null";
  if (op === "not_null") return "not.is.null";
  if (op === "in") {
    const list = Array.isArray(f.value) ? f.value : String(f.value ?? "").split(",");
    // PostgREST wants in.(a,b,c); values containing a comma must be quoted.
    const items = list.map((v) => {
      const s = String(v).trim();
      return /[,()"\s]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s;
    });
    return `in.(${items.join(",")})`;
  }
  return `${mapped}.${f.value ?? ""}`;
}

function filterColumn(f: SupabaseFilter, index: number): string {
  const col = f.column || f.field;
  if (!col) {
    throw new Error(
      `Filter at index ${index} is missing 'column'. Expected { column: "name", operator: "eq", value: "..." }.`,
    );
  }
  return col;
}

/**
 * Builds the PostgREST query for a filter list. Top-level filters are ANDed;
 * an `or` group becomes `or(a.eq.1,b.eq.2)`.
 *
 * The simple form is one query key per column (`?status=eq.active`), which is
 * readable and what PostgREST examples use. But that form cannot express two
 * conditions on the SAME column (a `created_at` range) — the query is built as
 * an object and the second would overwrite the first. Whenever a column
 * repeats, or an `or` group is present, everything collapses into a single
 * `and=(...)` instead, which has no such limit.
 */
export function buildFilterQuery(filters: SupabaseFilter[] | undefined): Record<string, string> {
  if (!Array.isArray(filters) || filters.length === 0) return {};

  const plain: { column: string; rendered: string }[] = [];
  const conditions: string[] = [];
  let hasOrGroup = false;

  filters.forEach((f, index) => {
    if (Array.isArray(f.or) && f.or.length > 0) {
      hasOrGroup = true;
      const parts = f.or.map((o, i) => `${filterColumn(o, i)}.${filterValue(o)}`);
      conditions.push(`or(${parts.join(",")})`);
      return;
    }
    const column = filterColumn(f, index);
    const rendered = filterValue(f);
    plain.push({ column, rendered });
    conditions.push(`${column}.${rendered}`);
  });

  const columns = plain.map((p) => p.column);
  const hasDuplicateColumn = new Set(columns).size !== columns.length;

  if (!hasOrGroup && !hasDuplicateColumn) {
    return Object.fromEntries(plain.map((p) => [p.column, p.rendered]));
  }
  return { and: `(${conditions.join(",")})` };
}

// ─── Helpers ─────────────────────────────────────────────────────

/** Accepts the project URL with or without a /rest/v1 suffix or trailing slash. */
export function normalizeHost(host: string): string {
  if (!host) throw new Error("Supabase credential is missing the project URL (host).");
  return String(host).trim().replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
}

const SUPABASE_SPEC: ConnectorSpec = {
  name: "Supabase",
  baseUrl: (creds) => `${normalizeHost(creds.host)}/rest/v1`,
  // PostgREST needs the key in BOTH apikey and Authorization; the connector's
  // auth scheme only sets one, so apikey is injected per-request below.
  auth: { type: "bearer", field: "serviceRole" },
  defaultHeaders: { "Content-Type": "application/json" },
  isError: (res) => {
    if (res.ok) return null;
    const b = res.body;
    const detail = b && typeof b === "object"
      ? [b.message, b.details, b.hint].filter(Boolean).join(" — ") || JSON.stringify(b)
      : b;
    const code = b?.code ? ` [${b.code}]` : "";
    return `Supabase API error (${res.status})${code}: ${detail}`;
  },
  mapResponse: (body, res) => (res.status === 204 || body === null ? { ok: true } : body),
};

function parseJson(value: any, field: string): any {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`'${field}' is not valid JSON.`);
  }
}

function compact<T extends Record<string, any>>(obj: T): Partial<T> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== "") out[k] = v;
  return out as Partial<T>;
}

// ─── Node Definition ─────────────────────────────────────────────

export const SupabaseNode = defineNode({
  type: "supabase",
  displayName: "Supabase",
  description: "Read and write rows in a Supabase project through the Data API, and call RPC functions.",
  icon: "https://static.dypai.es/icons/supabase.png?v=20260812",
  logo_url: "https://static.dypai.es/icons/supabase.png?v=20260812",
  color: "#3ECF8E",
  version: "1.0.0",
  category: "Data",
  callableByAgent: true,

  credentials: { type: "supabase", required: true },

  parameters: [
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Create Row", value: "row_create" },
        { name: "Get Row", value: "row_get" },
        { name: "Get Many Rows", value: "row_get_many" },
        { name: "Update Rows", value: "row_update" },
        { name: "Upsert Row", value: "row_upsert" },
        { name: "Delete Rows", value: "row_delete" },
        { name: "Call RPC Function", value: "rpc_call" },
      ],
      default: "row_get_many",
      required: true,
    },
    {
      name: "table",
      displayName: "Table",
      type: "string",
      required: true,
      typeOptions: { widget: "table_selector" },
      displayOptions: {
        show: {
          operation: ["row_create", "row_get", "row_get_many", "row_update", "row_upsert", "row_delete"],
        },
      },
    },
    {
      name: "schema",
      displayName: "Schema",
      type: "string",
      default: "public",
      required: false,
      description: "Postgres schema. Non-public schemas must be exposed in the Supabase API settings.",
    },

    // ── Write payload ────────────────────────────────────
    {
      name: "data",
      displayName: "Data",
      type: "json",
      required: true,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: 'Column-value object, or an array of objects for a bulk insert.',
      displayOptions: { show: { operation: ["row_create", "row_update", "row_upsert"] } },
    },
    {
      name: "on_conflict",
      displayName: "On Conflict",
      type: "string",
      required: false,
      description: "Comma-separated columns with a unique constraint used to detect the conflict.",
      displayOptions: { show: { operation: ["row_upsert"] } },
    },

    // ── Filtering ────────────────────────────────────────
    {
      name: "filters",
      displayName: "Filters",
      type: "filter_list",
      default: [],
      required: false,
      typeOptions: { widget: "filter_builder" },
      description: 'Conditions as { column, operator, value }. Same format as the DYPAI Database node.',
      displayOptions: { show: { operation: ["row_get", "row_get_many", "row_update", "row_delete"] } },
    },
    {
      name: "select",
      displayName: "Columns",
      type: "string",
      required: false,
      placeholder: "id,name,author(name)",
      description: "Comma-separated columns to return. Supports PostgREST embedded resources. Empty returns all.",
      displayOptions: { show: { operation: ["row_get", "row_get_many", "row_create", "row_update", "row_upsert"] } },
    },
    {
      name: "order_by",
      displayName: "Order By",
      type: "string",
      required: false,
      placeholder: "created_at",
      displayOptions: { show: { operation: ["row_get_many"] } },
    },
    {
      name: "order_direction",
      displayName: "Direction",
      type: "options",
      options: [
        { name: "Ascending", value: "asc" },
        { name: "Descending", value: "desc" },
      ],
      default: "asc",
      displayOptions: { show: { operation: ["row_get_many"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 50,
      displayOptions: { show: { operation: ["row_get_many"] } },
    },
    {
      name: "offset",
      displayName: "Offset",
      type: "number",
      default: 0,
      displayOptions: { show: { operation: ["row_get_many"] } },
    },

    // ── RPC ──────────────────────────────────────────────
    {
      name: "function_name",
      displayName: "Function",
      type: "string",
      required: true,
      description: "Name of the Postgres function to call.",
      displayOptions: { show: { operation: ["rpc_call"] } },
    },
    {
      name: "function_args",
      displayName: "Arguments",
      type: "json",
      required: false,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: "Object of named arguments for the function.",
      displayOptions: { show: { operation: ["rpc_call"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const i = ctx.input;
    const { operation } = i;
    const creds = ctx.credentials || {};
    const key = creds.serviceRole || creds.apiKey || creds.token || "";
    const schema = i.schema || "public";

    const call = async (method: string, path: string, body?: any, query?: Record<string, any>, prefer?: string) => {
      const headers: Record<string, string> = {
        // PostgREST authenticates on `apikey`; Authorization carries the role.
        apikey: key,
      };
      if (prefer) headers.Prefer = prefer;
      // Non-default schemas are selected per-request via the profile headers.
      if (schema && schema !== "public") {
        headers[["GET", "HEAD"].includes(method) ? "Accept-Profile" : "Content-Profile"] = schema;
      }
      return callConnector(
        SUPABASE_SPEC,
        { method, path, body, query, headers },
        { ...creds, serviceRole: key },
      );
    };

    const asArray = (v: any) => (Array.isArray(v) ? v : [v]);

    switch (operation) {
      case "row_create": {
        const data = parseJson(i.data, "data");
        const rows = await call(
          "POST",
          `/${i.table}`,
          data,
          compact({ select: i.select }),
          "return=representation",
        );
        const list = asArray(rows);
        // A single-object insert returns one row: hand it back unwrapped so
        // ${nodes.x.id} works the way authors expect.
        return Array.isArray(data) ? { rows: list, total: list.length } : list[0] ?? { ok: true };
      }

      case "row_get": {
        const rows = await call("GET", `/${i.table}`, undefined, {
          ...buildFilterQuery(i.filters),
          ...compact({ select: i.select }),
          limit: 1,
        });
        const list = asArray(rows);
        if (list.length === 0) throw new Error("No row matched the given filters.");
        return list[0];
      }

      case "row_get_many": {
        const query: Record<string, any> = {
          ...buildFilterQuery(i.filters),
          ...compact({ select: i.select }),
          limit: i.limit ?? 50,
        };
        if (i.offset) query.offset = i.offset;
        if (i.order_by) query.order = `${i.order_by}.${i.order_direction || "asc"}`;
        const rows = await call("GET", `/${i.table}`, undefined, query);
        const list = Array.isArray(rows) ? rows : [];
        return { rows: list, total: list.length };
      }

      case "row_update": {
        const rows = await call(
          "PATCH",
          `/${i.table}`,
          parseJson(i.data, "data"),
          { ...buildFilterQuery(i.filters), ...compact({ select: i.select }) },
          "return=representation",
        );
        const list = asArray(rows).filter(Boolean);
        return { rows: list, total: list.length };
      }

      case "row_upsert": {
        const data = parseJson(i.data, "data");
        const rows = await call(
          "POST",
          `/${i.table}`,
          data,
          compact({ select: i.select, on_conflict: i.on_conflict }),
          "return=representation,resolution=merge-duplicates",
        );
        const list = asArray(rows);
        return Array.isArray(data) ? { rows: list, total: list.length } : list[0] ?? { ok: true };
      }

      case "row_delete": {
        const rows = await call(
          "DELETE",
          `/${i.table}`,
          undefined,
          buildFilterQuery(i.filters),
          "return=representation",
        );
        const list = Array.isArray(rows) ? rows : [];
        return { rows: list, total: list.length, deleted: list.length };
      }

      case "rpc_call":
        return call("POST", `/rpc/${i.function_name}`, parseJson(i.function_args, "function_args") ?? {});

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  validate: (params) => {
    const issues: { error: "parameter_missing" | "invalid_parameter" | "invalid_operation"; detail: string }[] = [];

    // An unfiltered PATCH/DELETE rewrites or wipes the whole table. PostgREST
    // allows it; almost nobody means it.
    if (["row_update", "row_delete"].includes(params.operation)) {
      const f = params.filters;
      if (!Array.isArray(f) || f.length === 0) {
        issues.push({
          error: "parameter_missing",
          detail: `'${params.operation}' without filters would affect EVERY row in the table. Add at least one filter.`,
        });
      }
    }

    for (const [field, op] of [["data", ["row_create", "row_update", "row_upsert"]], ["function_args", ["rpc_call"]]] as const) {
      if ((op as readonly string[]).includes(params.operation) && typeof params[field] === "string" && params[field].trim()) {
        try {
          JSON.parse(params[field]);
        } catch {
          issues.push({ error: "invalid_parameter", detail: `'${field}' is not valid JSON.` });
        }
      }
    }

    if (Array.isArray(params.filters)) {
      params.filters.forEach((f: SupabaseFilter, idx: number) => {
        if (f?.or) return;
        if (!f?.column && !f?.field) {
          issues.push({ error: "invalid_parameter", detail: `Filter at index ${idx} is missing 'column'.` });
          return;
        }
        const op = (f.operator || "eq").toLowerCase();
        if (!OPERATOR_MAP[op]) {
          issues.push({
            error: "invalid_parameter",
            detail: `Filter at index ${idx} uses unsupported operator '${f.operator}'. Supported: ${Object.keys(OPERATOR_MAP).join(", ")}.`,
          });
        }
      });
    }

    return issues;
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("401") || msg.includes("403")) {
      return "Supabase rejected the key. Check the secret key and that the schema is exposed in the API settings.";
    }
    if (msg.includes("PGRST205") || msg.includes("PGRST202")) {
      return "Table or function not found in the Data API. Check the name and that its schema is exposed.";
    }
    if (msg.includes("PGRST204")) return "A column in 'data' does not exist in the table.";
    if (msg.includes("23505")) return "Unique constraint violation. Use Upsert with 'On Conflict' to overwrite instead.";
    if (msg.includes("23503")) return "Foreign key violation — the referenced row does not exist.";
    return msg;
  },

  getSafeLogContext: ({ input }) => ({
    operation: input.operation,
    table: input.table,
    schema: input.schema || "public",
    filter_count: Array.isArray(input.filters) ? input.filters.length : 0,
  }),
});
