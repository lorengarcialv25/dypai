import { describe, expect, test } from "bun:test";
import {
  parseVerticalReportInput,
  sanitizeVerticalReportUrl,
} from "../vertical-report";

describe("sanitizeVerticalReportUrl", () => {
  test("keeps only origin and pathname", () => {
    expect(
      sanitizeVerticalReportUrl(
        "https://user:pass@coach.dypai.app/ajustes?token=secret#access_token=secret",
      ),
    ).toBe("https://coach.dypai.app/ajustes");
  });

  test("rejects non-http URLs and malformed input", () => {
    expect(sanitizeVerticalReportUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeVerticalReportUrl("not a url")).toBeNull();
    expect(sanitizeVerticalReportUrl(null)).toBeNull();
  });
});

describe("parseVerticalReportInput", () => {
  test("normalizes a valid report", () => {
    expect(
      parseVerticalReportInput({
        kind: " Problema ",
        message: "  No puedo guardar el entrenamiento.  ",
        page_url: "https://coach.dypai.app/entrenos?pt=secret",
        locale: "es-ES",
      }),
    ).toEqual({
      ok: true,
      value: {
        kind: "problema",
        message: "No puedo guardar el entrenamiento.",
        url: "https://coach.dypai.app/entrenos",
        locale: "es-ES",
      },
    });
  });

  test("falls back to other for an unknown kind", () => {
    const result = parseVerticalReportInput({
      kind: "inventado",
      message: "Algo ha pasado",
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.kind).toBe("otro");
  });

  test("rejects malformed, short and oversized messages", () => {
    expect(parseVerticalReportInput(null)).toEqual({ ok: false, code: "invalid_body" });
    expect(parseVerticalReportInput({ message: " x " })).toEqual({
      ok: false,
      code: "invalid_message",
    });
    expect(parseVerticalReportInput({ message: "x".repeat(4001) })).toEqual({
      ok: false,
      code: "invalid_message",
    });
  });
});
