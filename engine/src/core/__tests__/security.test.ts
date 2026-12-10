import { describe, expect, test } from "bun:test";
import { timingSafeEqualStr } from "../security";

describe("timingSafeEqualStr", () => {
  test("returns true for identical strings", () => {
    expect(timingSafeEqualStr("s3cr3t-admin-token", "s3cr3t-admin-token")).toBe(true);
  });

  test("returns true for identical empty strings", () => {
    expect(timingSafeEqualStr("", "")).toBe(true);
  });

  test("returns false for different strings of equal length", () => {
    expect(timingSafeEqualStr("abcdef", "abcxef")).toBe(false);
  });

  test("returns false for strings of different length", () => {
    expect(timingSafeEqualStr("short", "a-much-longer-secret-value")).toBe(false);
  });

  test("returns false when either input is not a string", () => {
    expect(timingSafeEqualStr(undefined, "x")).toBe(false);
    expect(timingSafeEqualStr("x", null)).toBe(false);
    expect(timingSafeEqualStr(123 as any, "123")).toBe(false);
    expect(timingSafeEqualStr(undefined, undefined)).toBe(false);
  });
});
