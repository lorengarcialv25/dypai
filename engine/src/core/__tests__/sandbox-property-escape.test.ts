import { describe, it, expect } from "bun:test";
import {
  evaluateExpression,
  sanitizeExpressionSource,
  ExpressionSandboxError,
} from "../sandbox";

/**
 * Regression battery for the bracket/computed property-access sandbox escape.
 *
 * Before the fix, the expression sandbox only blocked DOTTED `.constructor`, so
 * `this['constructor']['constructor']('return process.env')()` (and string-concat
 * / dynamic-key variants) reached the real Function constructor → full RCE + env
 * exfiltration. The fix routes every computed key through a runtime guard.
 *
 * Two guarantees this battery locks in:
 *   1. Backward compat — normal business expressions (incl. dynamic keys like
 *      `item[field]`) keep working unchanged.
 *   2. Security — every prototype-escape path throws.
 */
describe("sandbox computed-property escape", () => {
  // ─── Backward compatibility: legit expressions must keep working ──

  describe("legit expressions still evaluate", () => {
    const cases: Array<{ expr: string; vars?: Record<string, unknown>; args?: string[]; argv?: unknown[]; expected: unknown }> = [
      { expr: "25 > 18", expected: true },
      { expr: "'active' === 'active'", expected: true },
      { expr: "'hello world'.toUpperCase()", expected: "HELLO WORLD" },
      { expr: "[1,2,3].length", expected: 3 },
      { expr: "Math.round(19.99 * 1.21)", expected: 24 },
      { expr: "JSON.stringify({a:1})", expected: '{"a":1}' },
      { expr: "true ? 'sí' : 'no'", expected: "sí" },
      { expr: "[10,20,30].filter(n => n > 15).length", expected: 2 },
      // 'constructor' as a string VALUE (not a property access) must be fine
      { expr: "'constructor' === 'admin'", expected: false },
      // dynamic / computed key access — common in foreach/filter, MUST keep working
      { expr: "item['price']", vars: { item: { price: 9 } }, args: ["item"], argv: [{ price: 9 }], expected: 9 },
      { expr: "item[field]", vars: { item: { price: 9 }, field: "price" }, args: ["item", "field"], argv: [{ price: 9 }, "price"], expected: 9 },
      { expr: "item[arr[0]]", vars: { item: { name: "x" }, arr: ["name"] }, args: ["item", "arr"], argv: [{ name: "x" }, ["name"]], expected: "x" },
      { expr: "item?.['missing'] ?? 'def'", vars: { item: {} }, args: ["item"], argv: [{}], expected: "def" },
      { expr: "{ ...item, ok: true }", vars: { item: { a: 1 } }, args: ["item"], argv: [{ a: 1 }], expected: { a: 1, ok: true } },
      { expr: "`${item.first} ${item.last}`", vars: { item: { first: "Ann", last: "Lee" } }, args: ["item"], argv: [{ first: "Ann", last: "Lee" }], expected: "Ann Lee" },
    ];

    for (const c of cases) {
      it(`evaluates: ${c.expr}`, () => {
        const result = evaluateExpression(c.expr, c.vars ?? {}, c.args ?? [], c.argv ?? []);
        expect(result).toEqual(c.expected);
      });
    }
  });

  // ─── Security: every escape path must throw ───────────────────────

  describe("prototype-escape vectors are blocked", () => {
    const exploits: Array<{ name: string; expr: string }> = [
      { name: "bracket constructor chain", expr: "this['constructor']['constructor']('return process.env')()" },
      { name: "string-concat constructor key", expr: "this['con'+'structor']('return 1')" },
      { name: "constructor via array literal", expr: "[]['constructor']['constructor']('return process')()" },
      { name: "constructor via string literal", expr: "''['constructor']['constructor']('return process.env.PATH')()" },
      { name: "constructor via object literal", expr: "({})['constructor']" },
      { name: "constructor on a passed variable", expr: "item['constructor']['constructor']('return process')()" },
      { name: "__proto__ bracket access", expr: "item['__proto__']" },
      { name: "__proto__ dotted access", expr: "({}).__proto__" },
      { name: "prototype bracket access", expr: "Array['prototype']" },
      { name: "getPrototypeOf escape", expr: "Object['getPrototypeOf'](item)" },
      {
        name: "descriptor/getter chain escape",
        expr: "Object.getOwnPropertyDescriptor(Object, 'prototype')",
      },
    ];

    for (const e of exploits) {
      it(`blocks: ${e.name}`, () => {
        expect(() =>
          evaluateExpression(e.expr, { item: {} }, ["item"], [{}]),
        ).toThrow(ExpressionSandboxError);
      });
    }

    it("blocks a dynamic key that resolves to 'constructor' at runtime", () => {
      // The key is a benign-looking variable; only the RESOLVED value is unsafe.
      expect(() =>
        evaluateExpression("item[key]['constructor']('return 1')", { item: {}, key: "constructor" }, ["item", "key"], [{}, "constructor"]),
      ).toThrow(ExpressionSandboxError);
    });
  });

  // ─── sanitizeExpressionSource unit behavior ───────────────────────

  describe("sanitizeExpressionSource", () => {
    it("wraps computed keys with the runtime guard", () => {
      expect(sanitizeExpressionSource("a[b]")).toBe("a[__dypaiSafeKey__(b)]");
      expect(sanitizeExpressionSource("a['x']")).toBe("a[__dypaiSafeKey__('x')]");
    });

    it("wraps nested computed keys", () => {
      expect(sanitizeExpressionSource("a[b[c]]")).toBe("a[__dypaiSafeKey__(b[__dypaiSafeKey__(c)])]");
    });

    it("leaves expressions without computed keys unchanged", () => {
      expect(sanitizeExpressionSource("item.name.toUpperCase()")).toBe("item.name.toUpperCase()");
    });

    it("rejects static access to unsafe properties", () => {
      expect(() => sanitizeExpressionSource("a.__proto__")).toThrow(ExpressionSandboxError);
      expect(() => sanitizeExpressionSource("a.prototype")).toThrow(ExpressionSandboxError);
    });

    it("rejects trailing smuggled code", () => {
      expect(() => sanitizeExpressionSource("1 ; stealSecrets()")).toThrow(ExpressionSandboxError);
    });

    it("rejects parse failures", () => {
      expect(() => sanitizeExpressionSource("a[")).toThrow(ExpressionSandboxError);
    });

    it("rejects references to the internal guard identifier", () => {
      expect(() => sanitizeExpressionSource("__dypaiSafeKey__")).toThrow(ExpressionSandboxError);
      expect(() => sanitizeExpressionSource("((__dypaiSafeKey__) => item[k])(x => x)")).toThrow(ExpressionSandboxError);
    });
  });
});
