import { describe, expect, test } from "bun:test";
import { restoreBundlerAsciiEscapes } from "./restoreBundlerAsciiEscapes";

describe("restoreBundlerAsciiEscapes", () => {
  test("restores bundler-introduced escapes that were not in the user source", () => {
    expect(restoreBundlerAsciiEscapes('"1\\u00AA Serie"', ['"1ª Serie"'])).toBe('"1ª Serie"');
    expect(restoreBundlerAsciiEscapes('"n\\xF1o"', ['"nño"'])).toBe('"nño"');
  });

  test("keeps escapes that were already written in the original source", () => {
    expect(restoreBundlerAsciiEscapes('"keep \\u00AA"', ['"keep \\u00AA"'])).toBe('"keep \\u00AA"');
  });
});
