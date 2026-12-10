import { describe, it, expect } from "bun:test";
import {
  evaluateExpression,
  validateExpression,
  ExpressionSandboxError,
  clearExpressionCache,
} from "../sandbox";

describe("Expression Sandbox", () => {
  // ─── Level 1: Regex pre-checks ──────────────────────────────────

  describe("regex pre-checks", () => {
    it("blocks .constructor access", () => {
      expect(() => validateExpression("[].constructor.constructor('return process')()")).toThrow(
        "Access to .constructor is not allowed",
      );
    });

    it("blocks .constructor with whitespace", () => {
      expect(() => validateExpression("item. constructor")).toThrow(ExpressionSandboxError);
    });

    it("blocks require()", () => {
      expect(() => validateExpression("require('fs')")).toThrow("require() is not allowed");
    });

    it("blocks import()", () => {
      expect(() => validateExpression("import('fs')")).toThrow("Dynamic import() is not allowed");
    });

    it("blocks globalThis", () => {
      expect(() => validateExpression("globalThis.process")).toThrow(
        "Access to globalThis is not allowed",
      );
    });

    it("blocks Bun runtime", () => {
      expect(() => validateExpression("Bun.file('/etc/passwd')")).toThrow(
        "Access to Bun runtime is not allowed",
      );
    });

    it("allows normal expressions", () => {
      expect(() => validateExpression("item.name")).not.toThrow();
      expect(() => validateExpression("item.age > 18")).not.toThrow();
      expect(() => validateExpression("{ ...item, processed: true }")).not.toThrow();
      expect(() => validateExpression("item.name.toUpperCase()")).not.toThrow();
      expect(() => validateExpression("Math.max(item.a, item.b)")).not.toThrow();
    });
  });

  // ─── Level 1: Shadowed globals ─────────────────────────────────

  describe("shadowed globals denylist", () => {
    it("blocks eval", () => {
      expect(() =>
        evaluateExpression("eval('1+1')", {}, [], []),
      ).toThrow();
    });

    it("blocks Function constructor", () => {
      expect(() =>
        evaluateExpression("Function('return 1')()", {}, [], []),
      ).toThrow();
    });

    it("blocks setTimeout", () => {
      expect(() =>
        evaluateExpression("setTimeout(() => {}, 0)", {}, [], []),
      ).toThrow();
    });

    it("blocks setInterval", () => {
      expect(() =>
        evaluateExpression("setInterval(() => {}, 100)", {}, [], []),
      ).toThrow();
    });

    it("blocks fetch", () => {
      expect(() =>
        evaluateExpression("fetch('http://evil.com')", {}, [], []),
      ).toThrow();
    });

    it("blocks Promise", () => {
      expect(() =>
        evaluateExpression("new Promise(r => r(1))", {}, [], []),
      ).toThrow();
    });

    it("blocks Reflect", () => {
      expect(() =>
        evaluateExpression("Reflect.ownKeys({})", {}, [], []),
      ).toThrow();
    });

    it("blocks Proxy", () => {
      expect(() =>
        evaluateExpression("new Proxy({}, {})", {}, [], []),
      ).toThrow();
    });

    it("blocks WebAssembly", () => {
      expect(() =>
        evaluateExpression("WebAssembly.compile(new ArrayBuffer(0))", {}, [], []),
      ).toThrow();
    });

    it("blocks process", () => {
      expect(() =>
        evaluateExpression("process.env", {}, [], []),
      ).toThrow();
    });

    it("blocks require", () => {
      // Even if regex didn't catch it (e.g. "require" as variable), the shadow blocks it
      expect(() =>
        evaluateExpression("typeof require", {}, [], []),
      ).not.toThrow();
      const result = evaluateExpression("typeof require", {}, [], []);
      expect(result).toBe("undefined");
    });

    it("blocks global", () => {
      expect(() =>
        evaluateExpression("global.process", {}, [], []),
      ).toThrow();
    });

    it("blocks WebSocket", () => {
      expect(() =>
        evaluateExpression("new WebSocket('ws://evil.com')", {}, [], []),
      ).toThrow();
    });

    it("blocks XMLHttpRequest", () => {
      expect(() =>
        evaluateExpression("new XMLHttpRequest()", {}, [], []),
      ).toThrow();
    });
  });

  // ─── Allowlist (safe built-ins still work) ─────────────────────

  describe("safe built-ins allowlist", () => {
    it("allows Math", () => {
      const result = evaluateExpression("Math.max(a, b)", { a: 5, b: 10 }, ["a", "b"], [5, 10]);
      expect(result).toBe(10);
    });

    it("allows JSON", () => {
      const result = evaluateExpression(
        "JSON.stringify(item)",
        { item: { a: 1 } },
        ["item"],
        [{ a: 1 }],
      );
      expect(result).toBe('{"a":1}');
    });

    it("allows Date", () => {
      const result = evaluateExpression("typeof Date", {}, [], []);
      expect(result).toBe("function");
    });

    it("allows String methods", () => {
      const result = evaluateExpression(
        "item.name.toUpperCase()",
        { item: { name: "alice" } },
        ["item"],
        [{ name: "alice" }],
      );
      expect(result).toBe("ALICE");
    });

    it("allows Array methods", () => {
      const result = evaluateExpression("[1, 2, 3].map(x => x * 2)", {}, [], []);
      expect(result).toEqual([2, 4, 6]);
    });

    it("allows Object.keys", () => {
      const result = evaluateExpression(
        "Object.keys(item)",
        { item: { a: 1, b: 2 } },
        ["item"],
        [{ a: 1, b: 2 }],
      );
      expect(result).toEqual(["a", "b"]);
    });

    it("allows parseInt/parseFloat", () => {
      expect(evaluateExpression("parseInt('42')", {}, [], [])).toBe(42);
      expect(evaluateExpression("parseFloat('3.14')", {}, [], [])).toBe(3.14);
    });

    it("allows RegExp", () => {
      const result = evaluateExpression("new RegExp('hello').test('hello world')", {}, [], []);
      expect(result).toBe(true);
    });
  });

  // ─── Realistic attack vectors ──────────────────────────────────

  describe("attack vectors", () => {
    it("blocks process.env access via IIFE", () => {
      expect(() =>
        evaluateExpression("(()=>{ return process.env })()", {}, [], []),
      ).toThrow();
    });

    it("blocks constructor chain escape", () => {
      expect(() =>
        evaluateExpression(
          "[].constructor.constructor('return this.process.env')()",
          {},
          [],
          [],
        ),
      ).toThrow(); // blocked by regex (.constructor)
    });

    it("blocks this.process (process is shadowed, this has safe context)", () => {
      const result = evaluateExpression("typeof this.process", {}, [], []);
      expect(result).toBe("undefined");
    });

    it("blocks arguments.callee introspection", () => {
      expect(() => evaluateExpression("typeof arguments.callee", {}, [], [])).toThrow();
    });

    it("blocks indirect eval via array", () => {
      // [eval][0]('1+1') — eval is shadowed so this fails
      expect(() =>
        evaluateExpression("[eval][0]('1+1')", {}, [], []),
      ).toThrow();
    });

    it("blocks process access even through variable tricks", () => {
      // Trying to reconstruct "process" string and use it
      const result = evaluateExpression("typeof process", {}, [], []);
      expect(result).toBe("undefined");
    });
  });

  // ─── Functional tests (foreach/filter use cases) ───────────────

  describe("foreach/filter expressions", () => {
    it("evaluates simple field access", () => {
      const item = { name: "alice", age: 30 };
      const result = evaluateExpression("item.name", { item }, ["item"], [item]);
      expect(result).toBe("alice");
    });

    it("evaluates object spread", () => {
      const item = { name: "alice" };
      const result = evaluateExpression(
        "{ ...item, processed: true }",
        { item },
        ["item"],
        [item],
      ) as any;
      expect(result.name).toBe("alice");
      expect(result.processed).toBe(true);
    });

    it("evaluates comparison expression", () => {
      const item = { age: 25, active: true };
      const result = evaluateExpression(
        "item.age >= 18 && item.active === true",
        { item },
        ["item"],
        [item],
      );
      expect(result).toBe(true);
    });

    it("evaluates ternary expression", () => {
      const item = { score: 85 };
      const result = evaluateExpression(
        "item.score >= 90 ? 'A' : item.score >= 80 ? 'B' : 'C'",
        { item },
        ["item"],
        [item],
      );
      expect(result).toBe("B");
    });

    it("evaluates with index parameter", () => {
      const item = { name: "alice" };
      const result = evaluateExpression(
        "{ ...item, position: index + 1 }",
        { item, index: 0 },
        ["item", "index"],
        [item, 0],
      ) as any;
      expect(result.position).toBe(1);
    });

    it("evaluates template literal", () => {
      const item = { first: "Alice", last: "Smith" };
      const result = evaluateExpression(
        "`${item.first} ${item.last}`",
        { item },
        ["item"],
        [item],
      );
      expect(result).toBe("Alice Smith");
    });

    it("evaluates array destructuring / filter pattern", () => {
      const item = { tags: ["a", "b", "c"] };
      const result = evaluateExpression(
        "item.tags.includes('b')",
        { item },
        ["item"],
        [item],
      );
      expect(result).toBe(true);
    });

    it("evaluates numeric operations", () => {
      const item = { price: 100, tax: 0.21 };
      const result = evaluateExpression(
        "Math.round(item.price * (1 + item.tax) * 100) / 100",
        { item },
        ["item"],
        [item],
      );
      expect(result).toBe(121);
    });
  });

  // ─── Caching ──────────────────────────────────────────────────

  describe("expression caching", () => {
    it("caches compiled functions and produces correct results on reuse", () => {
      clearExpressionCache();
      const r1 = evaluateExpression("item.a + item.b", { item: { a: 1, b: 2 } }, ["item"], [{ a: 1, b: 2 }]);
      const r2 = evaluateExpression("item.a + item.b", { item: { a: 3, b: 4 } }, ["item"], [{ a: 3, b: 4 }]);
      expect(r1).toBe(3);
      expect(r2).toBe(7);
    });
  });

  // ─── Error handling ───────────────────────────────────────────

  describe("error handling", () => {
    it("throws ExpressionSandboxError for invalid syntax", () => {
      expect(() => evaluateExpression("{{invalid}}", {}, [], [])).toThrow(ExpressionSandboxError);
    });

    it("throws ExpressionSandboxError for runtime errors", () => {
      expect(() =>
        evaluateExpression("item.foo.bar", { item: { foo: null } }, ["item"], [{ foo: null }]),
      ).toThrow(ExpressionSandboxError);
    });

    it("includes expression in error", () => {
      try {
        evaluateExpression("Bun.file('x')", {}, [], []);
      } catch (err: any) {
        expect(err).toBeInstanceOf(ExpressionSandboxError);
        expect(err.expression).toBe("Bun.file('x')");
      }
    });
  });
});
