import * as XLSX from "xlsx";
import {
  buildExtractResult,
  type FileExtractActionContext,
} from "../shared";

function sheetToRows(
  workbook: XLSX.WorkBook,
  sheetName: string,
  headerRow: number,
  range?: string,
): Record<string, unknown>[] {
  const worksheet = workbook.Sheets[sheetName];
  if (!worksheet) {
    throw new Error(`Sheet '${sheetName}' was not found in the workbook.`);
  }

  const options: XLSX.Sheet2JSONOpts = {
    defval: null,
    raw: false,
  };

  if (range?.trim()) {
    options.range = range.trim();
  } else if (headerRow > 1) {
    const ref = worksheet["!ref"];
    if (ref) {
      const decoded = XLSX.utils.decode_range(ref);
      decoded.s.r = headerRow - 1;
      options.range = XLSX.utils.encode_range(decoded);
    }
  }

  return XLSX.utils.sheet_to_json<Record<string, unknown>>(worksheet, options);
}

function resolveSheetNames(
  workbook: XLSX.WorkBook,
  sheetOption?: string | number,
): string[] {
  const names = workbook.SheetNames;
  if (!names.length) {
    throw new Error("Workbook contains no sheets.");
  }

  if (sheetOption === undefined || sheetOption === "all") {
    return names;
  }

  if (typeof sheetOption === "number") {
    const index = sheetOption > 0 ? sheetOption - 1 : sheetOption;
    const name = names[index];
    if (!name) {
      throw new Error(`Sheet index ${sheetOption} is out of range.`);
    }
    return [name];
  }

  const trimmed = sheetOption.trim();
  if (/^\d+$/.test(trimmed)) {
    const index = Number(trimmed) - 1;
    const name = names[index];
    if (!name) {
      throw new Error(`Sheet index ${trimmed} is out of range.`);
    }
    return [name];
  }

  if (!names.includes(trimmed)) {
    throw new Error(`Sheet '${trimmed}' was not found in the workbook.`);
  }
  return [trimmed];
}

export const FileExtractXlsxAction = {
  type: "xlsx",
  run: async (ctx: FileExtractActionContext) => {
    const { file, input, format } = ctx;
    const workbook = XLSX.read(file.bytes, { type: "buffer", cellDates: true });
    const sheetNames = resolveSheetNames(workbook, input.sheet);

    if (sheetNames.length === 1 && input.sheet !== "all") {
      const rows = sheetToRows(workbook, sheetNames[0], input.header_row, input.range);
      return buildExtractResult(format, file, {
        sheet: sheetNames[0],
        rows,
        row_count: rows.length,
      });
    }

    const sheets = sheetNames.map((name) => {
      const rows = sheetToRows(workbook, name, input.header_row, input.range);
      return { name, rows, row_count: rows.length };
    });

    return buildExtractResult(format, file, {
      sheets,
      sheet_count: sheets.length,
    });
  },
};
