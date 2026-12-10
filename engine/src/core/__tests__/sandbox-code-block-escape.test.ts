import { describe, it, expect } from "bun:test";
import { executeCodeBlock, CodeSandboxError } from "../sandbox";

/**
 * Regression battery for the JS Code Node (executeCodeBlock) sandbox escape.
 *
 * The VM context injects host-realm objects (URL, TextEncoder, the db/http
 * helpers, …). Each carries the host `Function` via `.constructor`, so reaching
 * it is full RCE + `process.env` exfiltration. The fix combines:
 *   - static regex: `.constructor`, `.__proto__`, `.prototype`, `['constructor']`,
 *     `eval(`, `Function(`
 *   - AST computed-key guard: `x[k]` → `x[__dypaiSafeKey__(k)]`, throwing at
 *     runtime when the resolved key is `constructor` / `__proto__` / …
 *
 * These tests lock in: legit code (incl. URL/TextEncoder + computed keys) keeps
 * working, and every prototype-escape path throws before running.
 */

const baseCtx = () => ({
  data: { x: 1, price: 9, items: [{ active: true }, { active: false }, { active: true }] },
  input: { x: 1 },
  nodes: {},
  user: null,
  env: {},
});

describe("code block sandbox — legit code still runs", () => {
  const cases: Array<{ name: string; code: string; expected: unknown }> = [
    { name: "basic main(data)", code: "async function main(data){ return data.x + 1 }", expected: 2 },
    { name: "computed key read", code: "async function main(data){ const k='price'; return data[k] }", expected: 9 },
    { name: "array filter", code: "async function main(data){ return data.items.filter(i=>i.active).length }", expected: 2 },
    { name: "URL legit use", code: "async function main(){ return new URL('https://example.com/a').host }", expected: "example.com" },
    { name: "TextEncoder legit use", code: "async function main(){ return new TextEncoder().encode('hi').length }", expected: 2 },
    { name: "atob legit use", code: "async function main(){ return atob('aGk=') }", expected: "hi" },
    { name: "Object.keys + computed", code: "async function main(data){ const k='x'; return Object.keys({ [k]: 1 })[0] }", expected: "x" },
  ];

  for (const c of cases) {
    it(`runs: ${c.name}`, async () => {
      const result = await executeCodeBlock(c.code, baseCtx() as any, { timeout: 2000 });
      expect(result.output).toEqual(c.expected);
    });
  }
});

describe("code block sandbox — prototype escapes are blocked", () => {
  const exploits: Array<{ name: string; code: string }> = [
    { name: "static .constructor on host URL", code: "async function main(){ return URL.constructor('return typeof process')() }" },
    { name: "bracket-literal constructor", code: "async function main(){ return URL['constructor']['constructor']('return typeof process')() }" },
    { name: "string-concat computed constructor", code: "async function main(){ return URL['con'+'structor']('return typeof process')() }" },
    { name: "dynamic computed key resolving to constructor", code: "async function main(){ const k='con'+'structor'; return URL[k]('return typeof process')() }" },
    { name: "computed destructuring read of constructor", code: "async function main(){ const { ['con'+'structor']: c } = URL; return c('return typeof process')() }" },
    { name: "static destructuring read of constructor", code: "async function main(){ const { constructor: c } = URL; return c('return typeof process')() }" },
    { name: "static __proto__", code: "async function main(){ return ({}).__proto__ }" },
    { name: "bracket __proto__", code: "async function main(){ return ({})['__proto__'] }" },
    { name: "eval()", code: "async function main(){ return eval('typeof process') }" },
    { name: "Function() constructor", code: "async function main(){ return Function('return typeof process')() }" },
    { name: "import()", code: "async function main(){ return import('fs') }" },
    { name: "require()", code: "async function main(){ return require('fs') }" },
    {
      name: "descriptor/getter chain to host Function",
      code: `async function main(){
        const d = Object.getOwnPropertyDescriptor;
        const objectPrototype = d(Object, "pro" + "totype").value;
        const protoGetter = d(objectPrototype, "__pro" + "to__").get;
        const hostFunctionPrototype = protoGetter.call(URL);
        const HostFunction = d(hostFunctionPrototype, "con" + "structor").value;
        return HostFunction("return pro" + "cess")();
      }`,
    },
  ];

  for (const e of exploits) {
    it(`blocks: ${e.name}`, async () => {
      await expect(
        executeCodeBlock(e.code, baseCtx() as any, { timeout: 2000 }),
      ).rejects.toThrow(CodeSandboxError);
    });
  }
});
