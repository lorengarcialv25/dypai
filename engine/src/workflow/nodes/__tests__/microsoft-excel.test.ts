import { describe, it, expect, spyOn, afterEach } from "bun:test";
import {
  MicrosoftExcelNode, columnLetter, parseRangeAddress, isEmptyUsedRange,
  rowsToMatrix, valuesToObjects,
} from "../microsoft-excel";
import { mockContext } from "./helpers";

let fetchSpy: ReturnType<typeof spyOn>;
function mockFetchSeq(...bodies: any[]) {
  let n = 0;
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => {
    const b = bodies[Math.min(n++, bodies.length - 1)];
    return b === null
      ? new Response(null, { status: 204 })
      : new Response(JSON.stringify(b), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch);
  return fetchSpy;
}
afterEach(() => { fetchSpy?.mockRestore?.(); });

const creds = { credentials: { access_token: "eyJ0.MSTOKEN" } };

describe("Microsoft Excel Node", () => {
  describe("columnLetter", () => {
    it("maps the single-letter range", () => {
      expect(columnLetter(1)).toBe("A");
      expect(columnLetter(26)).toBe("Z");
    });
    it("rolls over past Z", () => {
      expect(columnLetter(27)).toBe("AA");
      expect(columnLetter(52)).toBe("AZ");
      expect(columnLetter(53)).toBe("BA");
      expect(columnLetter(702)).toBe("ZZ");
      expect(columnLetter(703)).toBe("AAA");
    });
    it("rejects a zero or negative index", () => {
      expect(() => columnLetter(0)).toThrow("must be 1 or greater");
    });
  });

  describe("parseRangeAddress", () => {
    it("parses a normal range", () => {
      expect(parseRangeAddress("Hoja1!A1:D10")).toEqual({ sheet: "Hoja1", endRow: 10, endColumn: 4 });
    });
    it("treats a single cell as start === end", () => {
      expect(parseRangeAddress("Hoja1!A1")).toEqual({ sheet: "Hoja1", endRow: 1, endColumn: 1 });
    });
    it("handles multi-letter columns and absolute refs", () => {
      expect(parseRangeAddress("S!A1:$AA$5")).toEqual({ sheet: "S", endRow: 5, endColumn: 27 });
    });
    it("handles a quoted sheet name with spaces", () => {
      expect(parseRangeAddress("'Mi Hoja'!A1:B2").sheet).toBe("Mi Hoja");
    });
    it("works with no sheet prefix", () => {
      expect(parseRangeAddress("A1:B3")).toEqual({ sheet: "", endRow: 3, endColumn: 2 });
    });
    it("rejects nonsense", () => {
      expect(() => parseRangeAddress("Hoja1!nope")).toThrow("Cannot parse range address");
      expect(() => parseRangeAddress("")).toThrow("Empty range address");
    });
  });

  describe("isEmptyUsedRange", () => {
    it("detects the blank-sheet shape", () => {
      expect(isEmptyUsedRange({ values: [[""]] })).toBe(true);
      expect(isEmptyUsedRange({ values: [] })).toBe(true);
      expect(isEmptyUsedRange({})).toBe(true);
    });
    it("detects a sheet with content", () => {
      expect(isEmptyUsedRange({ values: [["Nombre"]] })).toBe(false);
    });
  });

  describe("rowsToMatrix", () => {
    it("aligns object keys to the header order", () => {
      expect(rowsToMatrix([{ b: 2, a: 1 }], ["a", "b"])).toEqual([[1, 2]]);
    });
    it("fills missing keys with empty strings instead of shifting columns", () => {
      expect(rowsToMatrix([{ a: 1 }], ["a", "b", "c"])).toEqual([[1, "", ""]]);
    });
    it("drops keys that are not columns", () => {
      expect(rowsToMatrix([{ a: 1, zzz: 9 }], ["a"])).toEqual([[1]]);
    });
    it("passes arrays straight through", () => {
      expect(rowsToMatrix([[1, 2]], ["a", "b"])).toEqual([[1, 2]]);
    });
  });

  describe("valuesToObjects", () => {
    it("keys data rows by the header row", () => {
      expect(valuesToObjects([["a", "b"], [1, 2], [3, 4]]))
        .toEqual([{ a: 1, b: 2 }, { a: 3, b: 4 }]);
    });
    it("returns nothing when there are no data rows", () => {
      expect(valuesToObjects([["a", "b"]])).toEqual([]);
      expect(valuesToObjects([])).toEqual([]);
    });
  });

  it("reads rows as objects keyed by the header", async () => {
    const spy = mockFetchSeq({ address: "Hoja1!A1:B3", values: [["nombre", "edad"], ["Ana", 30], ["Luis", 40]] });
    const ctx = mockContext(
      { resource: "worksheet", operation: "worksheet_read_rows", workbook_id: "wb1", worksheet_id: "Hoja1" },
      creds
    );
    const result = await MicrosoftExcelNode.run(ctx);

    expect(result.rows).toEqual([{ nombre: "Ana", edad: 30 }, { nombre: "Luis", edad: 40 }]);
    expect(result.total).toBe(2);
    expect(spy.mock.calls[0][0]).toContain("/drive/items/wb1/workbook/worksheets/Hoja1/usedRange");
  });

  it("returns raw values when asked", async () => {
    mockFetchSeq({ address: "Hoja1!A1:B2", values: [["a"], ["b"]] });
    const ctx = mockContext(
      { resource: "worksheet", operation: "worksheet_read_rows", workbook_id: "wb1", worksheet_id: "Hoja1",
        output_format: "raw" },
      creds
    );
    const result = await MicrosoftExcelNode.run(ctx);
    expect(result.values).toEqual([["a"], ["b"]]);
  });

  it("appends after the last used row and aligns to the header", async () => {
    const spy = mockFetchSeq(
      { address: "Hoja1!A1:B3", values: [["nombre", "edad"], ["Ana", 30], ["Luis", 40]] },
      { address: "Hoja1!A4:B4" },
    );
    const ctx = mockContext(
      {
        resource: "worksheet", operation: "worksheet_append",
        workbook_id: "wb1", worksheet_id: "Hoja1",
        data: [{ edad: 25, nombre: "Marta" }],
      },
      creds
    );
    const result = await MicrosoftExcelNode.run(ctx);

    expect(result.rows_appended).toBe(1);
    const [url, opts] = spy.mock.calls[1];
    expect(url).toContain("range(address='Hoja1!A4:B4')");
    expect(opts.method).toBe("PATCH");
    // Column order comes from the sheet header, not the object key order.
    expect(JSON.parse(opts.body).values).toEqual([["Marta", 25]]);
  });

  it("starts at row 1 on an empty sheet", async () => {
    const spy = mockFetchSeq({ address: "Hoja1!A1", values: [[""]] }, { address: "Hoja1!A1:B1" });
    const ctx = mockContext(
      {
        resource: "worksheet", operation: "worksheet_append",
        workbook_id: "wb1", worksheet_id: "Hoja1", data: [["nombre", "edad"]],
      },
      creds
    );
    await MicrosoftExcelNode.run(ctx);

    expect(spy.mock.calls[1][0]).toContain("range(address='Hoja1!A1:B1')");
  });

  it("pads rows to a uniform width so Graph accepts the PATCH", async () => {
    const spy = mockFetchSeq(
      { address: "Hoja1!A1:C1", values: [["a", "b", "c"]] },
      { address: "Hoja1!A2:C3" },
    );
    const ctx = mockContext(
      {
        resource: "worksheet", operation: "worksheet_append",
        workbook_id: "wb1", worksheet_id: "Hoja1", data: [[1, 2], [3, 4, 5]],
      },
      creds
    );
    await MicrosoftExcelNode.run(ctx);

    const values = JSON.parse(spy.mock.calls[1][1].body).values;
    expect(values).toEqual([[1, 2, ""], [3, 4, 5]]);
    expect(spy.mock.calls[1][0]).toContain("A2:C3");
  });

  it("rejects an empty append payload before calling Graph", async () => {
    mockFetchSeq({ address: "Hoja1!A1", values: [[""]] });
    const ctx = mockContext(
      { resource: "worksheet", operation: "worksheet_append", workbook_id: "wb1", worksheet_id: "H", data: [] },
      creds
    );
    await expect(MicrosoftExcelNode.run(ctx)).rejects.toThrow("non-empty array of rows");
  });

  it("updates an explicit range", async () => {
    const spy = mockFetchSeq({ address: "Hoja1!A1:B2" });
    const ctx = mockContext(
      {
        resource: "worksheet", operation: "worksheet_update_range",
        workbook_id: "wb1", worksheet_id: "Hoja1", range: "A1:B2", values: [["x", "y"], ["z", "w"]],
      },
      creds
    );
    await MicrosoftExcelNode.run(ctx);

    const [url, opts] = spy.mock.calls[0];
    expect(url).toContain("range(address='A1:B2')");
    expect(JSON.parse(opts.body).values).toEqual([["x", "y"], ["z", "w"]]);
  });

  it("clears contents by default", async () => {
    const spy = mockFetchSeq(null);
    const result = await MicrosoftExcelNode.run(mockContext(
      { resource: "worksheet", operation: "worksheet_clear", workbook_id: "wb1", worksheet_id: "H" }, creds));

    expect(result.applied).toBe("Contents");
    expect(JSON.parse(spy.mock.calls[0][1].body)).toEqual({ applyTo: "Contents" });
  });

  it("lists worksheets", async () => {
    mockFetchSeq({ value: [{ id: "1", name: "Hoja1" }, { id: "2", name: "Hoja2" }] });
    const result = await MicrosoftExcelNode.run(mockContext(
      { resource: "worksheet", operation: "worksheet_get_many", workbook_id: "wb1" }, creds));
    expect(result.worksheets).toHaveLength(2);
  });

  it("finds workbooks by searching the drive for .xlsx", async () => {
    const spy = mockFetchSeq({ value: [{ id: "wb1", name: "Datos.xlsx" }] });
    const result = await MicrosoftExcelNode.run(mockContext(
      { resource: "workbook", operation: "workbook_get_many", limit: 10 }, creds));

    expect(result.workbooks).toHaveLength(1);
    expect(spy.mock.calls[0][0]).toContain("/drive/root/search(q='.xlsx')");
  });

  it("looks up table columns before adding object rows", async () => {
    const spy = mockFetchSeq(
      { value: [{ name: "nombre" }, { name: "edad" }] },
      { index: 5 },
    );
    const ctx = mockContext(
      {
        resource: "table", operation: "table_add_rows",
        workbook_id: "wb1", worksheet_id: "Hoja1", table_id: "Tabla1",
        data: [{ edad: 30, nombre: "Ana" }],
      },
      creds
    );
    const result = await MicrosoftExcelNode.run(ctx);

    expect(result.rows_added).toBe(1);
    expect(spy.mock.calls[0][0]).toContain("/tables/Tabla1/columns");
    expect(JSON.parse(spy.mock.calls[1][1].body).values).toEqual([["Ana", 30]]);
  });

  it("skips the column lookup when rows are already arrays", async () => {
    const spy = mockFetchSeq({ index: 5 });
    const ctx = mockContext(
      {
        resource: "table", operation: "table_add_rows",
        workbook_id: "wb1", worksheet_id: "Hoja1", table_id: "Tabla1", data: [["Ana", 30]],
      },
      creds
    );
    await MicrosoftExcelNode.run(ctx);

    expect(spy.mock.calls).toHaveLength(1);
    expect(spy.mock.calls[0][0]).toContain("/rows/add");
  });

  it("surfaces Graph error codes", async () => {
    mockFetchSeq(undefined);
    fetchSpy.mockRestore();
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: { code: "ItemNotFound", message: "not found" } }),
        { status: 404, headers: { "Content-Type": "application/json" } })
    );
    const ctx = mockContext(
      { resource: "worksheet", operation: "worksheet_get_many", workbook_id: "nope" }, creds);
    await expect(MicrosoftExcelNode.run(ctx)).rejects.toThrow("ItemNotFound");
  });

  describe("validate()", () => {
    it("rejects a range that includes the sheet name", () => {
      const issues = MicrosoftExcelNode.validate!({ operation: "worksheet_update_range", range: "Hoja1!A1:B2" });
      expect(issues[0].detail).toContain("must not include the sheet name");
    });

    it("accepts a plain range", () => {
      expect(MicrosoftExcelNode.validate!({ operation: "worksheet_update_range", range: "A1:B2" })).toEqual([]);
    });

    it("catches malformed row JSON", () => {
      expect(MicrosoftExcelNode.validate!({ operation: "worksheet_append", data: "{nope" })[0].detail)
        .toContain("not valid JSON");
      expect(MicrosoftExcelNode.validate!({ operation: "worksheet_append", data: '{"a":1}' })[0].detail)
        .toContain("must be a JSON array");
      expect(MicrosoftExcelNode.validate!({ operation: "worksheet_append", data: "[[1,2]]" })).toEqual([]);
    });
  });
});
