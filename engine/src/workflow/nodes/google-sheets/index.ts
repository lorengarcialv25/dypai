import { defineNode, defineCredentials } from "../types";
import type { NodeExecutionContext } from "../types";

// ─── Credentials ─────────────────────────────────────────────────

export const GoogleSheetsCredentials = defineCredentials({
  name: "google_sheets",
  display_name: "Google Sheets",
  description: "Connect your Google account to read and write spreadsheets.",
  icon: "https://static.dypai.es/icons/google-sheets.svg?v=20260812",
  logo_url: "https://static.dypai.es/icons/google-sheets.svg?v=20260812",
  auth_method: "both",
  oauth2_config: {
    client_mode: "platform",
    auth_url: "https://accounts.google.com/o/oauth2/v2/auth",
    token_url: "https://oauth2.googleapis.com/token",
    scopes: [
      "https://www.googleapis.com/auth/spreadsheets",
      "https://www.googleapis.com/auth/drive.file",
    ],
    auth_query_params: {
      access_type: "offline",
      prompt: "consent",
    },
  },
  schema_json: {
    // Only shows fields for the manual (Service Account) flow.
    // OAuth2 fields (access_token, refresh_token, etc.) are auto-filled
    // by the OAuth flow and stored in the encrypted credential blob.
    properties: [
      {
        name: "auth_type",
        displayName: "Auth Type",
        type: "string",
        required: true,
        description: "oauth2 or service_account",
      },
      {
        name: "service_account_json",
        displayName: "Service Account JSON",
        type: "string",
        required: false,
        description: "Full service account JSON key (for service_account auth type).",
      },
    ],
  },
});

// ─── Helpers ─────────────────────────────────────────────────────

const BASE_URL = "https://sheets.googleapis.com/v4/spreadsheets";

async function getAccessToken(credentials: Record<string, any>): Promise<string> {
  if (credentials.auth_type === "oauth2" || credentials.access_token) {
    if (!credentials.access_token) throw new Error("OAuth2 access token is required. Please reconnect your Google account.");
    return credentials.access_token;
  }

  // Service account JWT → access token
  const saJson = typeof credentials.service_account_json === "string"
    ? JSON.parse(credentials.service_account_json)
    : credentials.service_account_json;

  if (!saJson?.client_email || !saJson?.private_key) {
    throw new Error("Service account JSON must contain client_email and private_key.");
  }

  const now = Math.floor(Date.now() / 1000);
  const header = btoa(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = btoa(JSON.stringify({
    iss: saJson.client_email,
    scope: "https://www.googleapis.com/auth/spreadsheets",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  }));

  // Sign JWT with RS256 using Web Crypto
  const pemContent = saJson.private_key
    .replace("-----BEGIN PRIVATE KEY-----", "")
    .replace("-----END PRIVATE KEY-----", "")
    .replace(/\s/g, "");

  const binaryKey = Uint8Array.from(atob(pemContent), (c) => c.charCodeAt(0));
  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    binaryKey,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signInput = new TextEncoder().encode(`${header}.${payload}`);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", cryptoKey, signInput);
  const sig = btoa(String.fromCharCode(...new Uint8Array(signature)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

  const jwt = `${header}.${payload}.${sig}`;

  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`,
  });

  const tokenData = (await tokenResponse.json()) as any;
  if (!tokenResponse.ok) throw new Error(`Google auth error: ${tokenData.error_description || tokenData.error}`);
  return tokenData.access_token;
}

async function sheetsApi(
  token: string,
  path: string,
  method: string = "GET",
  body?: any
): Promise<any> {
  const response = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const data = (await response.json()) as any;
  if (!response.ok) {
    throw new Error(`Google Sheets API error (${response.status}): ${data.error?.message || JSON.stringify(data)}`);
  }
  return data;
}

// ─── Node Definition ─────────────────────────────────────────────

export const GoogleSheetsNode = defineNode({
  type: "google_sheets",
  displayName: "Google Sheets",
  description: "Read, write, and manage Google Sheets spreadsheets.",
  icon: "https://static.dypai.es/icons/google-sheets.svg?v=20260812",
  logo_url: "https://static.dypai.es/icons/google-sheets.svg?v=20260812",
  color: "#0F9D58",
  version: "0.0.1",
  category: "Data",

  parameters: [
    {
      name: "credential_id",
      displayName: "Google Sheets Credentials",
      type: "credentialsSelect",
      credentialType: "google_sheets",
      required: true,
      visibility: "user",
    },
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      required: true,
      default: "read_rows",
      options: [
        { name: "Read Rows", value: "read_rows", description: "Read rows from a sheet." },
        { name: "Append Rows", value: "append_rows", description: "Add rows at the end of a sheet." },
        { name: "Update Rows", value: "update_rows", description: "Update existing rows in a range." },
        { name: "Clear", value: "clear", description: "Clear cell values in a range." },
        { name: "Get Spreadsheet Info", value: "get_info", description: "Get spreadsheet metadata and sheet list." },
        { name: "Create Sheet", value: "create_sheet", description: "Create a new sheet/tab." },
        { name: "Delete Sheet", value: "delete_sheet", description: "Delete a sheet/tab." },
      ],
      visibility: "both",
    },

    // ── Common ──
    {
      name: "spreadsheet_id",
      displayName: "Spreadsheet ID",
      type: "string",
      required: true,
      placeholder: "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgVE2upms",
      description: "ID from the spreadsheet URL.",
      visibility: "both",
    },
    {
      name: "sheet_name",
      displayName: "Sheet Name",
      type: "string",
      default: "Sheet1",
      description: "Name of the sheet/tab.",
      displayOptions: { show: { operation: ["read_rows", "append_rows", "update_rows", "clear"] } },
      visibility: "both",
    },

    // ── Range ──
    {
      name: "range",
      displayName: "Range",
      type: "string",
      placeholder: "A1:Z1000",
      description: "A1 notation range. Leave empty to read all data.",
      displayOptions: { show: { operation: ["read_rows", "update_rows", "clear"] } },
      visibility: "both",
    },

    // ── Read options ──
    {
      name: "header_row",
      displayName: "First Row is Header",
      type: "boolean",
      default: true,
      description: "Use first row as property names for the output objects.",
      displayOptions: { show: { operation: ["read_rows"] } },
      visibility: "both",
    },
    {
      name: "value_render",
      displayName: "Value Format",
      type: "options",
      default: "FORMATTED_VALUE",
      options: [
        { name: "Formatted", value: "FORMATTED_VALUE", description: "As displayed in Sheets." },
        { name: "Unformatted", value: "UNFORMATTED_VALUE", description: "Raw values." },
        { name: "Formulas", value: "FORMULA", description: "Show formulas instead of computed values." },
      ],
      displayOptions: { show: { operation: ["read_rows"] } },
      visibility: "both",
    },

    // ── Write data ──
    {
      name: "rows",
      displayName: "Rows",
      type: "json",
      typeOptions: { widget: "json_editor" },
      required: true,
      description: "Array of objects (keys = column headers) or array of arrays.",
      displayOptions: { show: { operation: ["append_rows", "update_rows"] } },
      visibility: "both",
    },
    {
      name: "value_input",
      displayName: "Input Format",
      type: "options",
      default: "USER_ENTERED",
      options: [
        { name: "User Entered", value: "USER_ENTERED", description: "Parse as if typed by user (dates, formulas)." },
        { name: "Raw", value: "RAW", description: "Store exactly as provided." },
      ],
      displayOptions: { show: { operation: ["append_rows", "update_rows"] } },
      visibility: "both",
    },

    // ── Create/Delete sheet ──
    {
      name: "new_sheet_title",
      displayName: "New Sheet Name",
      type: "string",
      required: true,
      displayOptions: { show: { operation: ["create_sheet"] } },
      visibility: "both",
    },
    {
      name: "delete_sheet_id",
      displayName: "Sheet ID",
      type: "number",
      required: true,
      description: "Numeric sheet ID (from Get Spreadsheet Info).",
      displayOptions: { show: { operation: ["delete_sheet"] } },
      visibility: "both",
    },
  ],

  credentials: { type: "google_sheets", required: true },

  run: async (ctx: NodeExecutionContext) => {
    const { operation, credential_id, spreadsheet_id, ...params } = ctx.input;
    if (!spreadsheet_id) throw new Error("Spreadsheet ID is required.");

    const token = await getAccessToken(ctx.credentials || {});
    const sheetName = params.sheet_name || "Sheet1";

    switch (operation) {
      case "read_rows": {
        const range = params.range
          ? `${sheetName}!${params.range}`
          : sheetName;
        const valueRender = params.value_render || "FORMATTED_VALUE";

        const data = await sheetsApi(
          token,
          `/${spreadsheet_id}/values/${encodeURIComponent(range)}?valueRenderOption=${valueRender}`
        );

        const values: any[][] = data.values || [];
        if (values.length === 0) return { rows: [], total: 0 };

        if (params.header_row !== false && values.length > 1) {
          const headers = values[0];
          const rows = values.slice(1).map((row) => {
            const obj: Record<string, any> = {};
            headers.forEach((h: string, i: number) => {
              if (h) obj[h] = row[i] ?? null;
            });
            return obj;
          });
          return { rows, total: rows.length, headers };
        }

        return { rows: values, total: values.length };
      }

      case "append_rows": {
        let rows = typeof params.rows === "string" ? JSON.parse(params.rows) : params.rows;
        if (!Array.isArray(rows) || rows.length === 0) throw new Error("Rows must be a non-empty array.");

        // Convert objects to arrays if needed
        let values: any[][];
        if (typeof rows[0] === "object" && !Array.isArray(rows[0])) {
          const headers = Object.keys(rows[0]);
          values = rows.map((row: Record<string, any>) => headers.map((h) => row[h] ?? ""));
        } else {
          values = rows;
        }

        const range = `${sheetName}!A:ZZ`;
        const data = await sheetsApi(
          token,
          `/${spreadsheet_id}/values/${encodeURIComponent(range)}:append?valueInputOption=${params.value_input || "USER_ENTERED"}&insertDataOption=INSERT_ROWS`,
          "POST",
          { values }
        );

        return {
          updated_range: data.updates?.updatedRange,
          updated_rows: data.updates?.updatedRows,
          updated_cells: data.updates?.updatedCells,
        };
      }

      case "update_rows": {
        let rows = typeof params.rows === "string" ? JSON.parse(params.rows) : params.rows;
        if (!Array.isArray(rows) || rows.length === 0) throw new Error("Rows must be a non-empty array.");

        let values: any[][];
        if (typeof rows[0] === "object" && !Array.isArray(rows[0])) {
          const headers = Object.keys(rows[0]);
          values = rows.map((row: Record<string, any>) => headers.map((h) => row[h] ?? ""));
        } else {
          values = rows;
        }

        const range = params.range
          ? `${sheetName}!${params.range}`
          : `${sheetName}!A1`;

        const data = await sheetsApi(
          token,
          `/${spreadsheet_id}/values/${encodeURIComponent(range)}?valueInputOption=${params.value_input || "USER_ENTERED"}`,
          "PUT",
          { values }
        );

        return {
          updated_range: data.updatedRange,
          updated_rows: data.updatedRows,
          updated_cells: data.updatedCells,
        };
      }

      case "clear": {
        const range = params.range
          ? `${sheetName}!${params.range}`
          : sheetName;

        const data = await sheetsApi(
          token,
          `/${spreadsheet_id}/values/${encodeURIComponent(range)}:clear`,
          "POST"
        );

        return { cleared_range: data.clearedRange };
      }

      case "get_info": {
        const data = await sheetsApi(token, `/${spreadsheet_id}?fields=spreadsheetId,properties.title,sheets.properties`);
        return {
          spreadsheet_id: data.spreadsheetId,
          title: data.properties?.title,
          sheets: data.sheets?.map((s: any) => ({
            id: s.properties?.sheetId,
            title: s.properties?.title,
            index: s.properties?.index,
            row_count: s.properties?.gridProperties?.rowCount,
            column_count: s.properties?.gridProperties?.columnCount,
          })) || [],
        };
      }

      case "create_sheet": {
        if (!params.new_sheet_title) throw new Error("New sheet name is required.");
        const data = await sheetsApi(
          token,
          `/${spreadsheet_id}:batchUpdate`,
          "POST",
          {
            requests: [{
              addSheet: {
                properties: { title: params.new_sheet_title },
              },
            }],
          }
        );
        const newSheet = data.replies?.[0]?.addSheet?.properties;
        return {
          sheet_id: newSheet?.sheetId,
          title: newSheet?.title,
          index: newSheet?.index,
        };
      }

      case "delete_sheet": {
        if (params.delete_sheet_id == null) throw new Error("Sheet ID is required.");
        await sheetsApi(
          token,
          `/${spreadsheet_id}:batchUpdate`,
          "POST",
          {
            requests: [{
              deleteSheet: { sheetId: params.delete_sheet_id },
            }],
          }
        );
        return { deleted: true, sheet_id: params.delete_sheet_id };
      }

      default:
        throw new Error(`Unknown Google Sheets operation: ${operation}`);
    }
  },
});
