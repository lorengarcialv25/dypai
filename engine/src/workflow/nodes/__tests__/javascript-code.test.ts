import { describe, it, expect } from "bun:test";
import { mockContext } from "./helpers";
import { executeCodeBlock, CodeSandboxError } from "../../../core/sandbox";
import type { CodeBlockContext } from "../../../core/sandbox";

// ─── Helper ──────────────────────────────────────────────────────────

function baseCtx(overrides: Partial<CodeBlockContext> = {}): CodeBlockContext {
    return {
      data: "data" in overrides ? overrides.data! : { value: 42 },
      ...("input" in overrides ? { input: overrides.input } : {}),
      nodes: "nodes" in overrides ? overrides.nodes! : {},
    user: "user" in overrides ? overrides.user! : { id: "u1", email: "test@test.com", role: "user" },
    env: "env" in overrides ? overrides.env! : {},
    secrets: "secrets" in overrides ? overrides.secrets! : {},
  };
}

// ═══════════════════════════════════════════════════════════════════════
// 1. Basic execution
// ═══════════════════════════════════════════════════════════════════════

describe("JavaScript Code Node — basic execution", () => {
  it("runs a simple main(data) and returns result", async () => {
    const code = `function main(data) { return { doubled: data.value * 2 }; }`;
    const result = await executeCodeBlock(code, baseCtx());
    expect(result.output).toEqual({ doubled: 84 });
  });

  it("supports async main()", async () => {
    const code = `async function main(data) { return { ok: true }; }`;
    const result = await executeCodeBlock(code, baseCtx());
    expect(result.output).toEqual({ ok: true });
  });

  it("supports arrow function assignment", async () => {
    const code = `const main = (data) => ({ sum: data.a + data.b });`;
    const result = await executeCodeBlock(code, baseCtx({ data: { a: 3, b: 7 } }));
    expect(result.output).toEqual({ sum: 10 });
  });

  it("supports agent-first main(ctx) without breaking legacy data", async () => {
    const code = `function main(ctx) {
      return { requestDate: ctx.input.date, previousTotal: ctx.nodes.previous.total, hasNow: typeof ctx.now === "string" };
    }`;
    const result = await executeCodeBlock(code, baseCtx({
      data: { total: 9 },
      input: { date: "2026-06-08" },
      nodes: { previous: { total: 12 } },
    }));
    expect(result.output).toEqual({ requestDate: "2026-06-08", previousTotal: 12, hasNow: true });
  });

  it("exposes automation metadata from the schedule payload on ctx.automation", async () => {
    const code = `function main(ctx) {
      return {
        filePath: ctx.automation.files.declaration_es.storage_path,
        hash: ctx.automation.files.declaration_es.file_sha256,
      };
    }`;
    const result = await executeCodeBlock(code, baseCtx({
      input: {
        __automation__: {
          files: {
            declaration_es: {
              storage_path: "automations/sample/declaration/file.pdf",
              file_sha256: "abc123",
            },
          },
        },
      },
    }));
    expect(result.output).toEqual({
      filePath: "automations/sample/declaration/file.pdf",
      hash: "abc123",
    });
  });

  it("keeps main(data) on the legacy first argument", async () => {
    const code = `function main(data) { return { value: data.value, hasInput: data.date !== undefined }; }`;
    const result = await executeCodeBlock(code, baseCtx({
      data: { value: 42 },
      input: { date: "2026-06-08" },
    }));
    expect(result.output).toEqual({ value: 42, hasInput: false });
  });

  it("can return primitives (string, number, null)", async () => {
    const r1 = await executeCodeBlock(`function main() { return 42; }`, baseCtx());
    expect(r1.output).toBe(42);

    const r2 = await executeCodeBlock(`function main() { return "hello"; }`, baseCtx());
    expect(r2.output).toBe("hello");

    const r3 = await executeCodeBlock(`function main() { return null; }`, baseCtx());
    expect(r3.output).toBeNull();
  });

  it("can return arrays", async () => {
    const code = `function main(data) { return data.items.map(x => x * 2); }`;
    const result = await executeCodeBlock(code, baseCtx({ data: { items: [1, 2, 3] } }));
    expect(result.output).toEqual([2, 4, 6]);
  });

  it("can use standard built-ins (Math, Date, JSON, RegExp, etc.)", async () => {
    const code = `function main(data) {
      return {
        pi: Math.PI,
        parsed: JSON.parse('{"a":1}'),
        match: /^hello/.test("hello world"),
        encoded: encodeURIComponent("a b"),
        isNum: !isNaN(42),
      };
    }`;
    const result = await executeCodeBlock(code, baseCtx());
    expect(result.output).toEqual({
      pi: Math.PI,
      parsed: { a: 1 },
      match: true,
      encoded: "a%20b",
      isNum: true,
    });
  });

  it("can use Map and Set (VM-internal)", async () => {
    const code = `function main() {
      const m = new Map([["a", 1]]);
      const s = new Set([1, 2, 2]);
      return { mapSize: m.size, setSize: s.size };
    }`;
    const result = await executeCodeBlock(code, baseCtx());
    expect(result.output).toEqual({ mapSize: 1, setSize: 2 });
  });

  it("can use atob/btoa", async () => {
    const code = `function main() {
      const encoded = btoa("hello");
      return { encoded, decoded: atob(encoded) };
    }`;
    const result = await executeCodeBlock(code, baseCtx());
    expect(result.output).toEqual({ encoded: "aGVsbG8=", decoded: "hello" });
  });

  it("can use structuredClone for deep copy", async () => {
    const code = `function main(data) {
      const copy = structuredClone(data);
      copy.nested.x = 999;
      return { original: data.nested.x, cloned: copy.nested.x };
    }`;
    const result = await executeCodeBlock(code, baseCtx({ data: { nested: { x: 1 } } }));
    expect(result.output).toEqual({ original: 1, cloned: 999 });
  });

  it("supports Promise and async/await patterns", async () => {
    const code = `async function main(data) {
      const results = await Promise.all([
        Promise.resolve(1),
        Promise.resolve(2),
        Promise.resolve(3),
      ]);
      return { sum: results.reduce((a, b) => a + b, 0) };
    }`;
    const result = await executeCodeBlock(code, baseCtx());
    expect(result.output).toEqual({ sum: 6 });
  });
});

// ═══════════════════════════════════════════════════════════════════════
// 2. Workflow context access
// ═══════════════════════════════════════════════════════════════════════

describe("JavaScript Code Node — workflow context", () => {
  it("accesses previous node results via ctx.nodes", async () => {
    const code = `function main(data, { nodes }) {
      return { total: nodes.fetch_orders.total, name: nodes.get_user.name };
    }`;
    const result = await executeCodeBlock(code, baseCtx({
      nodes: {
        fetch_orders: { total: 150 },
        get_user: { name: "Alice" },
      },
    }));
    expect(result.output).toEqual({ total: 150, name: "Alice" });
  });

  it("accesses user info via ctx.user", async () => {
    const code = `function main(data, { user }) {
      return { id: user.id, email: user.email, role: user.role };
    }`;
    const result = await executeCodeBlock(code, baseCtx({
      user: { id: "u42", email: "alice@example.com", role: "admin" },
    }));
    expect(result.output).toEqual({ id: "u42", email: "alice@example.com", role: "admin" });
  });

  it("accesses env vars via ctx.env", async () => {
    const code = `function main(data, { env }) {
      return { rate: parseFloat(env.TAX_RATE), region: env.REGION };
    }`;
    const result = await executeCodeBlock(code, baseCtx({
      env: { TAX_RATE: "0.21", REGION: "EU" },
    }));
    expect(result.output).toEqual({ rate: 0.21, region: "EU" });
  });

  it("handles null user (public endpoint)", async () => {
    const code = `function main(data, { user }) { return { isPublic: user === null }; }`;
    const result = await executeCodeBlock(code, baseCtx({ user: null }));
    expect(result.output).toEqual({ isPublic: true });
  });

  it("nodes are frozen (read-only)", async () => {
    const code = `function main(data, { nodes }) {
      try { nodes.new_key = "hacked"; } catch(e) { return { frozen: true }; }
      return { frozen: false };
    }`;
    const result = await executeCodeBlock(code, baseCtx({ nodes: { a: 1 } }));
    expect(result.output).toEqual({ frozen: true });
  });

  it("exposes original request via input even when data is previous node output", async () => {
    const code = `function main(data, { input }) {
      return { dataDate: data.date, inputDate: input.date };
    }`;
    const result = await executeCodeBlock(code, baseCtx({
      data: { bookings: [1, 2] },
      input: { date: "2026-06-05" },
    }));
    expect(result.output).toEqual({
      dataDate: undefined,
      inputDate: "2026-06-05",
    });
  });

  it("supports main({ input, nodes }) destructured-context signature", async () => {
    const code = `async function main({ input, nodes }) {
      return { date: input.date, count: (nodes.rooms || []).length };
    }`;
    const result = await executeCodeBlock(code, baseCtx({
      data: { bookings: [1] },
      input: { date: "2026-06-05" },
      nodes: { rooms: [{ id: 1 }, { id: 2 }] },
    }));
    expect(result.output).toEqual({ date: "2026-06-05", count: 2 });
  });

  it("passes the full context to a single non-destructured param named ctx", async () => {
    const code = `async function main(ctx) {
      return { date: ctx.input.date, count: (ctx.nodes.rooms || []).length };
    }`;
    const result = await executeCodeBlock(code, baseCtx({
      data: { bookings: [1] },
      input: { date: "2026-06-05" },
      nodes: { rooms: [{ id: 1 }, { id: 2 }] },
    }));
    expect(result.output).toEqual({ date: "2026-06-05", count: 2 });
  });

  it("passes the full context to an arrow function with a single ctx param", async () => {
    const code = `const main = (ctx) => ({ date: ctx.input.date });`;
    const result = await executeCodeBlock(code, baseCtx({
      data: { bookings: [1] },
      input: { date: "2026-06-05" },
    }));
    expect(result.output).toEqual({ date: "2026-06-05" });
  });

  it("keeps legacy main(data): a single param named data still receives data", async () => {
    const code = `function main(data) { return { bookings: data.bookings }; }`;
    const result = await executeCodeBlock(code, baseCtx({
      data: { bookings: [1, 2, 3] },
      input: { date: "2026-06-05" },
    }));
    expect(result.output).toEqual({ bookings: [1, 2, 3] });
  });

  it("keeps legacy behaviour for any other single param name (e.g. payload -> data)", async () => {
    const code = `function main(payload) { return { bookings: payload.bookings }; }`;
    const result = await executeCodeBlock(code, baseCtx({
      data: { bookings: [9] },
      input: { date: "2026-06-05" },
    }));
    expect(result.output).toEqual({ bookings: [9] });
  });

  it("exposes ctx.now as ISO timestamp string", async () => {
    const code = `function main({ now }) { return { now }; }`;
    const result = await executeCodeBlock(code, baseCtx());
    expect(typeof (result.output as { now: string }).now).toBe("string");
    expect((result.output as { now: string }).now).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// 3. Console capture
// ═══════════════════════════════════════════════════════════════════════

describe("JavaScript Code Node — console capture", () => {
  it("captures console.log calls", async () => {
    const code = `function main(data) {
      console.log("hello", 42);
      console.warn("warning!");
      console.error("oops");
      return "done";
    }`;
    const result = await executeCodeBlock(code, baseCtx());
    expect(result.output).toBe("done");
    expect(result.logs).toHaveLength(3);
    expect(result.logs[0]).toEqual({ level: "log", args: ["hello", 42] });
    expect(result.logs[1]).toEqual({ level: "warn", args: ["warning!"] });
    expect(result.logs[2]).toEqual({ level: "error", args: ["oops"] });
  });

  it("limits console logs to maxConsoleLogs", async () => {
    const code = `function main() {
      for (let i = 0; i < 100; i++) console.log(i);
      return "done";
    }`;
    const result = await executeCodeBlock(code, baseCtx(), { maxConsoleLogs: 5 });
    expect(result.logs).toHaveLength(5);
  });

  it("captures objects in console.log", async () => {
    const code = `function main() {
      console.log({ name: "test", items: [1, 2] });
      return null;
    }`;
    const result = await executeCodeBlock(code, baseCtx());
    expect(result.logs[0].args[0]).toEqual({ name: "test", items: [1, 2] });
  });
});

// ═══════════════════════════════════════════════════════════════════════
// 4. Security — realm isolation
// ═══════════════════════════════════════════════════════════════════════

describe("JavaScript Code Node — security", () => {
  it("cannot access process", async () => {
    const code = `function main() { return typeof process; }`;
    const result = await executeCodeBlock(code, baseCtx());
    expect(result.output).toBe("undefined");
  });

  it("cannot access process.env (regex pre-check)", async () => {
    const code = `function main() { return process.env.SECRET; }`;
    await expect(executeCodeBlock(code, baseCtx())).rejects.toThrow(/process\.env/);
  });

  it("cannot access fetch", async () => {
    const code = `function main() { return typeof fetch; }`;
    const result = await executeCodeBlock(code, baseCtx());
    expect(result.output).toBe("undefined");
  });

  it("cannot access Bun", async () => {
    const code = `function main() { return typeof Bun; }`;
    const result = await executeCodeBlock(code, baseCtx());
    expect(result.output).toBe("undefined");
  });

  it("cannot use require()", async () => {
    const code = `function main() { const fs = require("fs"); return fs; }`;
    await expect(executeCodeBlock(code, baseCtx())).rejects.toThrow(/require/);
  });

  it("cannot use dynamic import()", async () => {
    const code = `async function main() { const m = await import("fs"); return m; }`;
    await expect(executeCodeBlock(code, baseCtx())).rejects.toThrow(/import/);
  });

  it("cannot access globalThis.process (sandbox has no dangerous globals)", async () => {
    const code = `function main() {
      return {
        hasProcess: typeof globalThis.process !== "undefined",
        hasFetch: typeof globalThis.fetch !== "undefined",
        hasBun: typeof globalThis.Bun !== "undefined",
      };
    }`;
    const result = await executeCodeBlock(code, baseCtx());
    expect(result.output).toEqual({ hasProcess: false, hasFetch: false, hasBun: false });
  });

  it("cannot escape via constructor chain to access process", async () => {
    // `.constructor` on a host-realm object (URL, TextEncoder, the helpers, …)
    // is the host `Function`, which reaches the host `process`. We block any
    // `.constructor` access at sanitize time (regex + AST static-reject) so the
    // exploit never runs — stronger than relying on the VM realm alone, and
    // consistent with the expression sandbox.
    const code = `function main() {
      const fn = (function(){}).constructor("return typeof process");
      return fn();
    }`;
    await expect(executeCodeBlock(code, baseCtx())).rejects.toThrow(CodeSandboxError);
  });

  it("cannot access setTimeout/setInterval", async () => {
    const code = `function main() {
      return { st: typeof setTimeout, si: typeof setInterval };
    }`;
    const result = await executeCodeBlock(code, baseCtx());
    expect(result.output).toEqual({ st: "undefined", si: "undefined" });
  });

  it("cannot access XMLHttpRequest or WebSocket", async () => {
    const code = `function main() {
      return { xhr: typeof XMLHttpRequest, ws: typeof WebSocket };
    }`;
    const result = await executeCodeBlock(code, baseCtx());
    expect(result.output).toEqual({ xhr: "undefined", ws: "undefined" });
  });

  it("cannot read system env vars via any known trick", async () => {
    // process.env is blocked by regex, but also doesn't exist in VM
    // Try various escalation paths
    const code = `function main() {
      const checks = {};
      try { checks.process = typeof process; } catch(e) { checks.process = "error"; }
      try { checks.Bun = typeof Bun; } catch(e) { checks.Bun = "error"; }
      try { checks.Deno = typeof Deno; } catch(e) { checks.Deno = "error"; }
      try { checks.global = typeof global; } catch(e) { checks.global = "error"; }
      try { checks.window = typeof window; } catch(e) { checks.window = "error"; }
      return checks;
    }`;
    const result = await executeCodeBlock(code, baseCtx());
    const checks = result.output as Record<string, string>;
    expect(checks.process).toBe("undefined");
    expect(checks.Bun).toBe("undefined");
    expect(checks.Deno).toBe("undefined");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// 5. Timeout & error handling
// ═══════════════════════════════════════════════════════════════════════

describe("JavaScript Code Node — timeout & errors", () => {
  it("kills infinite loops via timeout", async () => {
    const code = `function main() { while(true) {} }`;
    await expect(
      executeCodeBlock(code, baseCtx(), { timeout: 200 }),
    ).rejects.toThrow(/timed out/i);
  });

  it("kills infinite recursion", async () => {
    const code = `function main() { return main(); }`;
    await expect(
      executeCodeBlock(code, baseCtx(), { timeout: 500 }),
    ).rejects.toThrow(); // Either timeout or stack overflow
  });

  it("throws on syntax error", async () => {
    const code = `function main( { return }`;
    await expect(executeCodeBlock(code, baseCtx())).rejects.toThrow(/syntax/i);
  });

  it("throws if main is not defined", async () => {
    const code = `const x = 42;`;
    await expect(executeCodeBlock(code, baseCtx())).rejects.toThrow(/main/i);
  });

  it("throws on empty code", async () => {
    await expect(executeCodeBlock("", baseCtx())).rejects.toThrow(/empty/i);
    await expect(executeCodeBlock("   ", baseCtx())).rejects.toThrow(/empty/i);
  });

  it("propagates user errors with message", async () => {
    const code = `function main() { throw new Error("custom error"); }`;
    await expect(executeCodeBlock(code, baseCtx())).rejects.toThrow("custom error");
  });

  it("rejects circular references in output", async () => {
    const code = `function main() {
      const obj = { a: 1 };
      obj.self = obj;
      return obj;
    }`;
    await expect(executeCodeBlock(code, baseCtx())).rejects.toThrow(/circular|cyclic/i);
  });

  it("clamps timeout to valid range", async () => {
    // timeout below 100ms gets clamped to 100
    const code = `function main() { return "ok"; }`;
    const result = await executeCodeBlock(code, baseCtx(), { timeout: 10 });
    expect(result.output).toBe("ok");

    // timeout above 30000ms gets clamped to 30000
    const result2 = await executeCodeBlock(code, baseCtx(), { timeout: 999999 });
    expect(result2.output).toBe("ok");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// 6. Node integration (via mockContext)
// ═══════════════════════════════════════════════════════════════════════

describe("JavaScript Code Node — node integration", () => {
  it("marks code with raw renderMode so JS template literals are not rendered as workflow placeholders", async () => {
    const { JavaScriptCodeNode } = await import("../javascript-code");
    const codeParam = JavaScriptCodeNode.parameters.find((p) => p.name === "code");
    expect(codeParam?.renderMode).toBe("raw");
  });

  it("loads and executes via node definition", async () => {
    const { JavaScriptCodeNode } = await import("../javascript-code");

    const nodesResults: Record<string, any> = { fetch_data: { items: [1, 2, 3] } };

    const ctx = mockContext(
      {
        code: `function main(data, { nodes }) {
          return { count: nodes.fetch_data.items.length, input: data.name };
        }`,
        input_data: { name: "test" },
        timeout_ms: 5000,
        env_vars: [],
      },
      { nodesResults },
    );

    const result = await JavaScriptCodeNode.run(ctx);
    expect(result).toEqual({ count: 3, input: "test" });
  });

  it("falls back to previous node output if input_data is empty", async () => {
    const { JavaScriptCodeNode } = await import("../javascript-code");

    const nodesResults: Record<string, any> = { prev_node: { items: [10, 20] } };

    const ctx = mockContext(
      {
        code: `function main(data) { return { sum: data.items.reduce((a,b) => a+b, 0) }; }`,
        input_data: {},
        timeout_ms: 5000,
        env_vars: [],
      },
      { nodesResults, initialData: { date: "2026-06-05" } },
    );

    const result = await JavaScriptCodeNode.run(ctx);
    expect(result).toEqual({ sum: 30 });
  });

  it("exposes ctx.input as original request when previous nodes exist", async () => {
    const { JavaScriptCodeNode } = await import("../javascript-code");

    const nodesResults: Record<string, any> = {
      rooms: { rooms: [{ id: 1 }] },
      bookings: { bookings: [{ id: 10 }] },
    };

    const ctx = mockContext(
      {
        code: `function main(data, { input, nodes }) {
          return {
            dataHasDate: data.date !== undefined,
            inputDate: input.date,
            roomCount: (nodes.rooms?.rooms || []).length,
          };
        }`,
        input_data: {},
        timeout_ms: 5000,
        env_vars: [],
      },
      { nodesResults, initialData: { date: "2026-06-05" } },
    );

    const result = await JavaScriptCodeNode.run(ctx);
    expect(result).toEqual({
      dataHasDate: false,
      inputDate: "2026-06-05",
      roomCount: 1,
    });
  });

  it("passes env_vars collection to ctx.env", async () => {
    const { JavaScriptCodeNode } = await import("../javascript-code");

    const ctx = mockContext({
      code: `function main(data, { env }) { return { rate: env.TAX_RATE }; }`,
      input_data: {},
      timeout_ms: 5000,
      env_vars: [
        { key: "TAX_RATE", value: "0.21" },
        { key: "REGION", value: "EU" },
      ],
    });

    const result = await JavaScriptCodeNode.run(ctx);
    expect(result).toEqual({ rate: "0.21" });
  });

  it("validates missing main function", async () => {
    const { JavaScriptCodeNode } = await import("../javascript-code");
    const issues = JavaScriptCodeNode.validate!({ code: "const x = 1;", timeout_ms: 5000 });
    expect(issues.length).toBeGreaterThan(0);
    expect(issues[0].error).toBe("invalid_parameter");
  });

  it("validates timeout range", async () => {
    const { JavaScriptCodeNode } = await import("../javascript-code");
    const issues = JavaScriptCodeNode.validate!({ code: "function main(){}", timeout_ms: 999999 });
    expect(issues.length).toBeGreaterThan(0);
  });

  it("does not treat a generated-code placeholder as executable JavaScript", async () => {
    const { JavaScriptCodeNode } = await import("../javascript-code");
    const issues = JavaScriptCodeNode.validate!({ code: "${nodes.gen.code}", timeout_ms: 5000 });
    expect(issues.length).toBeGreaterThan(0);
    expect(issues[0].error).toBe("invalid_parameter");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Project secrets (ctx.secrets) — resolución por nombre + compat hacia atrás
// ═══════════════════════════════════════════════════════════════════════

describe("JavaScript Code Node — project secrets (ctx.secrets)", () => {
  it("exposes secrets via destructured ctx param", async () => {
    const code = `function main(data, { secrets }) { return secrets.API_KEY; }`;
    const result = await executeCodeBlock(code, baseCtx({ secrets: { API_KEY: "sk-123" } }));
    expect(result.output).toBe("sk-123");
  });

  it("exposes secrets via ctx.secrets", async () => {
    const code = `function main(data, ctx) { return ctx.secrets.TOKEN; }`;
    const result = await executeCodeBlock(code, baseCtx({ secrets: { TOKEN: "abc" } }));
    expect(result.output).toBe("abc");
  });

  it("defaults to an empty secrets object when none provided", async () => {
    const code = `function main(data, ctx) {
      return { hasObj: typeof ctx.secrets === "object" && ctx.secrets !== null, missing: ctx.secrets.NOPE ?? "undef" };
    }`;
    const result = await executeCodeBlock(code, baseCtx());
    expect(result.output).toEqual({ hasObj: true, missing: "undef" });
  });

  it("secrets object is frozen (user code cannot mutate it)", async () => {
    const code = `function main(data, { secrets }) {
      let threw = false;
      try { secrets.HACK = "x"; } catch (e) { threw = true; }
      return { threw, value: secrets.HACK ?? "still-absent" };
    }`;
    const result = await executeCodeBlock(code, baseCtx({ secrets: { A: "1" } }));
    expect(result.output).toEqual({ threw: true, value: "still-absent" });
  });

  // ── Regresión backward-compat: NO inyectamos un `const secrets` suelto ──
  it("does NOT break existing code with a top-level `const secrets`", async () => {
    const code = `const secrets = { local: true };
    function main() { return secrets.local; }`;
    const result = await executeCodeBlock(code, baseCtx({ secrets: { API_KEY: "should-not-leak" } }));
    expect(result.output).toBe(true);
  });

  it("does NOT break existing code with a top-level `let secrets`", async () => {
    const code = `let secrets = 5;
    function main() { return secrets + 1; }`;
    const result = await executeCodeBlock(code, baseCtx({ secrets: { X: "y" } }));
    expect(result.output).toBe(6);
  });
});
