import { describe, expect, test } from "bun:test";
import { validatePath, getAtPath, setAtPath } from "../paths";
import { jsonByteLength } from "../utils";
import { MAX_VALUE_BYTES } from "../constants";

describe("agent-workspace paths", () => {
  test("validates simple paths", () => {
    expect(validatePath("template_data.tam")).toEqual(["template_data", "tam"]);
  });

  test("rejects empty path", () => {
    expect(() => validatePath("")).toThrow();
  });

  test("rejects blocked segments", () => {
    expect(() => validatePath("facts.__proto__.x")).toThrow();
  });

  test("getAtPath and setAtPath", () => {
    const state = {};
    const next = setAtPath(state, "sections.market.content", "hello");
    expect(getAtPath(next, "sections.market.content")).toBe("hello");
  });
});

describe("agent-workspace size limits", () => {
  test("value size check", () => {
    const big = "x".repeat(MAX_VALUE_BYTES);
    expect(jsonByteLength(big)).toBeGreaterThan(MAX_VALUE_BYTES - 10);
  });
});
