import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";
import {
  buildGraphSpec,
  getGraphAccessToken,
  graphApi,
  graphPrincipalPath,
  GRAPH_AUTH_URL,
  GRAPH_TOKEN_URL,
  GRAPH_BASE_SCOPES,
} from "../_shared/microsoft-graph";

const SCOPES = [...GRAPH_BASE_SCOPES, "Files.ReadWrite", "Files.ReadWrite.All"];

// ─── Credentials ─────────────────────────────────────────────────

export const MicrosoftExcelCredentials = defineCredentials({
  name: "microsoft_excel",
  display_name: "Microsoft Excel",
  description: "Connect a Microsoft 365 account to read and write Excel workbooks on OneDrive.",
  icon: "lucide:table",
  logo_url: "https://static.dypai.es/icons/microsoft-excel.png?v=20260812",
  auth_method: "oauth2",
  oauth2_config: {
    client_mode: "platform",
    auth_url: GRAPH_AUTH_URL,
    token_url: GRAPH_TOKEN_URL,
    scopes: SCOPES,
    auth_query_params: { response_mode: "query", prompt: "consent" },
  },
  schema_json: {
    properties: [
      {
        name: "userPrincipalName",
        displayName: "Drive Owner",
        type: "string",
        required: false,
        description: "Optional. Act on another user's OneDrive instead of the signed-in user's.",
        placeholder: "usuario@empresa.com",
      },
    ],
  },
});

// ─── Range helpers ───────────────────────────────────────────────

const EXCEL_SPEC = buildGraphSpec("Microsoft Excel");

/** 1 → "A", 26 → "Z", 27 → "AA". */
export function columnLetter(index: number): string {
  if (index < 1) throw new Error(`Column index must be 1 or greater, got ${index}.`);
  let n = index;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/**
 * Splits a Graph range address into its parts.
 * "Hoja1!A1:D10" → { sheet: "Hoja1", endRow: 10, endColumn: 4 }
 * A single-cell address ("Hoja1!A1") is treated as start === end.
 */
export function parseRangeAddress(address: string): { sheet: string; endRow: number; endColumn: number } {
  if (!address) throw new Error("Empty range address.");
  const [sheetPart, rangePart] = address.includes("!") ? address.split("!") : ["", address];
  const end = (rangePart.includes(":") ? rangePart.split(":")[1] : rangePart).replace(/\$/g, "");
  const m = end.match(/^([A-Z]+)(\d+)$/i);
  if (!m) throw new Error(`Cannot parse range address: ${address}`);

  const letters = m[1].toUpperCase();
  let col = 0;
  for (const ch of letters) col = col * 26 + (ch.charCodeAt(0) - 64);

  return { sheet: sheetPart.replace(/^'|'$/g, ""), endRow: Number(m[2]), endColumn: col };
}

/** True when usedRange reports the sheet as empty (a single blank cell). */
export function isEmptyUsedRange(used: any): boolean {
  const values = used?.values;
  if (!Array.isArray(values) || values.length === 0) return true;
  return values.length === 1 && values[0].every((v: any) => v === "" || v === null || v === undefined);
}

/**
 * Turns the rows the author supplied into a values matrix.
 * Arrays of arrays pass through; arrays of objects are aligned to `headers` so
 * columns land in the right place regardless of key order, and unknown keys are
 * dropped rather than silently shifting every later column.
 */
export function rowsToMatrix(rows: any[], headers: string[]): any[][] {
  return rows.map((row) => {
    if (Array.isArray(row)) return row;
    if (row && typeof row === "object") {
      if (headers.length === 0) return Object.values(row);
      return headers.map((h) => (row[h] === undefined ? "" : row[h]));
    }
    return [row];
  });
}

/** usedRange values → array of objects keyed by the header row. */
export function valuesToObjects(values: any[][]): Record<string, any>[] {
  if (!Array.isArray(values) || values.length < 2) return [];
  const headers = values[0].map((h: any) => String(h));
  return values.slice(1).map((row) => {
    const obj: Record<string, any> = {};
    headers.forEach((h, idx) => { obj[h] = row[idx]; });
    return obj;
  });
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

// ─── Node Definition ─────────────────────────────────────────────

export const MicrosoftExcelNode = defineNode({
  type: "microsoft_excel",
  displayName: "Microsoft Excel",
  description: "Read and write Excel workbooks, worksheets and tables on OneDrive via Microsoft Graph.",
  icon: "https://static.dypai.es/icons/microsoft-excel.png?v=20260812",
  logo_url: "https://static.dypai.es/icons/microsoft-excel.png?v=20260812",
  color: "#217346",
  version: "1.0.0",
  category: "Data",
  callableByAgent: true,

  credentials: { type: "microsoft_excel", required: true },

  parameters: [
    {
      name: "resource",
      displayName: "Resource",
      type: "options",
      options: [
        { name: "Worksheet", value: "worksheet" },
        { name: "Table", value: "table" },
        { name: "Workbook", value: "workbook" },
      ],
      default: "worksheet",
      required: true,
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Read Rows", value: "worksheet_read_rows" },
        { name: "Append Rows", value: "worksheet_append" },
        { name: "Update Range", value: "worksheet_update_range" },
        { name: "Get Many", value: "worksheet_get_many" },
        { name: "Create", value: "worksheet_create" },
        { name: "Clear", value: "worksheet_clear" },
        { name: "Delete", value: "worksheet_delete" },
      ],
      default: "worksheet_read_rows",
      required: true,
      displayOptions: { show: { resource: ["worksheet"] } },
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Get Rows", value: "table_get_rows" },
        { name: "Add Rows", value: "table_add_rows" },
        { name: "Get Columns", value: "table_get_columns" },
        { name: "Get Many", value: "table_get_many" },
        { name: "Delete", value: "table_delete" },
      ],
      default: "table_get_rows",
      required: true,
      displayOptions: { show: { resource: ["table"] } },
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Get Many", value: "workbook_get_many" },
        { name: "Delete", value: "workbook_delete" },
      ],
      default: "workbook_get_many",
      required: true,
      displayOptions: { show: { resource: ["workbook"] } },
    },

    {
      name: "workbook_id",
      displayName: "Workbook",
      type: "string",
      required: true,
      description: "OneDrive item ID of the .xlsx file. Find it with resource=Workbook, operation=Get Many.",
      displayOptions: {
        show: {
          operation: [
            "worksheet_read_rows", "worksheet_append", "worksheet_update_range",
            "worksheet_get_many", "worksheet_create", "worksheet_clear", "worksheet_delete",
            "table_get_rows", "table_add_rows", "table_get_columns", "table_get_many", "table_delete",
            "workbook_delete",
          ],
        },
      },
    },
    {
      name: "worksheet_id",
      displayName: "Worksheet",
      type: "string",
      required: true,
      description: "Worksheet name or ID.",
      displayOptions: {
        show: {
          operation: [
            "worksheet_read_rows", "worksheet_append", "worksheet_update_range",
            "worksheet_clear", "worksheet_delete",
            "table_get_rows", "table_add_rows", "table_get_columns", "table_delete",
          ],
        },
      },
    },
    {
      name: "table_id",
      displayName: "Table",
      type: "string",
      required: true,
      description: "Table name or ID.",
      displayOptions: { show: { operation: ["table_get_rows", "table_add_rows", "table_get_columns", "table_delete"] } },
    },

    // ── Data ─────────────────────────────────────────────
    {
      name: "data",
      displayName: "Rows",
      type: "json",
      required: true,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: 'Array of objects keyed by column header, or an array of arrays of raw cell values.',
      displayOptions: { show: { operation: ["worksheet_append", "table_add_rows"] } },
    },
    {
      name: "range",
      displayName: "Range",
      type: "string",
      required: true,
      placeholder: "A1:C3",
      description: "Range address without the sheet name.",
      displayOptions: { show: { operation: ["worksheet_update_range"] } },
    },
    {
      name: "values",
      displayName: "Values",
      type: "json",
      required: true,
      skipValidation: true,
      typeOptions: { widget: "json_editor" },
      description: 'Array of arrays matching the range shape, e.g. [["a","b"],["c","d"]].',
      displayOptions: { show: { operation: ["worksheet_update_range"] } },
    },
    {
      name: "output_format",
      displayName: "Output",
      type: "options",
      options: [
        { name: "Objects (header row as keys)", value: "objects" },
        { name: "Raw Values (array of arrays)", value: "raw" },
      ],
      default: "objects",
      displayOptions: { show: { operation: ["worksheet_read_rows"] } },
    },
    {
      name: "worksheet_name",
      displayName: "Name",
      type: "string",
      required: false,
      description: "Name for the new worksheet. Empty lets Excel choose one.",
      displayOptions: { show: { operation: ["worksheet_create"] } },
    },
    {
      name: "clear_apply_to",
      displayName: "Clear",
      type: "options",
      options: [
        { name: "Contents", value: "Contents" },
        { name: "Formats", value: "Formats" },
        { name: "All", value: "All" },
      ],
      default: "Contents",
      displayOptions: { show: { operation: ["worksheet_clear"] } },
    },
    {
      name: "limit",
      displayName: "Limit",
      type: "number",
      default: 100,
      displayOptions: { show: { operation: ["table_get_rows", "workbook_get_many"] } },
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const i = ctx.input;
    const { operation, limit } = i;
    const token = getGraphAccessToken(ctx.credentials);
    const base = graphPrincipalPath(ctx.credentials);

    const api = (method: string, path: string, body?: any, query?: Record<string, any>) =>
      graphApi(EXCEL_SPEC, token, method, `${base}${path}`, body, query);

    const wb = () => `/drive/items/${encodeURIComponent(i.workbook_id)}/workbook`;
    const ws = () => `${wb()}/worksheets/${encodeURIComponent(i.worksheet_id)}`;

    switch (operation) {
      // ── Workbook ─────────────────────────────────────────
      case "workbook_get_many": {
        // Graph has no "list workbooks"; searching the drive for .xlsx is the
        // documented way to find them.
        const res = await api("GET", "/drive/root/search(q='.xlsx')", undefined, { $top: limit ?? 100 });
        const items = Array.isArray(res.value) ? res.value : [];
        return { workbooks: items, total: items.length };
      }

      case "workbook_delete":
        await api("DELETE", `/drive/items/${encodeURIComponent(i.workbook_id)}`);
        return { ok: true, id: i.workbook_id };

      // ── Worksheet ────────────────────────────────────────
      case "worksheet_get_many": {
        const res = await api("GET", `${wb()}/worksheets`);
        const items = Array.isArray(res.value) ? res.value : [];
        return { worksheets: items, total: items.length };
      }

      case "worksheet_create":
        return api("POST", `${wb()}/worksheets/add`, i.worksheet_name ? { name: i.worksheet_name } : {});

      case "worksheet_delete":
        await api("DELETE", ws());
        return { ok: true, id: i.worksheet_id };

      case "worksheet_read_rows": {
        const used = await api("GET", `${ws()}/usedRange`, undefined, { $select: "address,values,rowCount" });
        const values = Array.isArray(used.values) ? used.values : [];
        if (i.output_format === "raw") {
          return { values, address: used.address, total: values.length };
        }
        const rows = valuesToObjects(values);
        return { rows, total: rows.length, address: used.address };
      }

      case "worksheet_append": {
        const rows = parseJson(i.data, "data");
        if (!Array.isArray(rows) || rows.length === 0) {
          throw new Error("'data' must be a non-empty array of rows.");
        }

        const used = await api("GET", `${ws()}/usedRange`, undefined, { $select: "address,values" });
        const empty = isEmptyUsedRange(used);
        const { sheet, endRow, endColumn } = parseRangeAddress(used.address);
        const headers: string[] = empty ? [] : (used.values?.[0] ?? []).map((h: any) => String(h));

        const matrix = rowsToMatrix(rows, headers);
        const width = Math.max(endColumn, ...matrix.map((r) => r.length));
        // Every row must be the same width or Graph rejects the PATCH.
        const padded = matrix.map((r) => {
          const copy = [...r];
          while (copy.length < width) copy.push("");
          return copy;
        });

        const startRow = empty ? 1 : endRow + 1;
        const finalRow = startRow + padded.length - 1;
        const sheetPrefix = sheet ? `${sheet}!` : "";
        const address = `${sheetPrefix}A${startRow}:${columnLetter(width)}${finalRow}`;

        const res = await api("PATCH", `${ws()}/range(address='${address}')`, { values: padded });
        return { ok: true, address: res.address ?? address, rows_appended: padded.length };
      }

      case "worksheet_update_range": {
        const values = parseJson(i.values, "values");
        if (!Array.isArray(values)) throw new Error("'values' must be an array of arrays.");
        return api("PATCH", `${ws()}/range(address='${i.range}')`, { values });
      }

      case "worksheet_clear":
        await api("POST", `${ws()}/range/clear`, { applyTo: i.clear_apply_to || "Contents" });
        return { ok: true, id: i.worksheet_id, applied: i.clear_apply_to || "Contents" };

      // ── Table ────────────────────────────────────────────
      case "table_get_many": {
        const res = await api("GET", `${wb()}/tables`);
        const items = Array.isArray(res.value) ? res.value : [];
        return { tables: items, total: items.length };
      }

      case "table_get_rows": {
        const res = await api("GET", `${ws()}/tables/${encodeURIComponent(i.table_id)}/rows`, undefined, {
          $top: limit ?? 100,
        });
        const items = Array.isArray(res.value) ? res.value : [];
        return { rows: items, total: items.length };
      }

      case "table_add_rows": {
        const rows = parseJson(i.data, "data");
        if (!Array.isArray(rows) || rows.length === 0) {
          throw new Error("'data' must be a non-empty array of rows.");
        }
        // Objects need the table's own column order, not the sheet's.
        let headers: string[] = [];
        if (rows.some((r: any) => r && !Array.isArray(r) && typeof r === "object")) {
          const cols = await api("GET", `${ws()}/tables/${encodeURIComponent(i.table_id)}/columns`, undefined, {
            $select: "name",
          });
          headers = (Array.isArray(cols.value) ? cols.value : []).map((c: any) => String(c.name));
        }
        const res = await api("POST", `${ws()}/tables/${encodeURIComponent(i.table_id)}/rows/add`, {
          values: rowsToMatrix(rows, headers),
        });
        return { ok: true, index: res.index, rows_added: rows.length };
      }

      case "table_get_columns": {
        const res = await api("GET", `${ws()}/tables/${encodeURIComponent(i.table_id)}/columns`);
        const items = Array.isArray(res.value) ? res.value : [];
        return { columns: items, total: items.length };
      }

      case "table_delete":
        await api("DELETE", `${ws()}/tables/${encodeURIComponent(i.table_id)}`);
        return { ok: true, id: i.table_id };

      default:
        throw new Error(`Unknown operation: ${operation}`);
    }
  },

  validate: (params) => {
    const issues: { error: "parameter_missing" | "invalid_parameter" | "invalid_operation"; detail: string }[] = [];

    for (const [field, ops] of [["data", ["worksheet_append", "table_add_rows"]], ["values", ["worksheet_update_range"]]] as const) {
      if (!(ops as readonly string[]).includes(params.operation)) continue;
      const raw = params[field];
      if (typeof raw !== "string" || !raw.trim()) continue;
      try {
        if (!Array.isArray(JSON.parse(raw))) {
          issues.push({ error: "invalid_parameter", detail: `'${field}' must be a JSON array.` });
        }
      } catch {
        issues.push({ error: "invalid_parameter", detail: `'${field}' is not valid JSON.` });
      }
    }

    if (params.operation === "worksheet_update_range" && typeof params.range === "string" && params.range.includes("!")) {
      issues.push({
        error: "invalid_parameter",
        detail: "'range' must not include the sheet name — the worksheet is already selected above (use A1:C3).",
      });
    }

    return issues;
  },

  normalizeError: (args) => {
    const msg = args.error.message;
    if (msg.includes("InvalidAuthenticationToken") || msg.includes("(401)")) {
      return "Microsoft rejected the token. Reconnect your Microsoft account.";
    }
    if (msg.includes("(403)")) return "Missing permissions. Check that the Files.ReadWrite scope is granted.";
    if (msg.includes("ItemNotFound") || msg.includes("(404)")) {
      return "Workbook, worksheet or table not found. Check the IDs.";
    }
    if (msg.includes("InvalidArgument") && msg.includes("range")) {
      return "The range does not match the shape of the values you sent.";
    }
    if (msg.includes("(429)")) return "Microsoft Graph throttled the request. Retry in a moment.";
    return msg;
  },

  getSafeLogContext: ({ input }) => ({
    resource: input.resource,
    operation: input.operation,
    has_workbook_id: Boolean(input.workbook_id),
    worksheet_id: input.worksheet_id,
  }),
});
