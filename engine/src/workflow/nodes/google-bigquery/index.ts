import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import { getGoogleAccessToken, googleApiErrorMessage } from "../_shared/google-auth";
import { callConnector, type ConnectorSpec } from "../../connector-runtime";

const SCOPES = ["https://www.googleapis.com/auth/bigquery"];

export const GoogleBigQueryCredentials = defineCredentials({
  name: "google_bigquery",
  display_name: "Google BigQuery",
  description: "Connect a Google Cloud account to run BigQuery queries and load rows.",
  icon: "lucide:database",
  logo_url: "https://static.dypai.es/icons/google-bigquery.svg?v=20260812",
  auth_method: "both",
  oauth2_config: {
    client_mode: "platform",
    auth_url: "https://accounts.google.com/o/oauth2/v2/auth",
    token_url: "https://oauth2.googleapis.com/token",
    scopes: SCOPES,
    auth_query_params: { access_type: "offline", prompt: "consent" },
  },
  schema_json: {
    properties: [
      { name: "auth_type", displayName: "Auth Type", type: "string", required: true, description: "oauth2 or service_account. Service accounts are the usual choice for BigQuery." },
      { name: "service_account_json", displayName: "Service Account JSON", type: "string", required: false, description: "Full service account JSON. Only for auth_type=service_account." },
      { name: "project_id", displayName: "Default Project ID", type: "string", required: false, description: "Used when a step does not specify one." },
    ],
  },
});

const BQ_SPEC: ConnectorSpec = {
  name: "Google BigQuery",
  baseUrl: "https://bigquery.googleapis.com/bigquery/v2",
  auth: { type: "bearer", field: "token" },
  defaultHeaders: { "Content-Type": "application/json" },
  isError: (res) => (res.ok ? null : googleApiErrorMessage("Google BigQuery", res.status, res.body)),
  mapResponse: (body, res) => (res.status === 204 || body === null ? { ok: true } : body),
};

/**
 * BigQuery returns rows as { f: [{ v: value }, …] } positional arrays plus a
 * separate schema. Zipping them into plain objects is what makes the result
 * usable with ${nodes.x.column} downstream.
 *
 * Scalars arrive as strings regardless of type, so numeric and boolean columns
 * are coerced back using the schema's declared type.
 */
export function bigQueryRowsToObjects(schema: any, rows: any[] | undefined): Record<string, any>[] {
  const fields = schema?.fields ?? [];
  if (!Array.isArray(rows)) return [];

  const coerce = (field: any, raw: any): any => {
    if (raw === null || raw === undefined) return null;
    if (field?.mode === "REPEATED" && Array.isArray(raw)) {
      return raw.map((entry: any) => coerce({ ...field, mode: null }, entry?.v));
    }
    switch (String(field?.type || "").toUpperCase()) {
      case "INTEGER":
      case "INT64":
      case "FLOAT":
      case "FLOAT64":
      case "NUMERIC":
      case "BIGNUMERIC": {
        const n = Number(raw);
        return Number.isNaN(n) ? raw : n;
      }
      case "BOOLEAN":
      case "BOOL":
        return raw === "true" || raw === true;
      case "RECORD":
      case "STRUCT":
        return raw?.f ? zip(field.fields, raw.f) : raw;
      default:
        return raw;
    }
  };

  const zip = (flds: any[], cells: any[]): Record<string, any> => {
    const obj: Record<string, any> = {};
    (flds ?? []).forEach((field: any, idx: number) => {
      obj[field.name] = coerce(field, cells?.[idx]?.v);
    });
    return obj;
  };

  return rows.map((row) => zip(fields, row?.f ?? []));
}

function parseJson(value: any, field: string): any {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`'${field}' is not valid JSON.`);
  }
}

export const GoogleBigQueryNode = defineNode({
  type: "google_bigquery",
  displayName: "Google BigQuery",
  description: "Run SQL queries against BigQuery and stream rows into tables.",
  icon: "https://static.dypai.es/icons/google-bigquery.svg?v=20260812",
  logo_url: "https://static.dypai.es/icons/google-bigquery.svg?v=20260812",
  color: "#4285F4",
  version: "1.0.0",
  category: "Data",
  callableByAgent: true,

  credentials: { type: "google_bigquery", required: true },

  parameters: [
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Run Query", value: "query" },
        { name: "Insert Rows", value: "insert_rows" },
        { name: "List Datasets", value: "dataset_get_many" },
        { name: "List Tables", value: "table_get_many" },
        { name: "Get Table Schema", value: "table_get" },
      ],
      default: "query",
      required: true,
    },
    {
      name: "project_id",
      displayName: "Project ID",
      type: "string",
      required: false,
      description: "Defaults to the project on the credential.",
    },
    {
      name: "query",
      displayName: "SQL",
      type: "string",
      required: true,
      renderMode: "raw",
      typeOptions: { widget: "code_editor", language: "sql", rows: 8 },
      description: "Standard SQL. Use @name placeholders together with Query Parameters.",
      displayOptions: { show: { operation: ["query"] } },
    },
    {
      name: "query_parameters",
      displayName: "Query Parameters",
      type: "json",
      required: false,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: 'Named values for @placeholders, e.g. {"country":"ES","min":10}.',
      displayOptions: { show: { operation: ["query"] } },
    },
    {
      name: "dataset_id",
      displayName: "Dataset",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["insert_rows", "table_get_many", "table_get"] } },
    },
    {
      name: "table_id",
      displayName: "Table",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["insert_rows", "table_get"] } },
    },
    {
      name: "rows",
      displayName: "Rows",
      type: "json",
      required: true,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: "Array of objects keyed by column name.",
      displayOptions: { show: { operation: ["insert_rows"] } },
    },
    {
      name: "location",
      displayName: "Location",
      type: "string",
      required: false,
      placeholder: "EU",
      description: "Dataset location. Required when the dataset is not in the US multi-region.",
      displayOptions: { show: { operation: ["query"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 1000,
      displayOptions: { show: { operation: ["query", "dataset_get_many", "table_get_many"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const i = ctx.input;
    const { operation, limit } = i;
    const token = await getGoogleAccessToken(ctx.credentials, SCOPES);
    const project = i.project_id || ctx.credentials.project_id;
    if (!project) {
      throw new Error("A BigQuery project ID is required — set it on the step or on the credential.");
    }

    const api = (method: string, path: string, body?: any, query?: Record<string, any>) =>
      callConnector(BQ_SPEC, { method, path, body, query }, { token });

    switch (operation) {
      case "query": {
        const named = parseJson(i.query_parameters, "query_parameters");
        const body: any = {
          query: i.query,
          useLegacySql: false,
          maxResults: limit ?? 1000,
          // Long enough that most interactive queries finish in this one call.
          timeoutMs: 30_000,
        };
        if (i.location) body.location = i.location;
        if (named && typeof named === "object") {
          body.parameterMode = "NAMED";
          body.queryParameters = Object.entries(named).map(([name, value]) => ({
            name,
            parameterType: {
              type: typeof value === "number"
                ? (Number.isInteger(value) ? "INT64" : "FLOAT64")
                : typeof value === "boolean" ? "BOOL" : "STRING",
            },
            parameterValue: { value: String(value) },
          }));
        }

        let res = await api("POST", `/projects/${encodeURIComponent(project)}/queries`, body);

        // Slow queries return jobComplete=false; fetch the results by job ID.
        if (res.jobComplete === false && res.jobReference?.jobId) {
          res = await api(
            "GET",
            `/projects/${encodeURIComponent(project)}/queries/${encodeURIComponent(res.jobReference.jobId)}`,
            undefined,
            { maxResults: limit ?? 1000, timeoutMs: 30_000, ...(i.location ? { location: i.location } : {}) },
          );
        }
        if (res.jobComplete === false) {
          throw new Error(`Query still running after the timeout. Job ID: ${res.jobReference?.jobId ?? "unknown"}.`);
        }

        const rows = bigQueryRowsToObjects(res.schema, res.rows);
        return {
          rows,
          total: rows.length,
          total_rows: Number(res.totalRows ?? rows.length),
          bytes_processed: Number(res.totalBytesProcessed ?? 0),
          job_id: res.jobReference?.jobId,
          cache_hit: res.cacheHit === true,
        };
      }

      case "insert_rows": {
        const parsed = parseJson(i.rows, "rows");
        if (!Array.isArray(parsed) || parsed.length === 0) {
          throw new Error("'rows' must be a non-empty array of objects.");
        }
        const res = await api(
          "POST",
          `/projects/${encodeURIComponent(project)}/datasets/${encodeURIComponent(i.dataset_id)}/tables/${encodeURIComponent(i.table_id)}/insertAll`,
          { rows: parsed.map((json: any) => ({ json })) },
        );
        // insertAll answers HTTP 200 even when individual rows fail.
        if (Array.isArray(res.insertErrors) && res.insertErrors.length > 0) {
          const first = res.insertErrors[0];
          throw new Error(
            `BigQuery rejected ${res.insertErrors.length} of ${parsed.length} rows. First error at index ${first.index}: ${first.errors?.[0]?.message ?? "unknown"}`,
          );
        }
        return { ok: true, rows_inserted: parsed.length };
      }

      case "dataset_get_many": {
        const res = await api("GET", `/projects/${encodeURIComponent(project)}/datasets`, undefined, {
          maxResults: limit ?? 1000,
        });
        const items = Array.isArray(res.datasets) ? res.datasets : [];
        return { datasets: items, total: items.length };
      }

      case "table_get_many": {
        const res = await api(
          "GET",
          `/projects/${encodeURIComponent(project)}/datasets/${encodeURIComponent(i.dataset_id)}/tables`,
          undefined,
          { maxResults: limit ?? 1000 },
        );
        const items = Array.isArray(res.tables) ? res.tables : [];
        return { tables: items, total: items.length };
      }

      case "table_get":
        return api(
          "GET",
          `/projects/${encodeURIComponent(project)}/datasets/${encodeURIComponent(i.dataset_id)}/tables/${encodeURIComponent(i.table_id)}`,
        );

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  validate: (params) => {
    const issues: { error: "parameter_missing" | "invalid_parameter" | "invalid_operation"; detail: string }[] = [];

    for (const [field, ops] of [["rows", ["insert_rows"]], ["query_parameters", ["query"]]] as const) {
      if (!(ops as readonly string[]).includes(params.operation)) continue;
      const raw = params[field];
      if (typeof raw !== "string" || !raw.trim()) continue;
      try {
        JSON.parse(raw);
      } catch {
        issues.push({ error: "invalid_parameter", detail: `'${field}' is not valid JSON.` });
      }
    }

    if (params.operation === "query" && typeof params.query === "string" && params.query.includes("${")) {
      issues.push({
        error: "invalid_parameter",
        detail: "Use @name query parameters instead of interpolating values into BigQuery SQL.",
      });
    }

    return issues;
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("401")) return "BigQuery rejected the token. Reconnect the account or check the service account JSON.";
    if (msg.includes("403")) return "Missing permissions. The account needs BigQuery Job User and Data Viewer/Editor on the dataset.";
    if (msg.includes("404")) return "Project, dataset or table not found. Check the IDs.";
    if (msg.includes("notFound") && msg.includes("location")) {
      return "Dataset not found in the default location. Set the Location field (e.g. EU).";
    }
    return msg;
  },

  getSafeLogContext: ({ input }) => ({
    operation: input.operation,
    dataset: input.dataset_id,
    table: input.table_id,
  }),
});
