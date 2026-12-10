import * as cheerio from "cheerio";
import {
  buildExtractResult,
  truncateText,
  type FileExtractActionContext,
} from "../shared";

function extractTables($: cheerio.CheerioAPI): string[][][] {
  const tables: string[][][] = [];

  $("table").each((_index, table) => {
    const rows: string[][] = [];
    $(table)
      .find("tr")
      .each((_rowIndex, row) => {
        const cells: string[] = [];
        $(row)
          .find("th, td")
          .each((_cellIndex, cell) => {
            cells.push($(cell).text().replace(/\s+/g, " ").trim());
          });
        if (cells.length > 0) {
          rows.push(cells);
        }
      });
    if (rows.length > 0) {
      tables.push(rows);
    }
  });

  return tables;
}

export const FileExtractHtmlAction = {
  type: "html",
  run: async (ctx: FileExtractActionContext) => {
    const { file, input, format } = ctx;
    const html = file.bytes.toString("utf8");
    const $ = cheerio.load(html);
    const payload: Record<string, unknown> = {};

    if (input.output === "text" || input.output === "both") {
      $("script, style, noscript").remove();
      payload.text = truncateText($("body").text().replace(/\s+/g, " ").trim(), input.max_chars);
    }

    if (input.output === "tables" || input.output === "both") {
      payload.tables = extractTables($);
      payload.table_count = (payload.tables as string[][][]).length;
    }

    return buildExtractResult(format, file, payload);
  },
};
