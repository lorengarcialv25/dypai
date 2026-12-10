import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { GoogleSheetsNode, GoogleSheetsCredentials } from "../google-sheets";
import { mockContext } from "./helpers";

let fetchSpy: ReturnType<typeof spyOn>;

function mockFetch(body: any, status = 200) {
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
  );
  return fetchSpy;
}

afterEach(() => { fetchSpy?.mockRestore?.(); });

// Use oauth2 with a pre-existing access token for simpler testing
const CREDS = { auth_type: "oauth2", access_token: "ya29.test-token" };
const SPREADSHEET_ID = "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgVE2upms";

describe("Google Sheets Node", () => {
  describe("read_rows", () => {
    it("reads rows with header mapping", async () => {
      const spy = mockFetch({
        range: "Sheet1!A1:C3",
        values: [
          ["Name", "Email", "Age"],
          ["Alice", "alice@test.com", "30"],
          ["Bob", "bob@test.com", "25"],
        ],
      });

      const ctx = mockContext(
        { operation: "read_rows", spreadsheet_id: SPREADSHEET_ID, sheet_name: "Sheet1", header_row: true, value_render: "FORMATTED_VALUE" },
        { credentials: CREDS }
      );

      const result = await GoogleSheetsNode.run(ctx);

      const [url] = spy.mock.calls[0];
      expect(url).toContain(`/spreadsheets/${SPREADSHEET_ID}/values/`);
      expect(url).toContain("valueRenderOption=FORMATTED_VALUE");

      expect(result.rows).toHaveLength(2);
      expect(result.rows[0]).toEqual({ Name: "Alice", Email: "alice@test.com", Age: "30" });
      expect(result.headers).toEqual(["Name", "Email", "Age"]);
    });

    it("returns raw arrays when header_row is false", async () => {
      mockFetch({
        values: [["A1", "B1"], ["A2", "B2"]],
      });

      const ctx = mockContext(
        { operation: "read_rows", spreadsheet_id: SPREADSHEET_ID, sheet_name: "Sheet1", header_row: false },
        { credentials: CREDS }
      );

      const result = await GoogleSheetsNode.run(ctx);
      expect(result.rows).toHaveLength(2);
      expect(result.rows[0]).toEqual(["A1", "B1"]);
    });

    it("returns empty when no data", async () => {
      mockFetch({ values: [] });
      const ctx = mockContext(
        { operation: "read_rows", spreadsheet_id: SPREADSHEET_ID },
        { credentials: CREDS }
      );

      const result = await GoogleSheetsNode.run(ctx);
      expect(result.rows).toHaveLength(0);
      expect(result.total).toBe(0);
    });
  });

  describe("append_rows", () => {
    it("appends object rows converting to arrays", async () => {
      const spy = mockFetch({
        updates: { updatedRange: "Sheet1!A4:B5", updatedRows: 2, updatedCells: 4 },
      });

      const ctx = mockContext(
        {
          operation: "append_rows",
          spreadsheet_id: SPREADSHEET_ID,
          sheet_name: "Data",
          rows: [
            { Name: "Charlie", Email: "charlie@test.com" },
            { Name: "Diana", Email: "diana@test.com" },
          ],
          value_input: "USER_ENTERED",
        },
        { credentials: CREDS }
      );

      const result = await GoogleSheetsNode.run(ctx);

      const [url, opts] = spy.mock.calls[0];
      expect(url).toContain(":append");
      expect(url).toContain("valueInputOption=USER_ENTERED");

      const body = JSON.parse(opts.body);
      expect(body.values).toEqual([
        ["Charlie", "charlie@test.com"],
        ["Diana", "diana@test.com"],
      ]);

      expect(result.updated_rows).toBe(2);
    });
  });

  describe("update_rows", () => {
    it("updates range with PUT", async () => {
      const spy = mockFetch({
        updatedRange: "Sheet1!A1:B2",
        updatedRows: 2,
        updatedCells: 4,
      });

      const ctx = mockContext(
        {
          operation: "update_rows",
          spreadsheet_id: SPREADSHEET_ID,
          sheet_name: "Sheet1",
          range: "A1:B2",
          rows: [["Updated1", "Updated2"], ["Updated3", "Updated4"]],
        },
        { credentials: CREDS }
      );

      const result = await GoogleSheetsNode.run(ctx);

      const [, opts] = spy.mock.calls[0];
      expect(opts.method).toBe("PUT");
      expect(result.updated_rows).toBe(2);
    });
  });

  describe("clear", () => {
    it("clears specified range", async () => {
      const spy = mockFetch({ clearedRange: "Sheet1!A1:Z100" });

      const ctx = mockContext(
        { operation: "clear", spreadsheet_id: SPREADSHEET_ID, sheet_name: "Sheet1", range: "A1:Z100" },
        { credentials: CREDS }
      );

      const result = await GoogleSheetsNode.run(ctx);
      const [url] = spy.mock.calls[0];
      expect(url).toContain(":clear");
      expect(result.cleared_range).toBe("Sheet1!A1:Z100");
    });
  });

  describe("get_info", () => {
    it("returns spreadsheet metadata", async () => {
      mockFetch({
        spreadsheetId: SPREADSHEET_ID,
        properties: { title: "My Sheet" },
        sheets: [
          { properties: { sheetId: 0, title: "Sheet1", index: 0, gridProperties: { rowCount: 1000, columnCount: 26 } } },
          { properties: { sheetId: 1, title: "Data", index: 1, gridProperties: { rowCount: 500, columnCount: 10 } } },
        ],
      });

      const ctx = mockContext(
        { operation: "get_info", spreadsheet_id: SPREADSHEET_ID },
        { credentials: CREDS }
      );

      const result = await GoogleSheetsNode.run(ctx);
      expect(result.title).toBe("My Sheet");
      expect(result.sheets).toHaveLength(2);
      expect(result.sheets[0].title).toBe("Sheet1");
      expect(result.sheets[1].row_count).toBe(500);
    });
  });

  describe("create_sheet", () => {
    it("creates new sheet tab", async () => {
      const spy = mockFetch({
        replies: [{ addSheet: { properties: { sheetId: 42, title: "NewTab", index: 2 } } }],
      });

      const ctx = mockContext(
        { operation: "create_sheet", spreadsheet_id: SPREADSHEET_ID, new_sheet_title: "NewTab" },
        { credentials: CREDS }
      );

      const result = await GoogleSheetsNode.run(ctx);
      expect(result.sheet_id).toBe(42);
      expect(result.title).toBe("NewTab");
    });
  });

  describe("error handling", () => {
    it("throws on missing spreadsheet_id", async () => {
      const ctx = mockContext(
        { operation: "read_rows", spreadsheet_id: "" },
        { credentials: CREDS }
      );
      expect(GoogleSheetsNode.run(ctx)).rejects.toThrow("Spreadsheet ID");
    });

    it("throws on API error", async () => {
      mockFetch({ error: { message: "Spreadsheet not found" } }, 404);
      const ctx = mockContext(
        { operation: "read_rows", spreadsheet_id: "nonexistent" },
        { credentials: CREDS }
      );
      expect(GoogleSheetsNode.run(ctx)).rejects.toThrow("404");
    });
  });

  describe("metadata", () => {
    it("has correct node definition", () => {
      expect(GoogleSheetsNode.type).toBe("google_sheets");
      expect(GoogleSheetsNode.category).toBe("Data");
    });

    it("has valid credential definition", () => {
      expect(GoogleSheetsCredentials.name).toBe("google_sheets");
      expect(GoogleSheetsCredentials.schema_json.properties).toHaveLength(2);
      expect(GoogleSheetsCredentials.auth_method).toBe("both");
      expect(GoogleSheetsCredentials.oauth2_config).toBeDefined();
      expect(GoogleSheetsCredentials.oauth2_config!.scopes).toContain("https://www.googleapis.com/auth/spreadsheets");
    });
  });
});
