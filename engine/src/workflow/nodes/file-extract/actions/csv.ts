import { parse } from "csv-parse/sync";
import {
  buildExtractResult,
  type FileExtractActionContext,
} from "../shared";

function detectDelimiter(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0] || "";
  const commaCount = (firstLine.match(/,/g) || []).length;
  const semicolonCount = (firstLine.match(/;/g) || []).length;
  const tabCount = (firstLine.match(/\t/g) || []).length;

  if (tabCount > commaCount && tabCount > semicolonCount) return "\t";
  if (semicolonCount > commaCount) return ";";
  return ",";
}

export const FileExtractCsvAction = {
  type: "csv",
  run: async (ctx: FileExtractActionContext) => {
    const { file, input, format } = ctx;
    const text = file.bytes.toString("utf8");
    const delimiter = input.delimiter?.trim() || detectDelimiter(text);

    const options: Parameters<typeof parse>[1] = {
      delimiter,
      skip_empty_lines: true,
      trim: true,
      relax_quotes: true,
    };

    if (input.has_header) {
      options.columns = input.columns?.length ? input.columns : true;
    } else if (input.columns?.length) {
      options.columns = input.columns;
    }

    const rows = parse(text, options) as Record<string, unknown>[] | string[][];
    const normalizedRows = Array.isArray(rows[0])
      ? (rows as string[][]).map((row) =>
          Object.fromEntries(row.map((value, index) => [`column_${index + 1}`, value])),
        )
      : (rows as Record<string, unknown>[]);

    return buildExtractResult(format, file, {
      rows: normalizedRows,
      row_count: normalizedRows.length,
      metadata: {
        delimiter,
        has_header: input.has_header,
      },
    });
  },
};
