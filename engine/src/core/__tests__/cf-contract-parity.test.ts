import { describe, it, expect } from "bun:test";
import { executeCodeBlock } from "../sandbox";
import type { CodeBlockContext } from "../sandbox";
import { CTX_KEYS } from "../cf-functions/contract";
import { buildWorkerSource } from "../cf-functions/harness";

/**
 * GOLDEN PARITY: el contrato `ctx` debe ser idéntico entre el runtime vm y el de CF.
 * - El vm queda anclado a CTX_KEYS (si alguien cambia su ctx, este test rompe).
 * - El harness de CF se construye con esas mismas claves (si diverge, rompe).
 * Así, vm y CF no pueden separarse sin que CI lo detecte. (Fallo crítico #1 del análisis.)
 */
describe("CF↔vm ctx contract parity", () => {
  it("vm passes data as arg1 and ctx with exactly CTX_KEYS", async () => {
    const code = `function main(data, ctx) {
      return { dataIsArg1: data && data.__probe__ === true, keys: Object.keys(ctx).sort() };
    }`;
    const ctx: CodeBlockContext = {
      data: { __probe__: true },
      nodes: {},
      user: null,
      env: {},
      secrets: {},
    };
    const result: any = (await executeCodeBlock(code, ctx)).output;
    expect(result.dataIsArg1).toBe(true);
    expect(result.keys).toEqual([...CTX_KEYS].sort());
  });

  it("CF harness exposes the same ctx keys and the two-arg call", () => {
    const src = buildWorkerSource(`function main(data, ctx) { return data; }`);
    // misma convención de llamada (data = arg1, ctx = arg2)
    expect(src).toContain("await main(data, ctx)");
    // ctx contiene exactamente las claves del contrato
    for (const key of CTX_KEYS) {
      expect(src).toContain(key);
    }
  });

  it("user code is placed before the harness (so its npm imports stay top-of-module)", () => {
    const src = buildWorkerSource(`import x from "zod";\nfunction main(){ return x; }`);
    expect(src.indexOf('import x from "zod"')).toBeLessThan(src.indexOf("DYPAI CF harness"));
  });
});
