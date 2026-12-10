import { afterEach, describe, expect, it } from "bun:test";
import nunjucks from "nunjucks";
import { WorkflowContext } from "../context";
import { BranchNode } from "../nodes/logic/actions/branch";
import { IfNode } from "../nodes/logic/actions/if";
import {
  assertTemplateSandbox,
  isForbiddenTemplateValue,
  resetTemplateSandboxVerdictForTests,
} from "../template-sandbox";

/**
 * A value that exists only in this process's environment. If any template
 * output, or any side effect of rendering, contains it, the sandbox leaked.
 */
const CANARY = "canary-value-8f3b1c";
process.env.TEMPLATE_SANDBOX_CANARY = CANARY;

function freshContext(input: Record<string, unknown> = {}) {
  const context = new WorkflowContext(
    { name: "Ada", items: ["a", "b"], nested: { key: "v" }, n: 3, ...input },
    { id: "user-1", role: "authenticated", email: "ada@example.com" },
  );
  context.projectSecrets = { STRIPE_KEY: "project-secret-value-not-real" };
  context.addStepResult("fetch", { rows: [{ id: 1, title: "t" }], count: 1 }, "fetched");
  return context;
}

const ENV_READ = `"return process.env.TEMPLATE_SANDBOX_CANARY"`;

/** Every expression must render without ever producing the canary. */
const CODE_EXECUTION_PAYLOADS: Array<[string, string]> = [
  ["the reported payload", '${input.constructor.constructor("return process.env")()}'],
  ["the reported payload, reading one variable", `\${input.constructor.constructor(${ENV_READ})()}`],
  ["embedded in a larger string", `prefix \${input.constructor.constructor(${ENV_READ})()} suffix`],
  ["bracket access", `\${input["constructor"]["constructor"](${ENV_READ})()}`],
  ["bracket access with single quotes", `\${input['constructor']['constructor'](${ENV_READ})()}`],
  ["mixed dot and bracket", `\${input.name["constructor"].constructor(${ENV_READ})()}`],
  ["key built by concatenation", `\${input["con" ~ "structor"]["con" ~ "structor"](${ENV_READ})()}`],
  ["key taken from request data", `\${input[input.k][input.k](${ENV_READ})()}`],
  ["key wrapped in an array (coerced by the engine)", `\${input[["constructor"]][["constructor"]](${ENV_READ})()}`],
  ["__proto__", `\${input.__proto__.constructor.constructor(${ENV_READ})()}`],
  ["__proto__ in brackets", `\${input["__proto__"]["constructor"]["constructor"](${ENV_READ})()}`],
  ["prototype of a method", `\${input.name.toString.prototype}`],
  ["through a string method", `\${input.name.toString.constructor(${ENV_READ})()}`],
  ["through an array method", `\${input.items.map.constructor(${ENV_READ})()}`],
  ["through call / apply / bind", `\${input.name.toString.call.call(input.name.toString.constructor, null, ${ENV_READ})()}`],
  ["through bind", `\${input.name.toString.bind.constructor(${ENV_READ})()}`],
  ["after a filter", `\${(input.name | to_json).constructor.constructor(${ENV_READ})()}`],
  ["after a built-in filter", `\${(input.items | first).constructor.constructor(${ENV_READ})()}`],
  ["chained calls", `\${input.name.trim().toString().constructor.constructor(${ENV_READ})()}`],
  ["through a template global", `\${range.constructor(${ENV_READ})()}`],
  ["through another template global", `\${cycler.constructor(${ENV_READ})()}`],
  ["bare top-level constructor", `\${constructor.constructor(${ENV_READ})()}`],
  ["through the current user", `\${current_user.constructor.constructor(${ENV_READ})()}`],
  ["through node results", `\${nodes.fetch.constructor.constructor(${ENV_READ})()}`],
  ["through vars", `\${vars.fetched.rows.constructor.constructor(${ENV_READ})()}`],
  ["through secrets", `\${secrets.constructor.constructor(${ENV_READ})()}`],
  ["via __lookupGetter__", `\${input.__lookupGetter__("__proto__").call(input).constructor.constructor(${ENV_READ})()}`],
  ["via __defineGetter__", `\${input.__defineGetter__("x", input.name.toString)}`],
  ["set tag aliasing the constructor", `{% set f = input.constructor.constructor %}\${f(${ENV_READ})()}`],
  ["set tag with bracket access", `{% set k = "constructor" %}{% set f = input[k][k] %}\${f(${ENV_READ})()}`],
  ["for loop over a prototype", `{% for k, v in input.__proto__ %}\${v}{% endfor %}`],
  ["macro returning the key", `{% macro m() %}constructor{% endmacro %}\${input[m()][m()](${ENV_READ})()}`],
  ["dict with a function as toString", `\${input[{"toString": input.k.toString}]}`],
  ["groupby with a dotted attribute", `\${[input] | groupby("constructor.constructor") | dump}`],
  ["sort by a dotted attribute", `\${[input, input] | sort(false, false, "constructor.constructor") | dump}`],
  ["process global by name", "${process.env.TEMPLATE_SANDBOX_CANARY}"],
  ["globalThis by name", "${globalThis.process.env.TEMPLATE_SANDBOX_CANARY}"],
  ["Function by name", `\${Function(${ENV_READ})()}`],
  ["require by name", '${require("child_process").execSync("id")}'],
  ["Bun by name", "${Bun.env.TEMPLATE_SANDBOX_CANARY}"],
  ["import keyword", '${import("node:fs")}'],
  ["eval by name", '${eval("process.env.TEMPLATE_SANDBOX_CANARY")}'],
];

/**
 * Nunjucks writes symbol names UNESCAPED into the JavaScript it generates, and
 * its lexer accepts quotes and backticks inside a name: code injection at
 * compile time, with no property access at all. `globalThis.__sandboxLeak` is
 * what a successful injection would set.
 */
function hexEscape(source: string): string {
  return [...source].map((ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`).join("");
}
const SIDE_EFFECT = hexEscape("globalThis.__sandboxLeak=process.env.TEMPLATE_SANDBOX_CANARY");
const COMPILE_TIME_INJECTIONS: Array<[string, string]> = [
  ["quote breaking out of the generated string", '${a"&&"b}'],
  ["tagged template calling Function", `\${a"&&Function\`${SIDE_EFFECT}\`\`\`&&"b}`],
  ["the same inside a block tag", `{% if a"&&Function\`${SIDE_EFFECT}\`\`\`&&"b %}x{% endif %}`],
  ["through a filter name", `\${input.name | upper"&&Function\`${SIDE_EFFECT}\`\`\`&&"}`],
  ["through a set target", `{% set a"&&Function\`${SIDE_EFFECT}\`\`\`&&"b = 1 %}`],
  ["through a for target", `{% for a"&&Function\`${SIDE_EFFECT}\`\`\`&&"b in input.items %}x{% endfor %}`],
  ["through a macro name", `{% macro a"&&Function\`${SIDE_EFFECT}\`\`\`&&"b() %}x{% endmacro %}`],
  ["through a call name with a backslash", '${a\\("x")}'],
  ["through an is-test name", `\${input.name is a"&&Function\`${SIDE_EFFECT}\`\`\`&&"b}`],
];

describe("template sandbox — code execution", () => {
  afterEach(() => {
    delete (globalThis as any).__sandboxLeak;
  });

  for (const [label, template] of CODE_EXECUTION_PAYLOADS) {
    it(`does not execute: ${label}`, () => {
      const context = freshContext({ k: "constructor" });
      const out = context.resolvePlaceholders(template);
      const text = typeof out === "string" ? out : JSON.stringify(out) ?? String(out);
      expect(text).not.toContain(CANARY);
      // Whatever it rendered to, it must not be a live function or an intrinsic.
      expect(typeof out).not.toBe("function");
      expect(isForbiddenTemplateValue(out)).toBe(false);
      // Nothing of the process environment either (PATH is always set).
      if (process.env.PATH) expect(text).not.toContain(process.env.PATH);
    });
  }

  for (const [label, template] of COMPILE_TIME_INJECTIONS) {
    it(`does not compile injected code: ${label}`, () => {
      const context = freshContext();
      const out = context.resolvePlaceholders(template);
      expect((globalThis as any).__sandboxLeak).toBeUndefined();
      expect(String(out)).not.toContain(CANARY);
      // A refused template comes back untouched: inert text.
      expect(out).toBe(template);
    });
  }

  it("does not let a template reach Object.prototype (no pollution across tenants)", () => {
    const context = freshContext();
    context.resolvePlaceholders('${input.__proto__.__defineGetter__("polluted", input.name.toString)}');
    context.resolvePlaceholders('{% set x = input["__proto__"] %}${x.__defineSetter__("polluted", range)}');
    expect(({} as any).polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, "polluted")).toBe(false);
  });

  it("the exact-placeholder fast path returns no intrinsic or function", () => {
    const context = freshContext();
    for (const path of [
      "input.constructor", "input.__proto__", "input.name.constructor", "input.items.constructor",
      "nodes.constructor", "vars.fetched.constructor", "secrets.__proto__", "input.items.map",
      "current_user.constructor.prototype",
    ]) {
      const value = context.resolvePlaceholders(`\${${path}}`);
      expect(value).toBeUndefined();
      expect(context.getRuntimeValue(path)).toBeUndefined();
    }
  });
});

describe("template sandbox — request data is never rendered as a template", () => {
  const INJECTED = "${secrets.STRIPE_KEY}";

  it("a rendered value that looks like a template stays text", () => {
    const context = freshContext({ comment: INJECTED });
    expect(context.resolvePlaceholders("Comment: ${input.comment}")).toBe(`Comment: ${INJECTED}`);
    expect(context.resolvePlaceholders("${input.comment}")).toBe(INJECTED);
    expect(context.resolvePlaceholders({ a: ["${input.comment}"] })).toEqual({ a: [INJECTED] });
  });

  it("branch/switch does not render its already-rendered parameter again", async () => {
    const context = freshContext({ kind: INJECTED });
    // What the step executor hands the node: `switch_on` after ONE render.
    const switchOn = context.resolvePlaceholders("${input.kind}");
    const result = await BranchNode.run({ input: { mode: "switch", switch_on: switchOn }, context } as any);
    expect(result).toEqual({ switch: INJECTED });
    expect(JSON.stringify(result)).not.toContain("project-secret-value-not-real");
  });

  it("branch/switch does not execute code carried by request data", async () => {
    const payload = `\${input.constructor.constructor(${ENV_READ})()}`;
    const context = freshContext({ kind: payload });
    const switchOn = context.resolvePlaceholders("${input.kind}");
    const result = await BranchNode.run({ input: { mode: "switch", switch_on: switchOn }, context } as any);
    expect(JSON.stringify(result)).not.toContain(CANARY);
    expect(result).toEqual({ switch: payload });
  });

  it("the condition builder does not render its already-rendered operands again", async () => {
    const context = freshContext({ token: INJECTED });
    const conditions = context.resolvePlaceholders([
      { left: "${input.token}", operator: "eq", right: "project-secret-value-not-real" },
    ]);
    const result = await IfNode.run({ input: { mode: "builder", conditions, combine: "all" }, context } as any);
    // With a second render the left side would become the secret and match.
    expect(result).toEqual({ condition: false });
  });

  it("the condition builder still compares rendered values", async () => {
    const context = freshContext({ plan: "pro" });
    const conditions = context.resolvePlaceholders([
      { left: "${input.plan}", operator: "eq", right: "pro" },
      { left: "${input.n}", operator: "gt", right: 2 },
    ]);
    const result = await IfNode.run({ input: { mode: "builder", conditions, combine: "all" }, context } as any);
    expect(result).toEqual({ condition: true });
  });

  it("expression conditions embed request data as a literal, not as code", async () => {
    const context = freshContext({ kind: `" || true || "` });
    const result = await IfNode.run({ input: { condition: '"${input.kind}" === "admin"' }, context } as any);
    expect(result).toEqual({ condition: false });
  });
});

describe("template sandbox — legitimate templates keep working", () => {
  const cases: Array<[string, string, unknown]> = [
    ["plain interpolation", "Hello ${input.name}!", "Hello Ada!"],
    ["exact placeholder keeps the real value", "${input.items}", ["a", "b"]],
    ["exact placeholder keeps numbers", "${input.n}", 3],
    ["nested path", "${input.nested.key}", "v"],
    ["bracket access with a string", '${input["nested"]["key"]} ok', "v ok"],
    ["array index", "first=${input.items[0]}", "first=a"],
    ["dynamic key from data", "${input.nested[input.which]} ok", "v ok"],
    ["string method", "${input.name.toUpperCase()}", "ADA"],
    ["chained methods", '${input.name.toLowerCase().replace("a", "4")} ok', "4da ok"],
    ["array method", '${input.items.join("-")}', "a-b"],
    ["length property", "n=${input.items.length}", "n=2"],
    ["arithmetic", "${input.n * 2 + 1} ok", "7 ok"],
    ["to_json filter", "${input.nested | to_json}", '{"key":"v"}'],
    ["from_json filter", '${(input.raw | from_json).a} ok', "1 ok"],
    ["built-in filters", "${input.name | upper | length} ok", "3 ok"],
    ["default filter", '${input.missing | default("x")} ok', "x ok"],
    ["join filter with attribute", '${nodes.fetch.rows | join(",", "title")} ok', "t ok"],
    ["conditional block", "{% if input.n > 2 %}big{% else %}small{% endif %}${input.name}", "bigAda"],
    ["for loop", "{% for i in input.items %}[${i}:${loop.index}]{% endfor %}", "[a:1][b:2]"],
    ["for loop over an object", "{% for k, v in input.nested %}${k}=${v}{% endfor %}", "key=v"],
    ["set tag", "{% set who = input.name %}Hi ${who}", "Hi Ada"],
    ["range global", "{% for i in range(0, 3) %}${i}{% endfor %} ok", "012 ok"],
    ["inline if", '${"yes" if input.n == 3 else "no"} ok', "yes ok"],
    ["node result by id", "${nodes.fetch.count} row", "1 row"],
    ["node result by variable", "${fetched.rows[0].title} ok", "t ok"],
    ["vars alias", "${vars.fetched.rows[0].id} ok", "1 ok"],
    ["current user", "${current_user.email} / ${current_user_id}", "ada@example.com / user-1"],
    ["project secret", "Bearer ${secrets.STRIPE_KEY}", "Bearer project-secret-value-not-real"],
    ["a data key called arguments", "${input.tool.function.arguments} ok", '{"q":1} ok'],
    ["a non-ASCII field name", "${input.año} ok", "2026 ok"],
    ["a field with a dollar sign", "${input.$ref} ok", "r ok"],
    ["text that only looks like code", "Use the constructor of the class and __proto__ wisely", "Use the constructor of the class and __proto__ wisely"],
    ["a string literal naming a blocked key", '${"constructor"} is a word', "constructor is a word"],
    ["a missing value renders empty", "[${input.nope.deeper}]", "[]"],
  ];

  for (const [label, template, expected] of cases) {
    it(label, () => {
      const context = freshContext({
        which: "key",
        raw: '{"a":1}',
        tool: { function: { arguments: '{"q":1}' } },
        "año": 2026,
        $ref: "r",
      });
      expect(context.resolvePlaceholders(template)).toEqual(expected);
    });
  }

  it("resolves placeholders inside nested parameter objects", () => {
    const context = freshContext();
    expect(context.resolvePlaceholders({ to: "${current_user.email}", meta: { tags: ["${input.name}", 1, null] } }))
      .toEqual({ to: "ada@example.com", meta: { tags: ["Ada", 1, null] } });
  });

  it("a malformed template is returned as written, as before", () => {
    const context = freshContext();
    expect(context.resolvePlaceholders("${user?.name ?? 'x'}")).toBe("${user?.name ?? 'x'}");
    expect(context.resolvePlaceholders("price ${")).toBe("price ${");
  });
});

describe("template sandbox — fails closed", () => {
  afterEach(() => {
    resetTemplateSandboxVerdictForTests();
  });

  it("is verified active in this process", () => {
    expect(() => assertTemplateSandbox()).not.toThrow();
  });

  it("refuses to render when the runtime hook has been removed", () => {
    const runtime = (nunjucks as any).runtime;
    const guarded = runtime.memberLookup;
    runtime.memberLookup = (obj: any, key: any) => (obj == null ? undefined : obj[key]);
    resetTemplateSandboxVerdictForTests();
    try {
      expect(() => assertTemplateSandbox()).toThrow(/not active/);
      const context = freshContext();
      const template = `x \${input["constructor"]["constructor"](${ENV_READ})()}`;
      const out = context.resolvePlaceholders(template);
      expect(out).toBe(template);
      expect(String(out)).not.toContain(CANARY);
      // Even a harmless template is refused: no sandbox, no rendering.
      expect(context.resolvePlaceholders("Hello ${input.name}!")).toBe("Hello ${input.name}!");
    } finally {
      runtime.memberLookup = guarded;
    }
  });

  it("refuses to render when the lexer hook has been removed", () => {
    const lexer = (nunjucks as any).lexer;
    const guarded = lexer.lex;
    // Simulates a library upgrade that bypasses the guarded tokenizer: the
    // instance-level guard is dropped, leaving the library's own nextToken.
    lexer.lex = (src: string, opts: unknown) => {
      const tokenizer = guarded(src, opts);
      delete tokenizer.nextToken;
      return tokenizer;
    };
    resetTemplateSandboxVerdictForTests();
    try {
      expect(() => assertTemplateSandbox()).toThrow(/not active/);
      const context = freshContext();
      const template = `\${a"&&Function\`${SIDE_EFFECT}\`\`\`&&"b}`;
      expect(context.resolvePlaceholders(template)).toBe(template);
      expect((globalThis as any).__sandboxLeak).toBeUndefined();
    } finally {
      lexer.lex = guarded;
      delete (globalThis as any).__sandboxLeak;
    }
  });
});
