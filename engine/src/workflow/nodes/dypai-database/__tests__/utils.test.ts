import { describe, expect, it } from "bun:test";
import {
  inferTableNameFromSql,
  normalizeDatabaseErrorMessage,
  stripUndefined,
} from "../utils";

describe("stripUndefined", () => {
  it("preserves empty string values in object payloads", () => {
    expect(stripUndefined({ title: "", emoji: "📄", skip: undefined })).toEqual({
      title: "",
      emoji: "📄",
    });
  });

  it("trims strings without converting empty to null", () => {
    expect(stripUndefined({ title: "  hello  ", blank: "   " })).toEqual({
      title: "hello",
      blank: "",
    });
  });

  it("preserves falsy non-string values", () => {
    expect(stripUndefined({ qty: 0, active: false, meta: null })).toEqual({
      qty: 0,
      active: false,
      meta: null,
    });
  });
});

describe("inferTableNameFromSql", () => {
  it("extracts table from INSERT", () => {
    expect(
      inferTableNameFromSql("INSERT INTO public.pages (title) VALUES ($1)")
    ).toBe("public.pages");
  });

  it("extracts table from UPDATE", () => {
    expect(inferTableNameFromSql("UPDATE public.pages SET title = $1")).toBe(
      "public.pages"
    );
  });
});

describe("normalizeDatabaseErrorMessage", () => {
  it("uses SQL-inferred table for not-null violations when table is unknown", () => {
    const message = normalizeDatabaseErrorMessage(
      'null value in column "title" of relation "pages" violates not-null constraint',
      {
        operation: "custom_query",
        table: "unknown",
        query: "INSERT INTO public.pages (title) VALUES ($1)",
      }
    );
    expect(message).toContain("public.pages");
    expect(message).not.toContain("'unknown'");
  });

  it("maps statement timeout to an actionable message", () => {
    const message = normalizeDatabaseErrorMessage(
      "canceling statement due to statement timeout",
      { operation: "query", table: "citas" }
    );
    expect(message).toContain("timed out");
    expect(message).toContain("citas");
    expect(message.toLowerCase()).toMatch(/where|limit|index/);
  });
});
