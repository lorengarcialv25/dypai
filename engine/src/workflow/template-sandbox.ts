/**
 * template-sandbox.ts — hardening for the Nunjucks `${...}` placeholder engine.
 *
 * Nunjucks compiles every template to JavaScript and runs it in the engine
 * process with `new Function`. Out of the box that is NOT a sandbox for
 * untrusted templates, and in pool mode the process holds platform secrets:
 *
 *   1. Member access is plain `obj[key]`, so `x.constructor.constructor("…")()`
 *      reaches the Function constructor and runs arbitrary code.
 *   2. Symbol names are concatenated UNESCAPED into the generated source
 *      (`contextOrFrameLookup(context, frame, "<name>")`), and the lexer accepts
 *      quotes and backticks inside a name, so `${a"&&Function`…```&&"b}` injects
 *      code at compile time without touching a single property.
 *
 * This module closes both, in the two places every template goes through:
 *
 *   - the LEXER: every symbol token must be a plain identifier and must not be
 *     one of the reflective names. Nothing else reaches the code generator.
 *   - the RUNTIME: `memberLookup`, `callWrap` and `contextOrFrameLookup` refuse
 *     reflective keys, any member of a function, and any value that is one of
 *     the realm's intrinsics (Function, globalThis, process, prototypes…).
 *
 * The hooks live on the nunjucks module objects, which is the only seam the
 * library offers. `assertTemplateSandbox()` therefore PROVES at render time that
 * they are in effect, and the placeholder engine refuses to render when they are
 * not: a dependency upgrade that moves the seam fails closed, not open.
 */
import nunjucks from "nunjucks";

export class TemplateSecurityError extends Error {
  readonly code = "TEMPLATE_SECURITY_VIOLATION";
  constructor(message: string) {
    super(message);
    this.name = "TemplateSecurityError";
  }
}

/** Keys that walk from a value to its prototype chain or to the Function constructor. */
const FORBIDDEN_KEYS = new Set([
  "constructor",
  "__proto__",
  "prototype",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
  "caller",
  "callee",
]);

/** Letters, digits, combining marks, `_` and `$` only: nothing that can end a JS string or identifier. */
const SAFE_SYMBOL_RE = /^[\p{L}_$][\p{L}\p{M}\p{Nd}_$]*$/u;

export function isForbiddenTemplateKey(key: unknown): boolean {
  return typeof key === "string" && FORBIDDEN_KEYS.has(key);
}

function collectForbiddenValues(): WeakSet<object> {
  const set = new WeakSet<object>();
  const add = (value: unknown) => {
    if (value !== null && (typeof value === "object" || typeof value === "function")) set.add(value as object);
  };
  const g = globalThis as Record<string, any>;
  add(globalThis);
  // An explicit list, not a walk over globalThis: several globals are lazy
  // getters and touching all of them at import time has side effects.
  const names = [
    "Object", "Function", "Array", "String", "Number", "Boolean", "Symbol", "BigInt", "Date", "RegExp",
    "Promise", "Map", "Set", "WeakMap", "WeakSet", "WeakRef", "Error", "TypeError", "RangeError",
    "Reflect", "Proxy", "JSON", "Math", "Intl", "ArrayBuffer", "SharedArrayBuffer", "DataView",
    "Uint8Array", "Buffer", "URL", "Request", "Response", "Headers", "WebAssembly",
    "eval", "fetch", "require", "process", "Bun", "queueMicrotask", "setTimeout", "setInterval",
    "setImmediate", "structuredClone",
  ];
  for (const name of names) {
    let value: any;
    try { value = g[name]; } catch { continue; }
    add(value);
    if (typeof value === "function") {
      try { add(value.prototype); } catch { /* no prototype */ }
    }
  }
  try { add(process.env); } catch { /* not available */ }
  // Constructors of the function kinds that have no global binding.
  const samples: unknown[] = [];
  try { samples.push(async function () {}); } catch { /* unsupported */ }
  try { samples.push(function* () {}); } catch { /* unsupported */ }
  try { samples.push(async function* () {}); } catch { /* unsupported */ }
  for (const sample of samples) {
    const proto = Object.getPrototypeOf(sample);
    add(proto);
    try { add(proto?.constructor); } catch { /* ignore */ }
  }
  return set;
}

const FORBIDDEN_VALUES = collectForbiddenValues();

/** True for realm intrinsics a template value must never be (Function, globalThis, process, prototypes…). */
export function isForbiddenTemplateValue(value: unknown): boolean {
  return value !== null
    && (typeof value === "object" || typeof value === "function")
    && FORBIDDEN_VALUES.has(value as object);
}

function guardValue<T>(value: T): T | undefined {
  return isForbiddenTemplateValue(value) ? undefined : value;
}

/**
 * Member access with the template rules, for code that walks a path by hand
 * (the `${a.b.c}` fast path). Returns `undefined` for anything a template may
 * not reach; unlike the Nunjucks runtime it never returns a function.
 */
export function safeTemplateMember(obj: unknown, key: string | number): unknown {
  if (obj === undefined || obj === null) return undefined;
  if (typeof obj === "function" || isForbiddenTemplateValue(obj)) return undefined;
  if (isForbiddenTemplateKey(key)) return undefined;
  const value = (obj as Record<string | number, unknown>)[key];
  if (typeof value === "function") return undefined;
  return guardValue(value);
}

function safeMemberLookup(obj: unknown, rawKey: unknown): unknown {
  if (obj === undefined || obj === null) return undefined;
  // Nothing legitimate lives on a function: this removes .constructor, .call,
  // .apply, .bind, .caller and .arguments in one rule.
  if (typeof obj === "function" || isForbiddenTemplateValue(obj)) return undefined;
  if (typeof rawKey === "symbol") return undefined;
  // Coerce ONCE and use the same string for the check and for the access, so a
  // key whose toString() changes between the two cannot slip through.
  const key = typeof rawKey === "number" ? rawKey : String(rawKey);
  if (isForbiddenTemplateKey(key)) return undefined;
  const value = (obj as Record<string | number, unknown>)[key];
  if (typeof value === "function") {
    if (isForbiddenTemplateValue(value)) return undefined;
    const fn = value as (...args: unknown[]) => unknown;
    return (...args: unknown[]) => guardValue(fn.apply(obj, args));
  }
  return guardValue(value);
}

const INSTALLED = Symbol.for("dypai.templateSandbox.installed");

function install(): void {
  const lib = nunjucks as any;
  const runtime = lib.runtime;
  const lexer = lib.lexer;
  if (!runtime || !lexer || typeof lexer.lex !== "function") return; // assertTemplateSandbox() reports it
  if (runtime[INSTALLED] && lexer[INSTALLED]) return;

  const originalCallWrap = runtime.callWrap;
  const originalContextLookup = runtime.contextOrFrameLookup;
  const originalLex = lexer.lex;

  runtime.memberLookup = safeMemberLookup;
  runtime.callWrap = function safeCallWrap(obj: unknown, name: string, context: unknown, args: unknown[]) {
    if (isForbiddenTemplateValue(obj)) {
      throw new TemplateSecurityError(`Template call to \`${name}\` is not allowed.`);
    }
    return guardValue(originalCallWrap(obj, name, context, args));
  };
  runtime.contextOrFrameLookup = function safeContextLookup(context: unknown, frame: unknown, name: unknown) {
    if (typeof name !== "string" || isForbiddenTemplateKey(name)) return undefined;
    return guardValue(originalContextLookup(context, frame, name));
  };
  runtime[INSTALLED] = true;

  lexer.lex = function safeLex(this: unknown, src: string, opts: unknown) {
    const tokenizer = originalLex.call(this, src, opts);
    const next = tokenizer.nextToken;
    tokenizer.nextToken = function guardedNextToken(this: unknown) {
      const tok = next.call(tokenizer);
      if (tok && tok.type === lexer.TOKEN_SYMBOL) assertSafeSymbol(tok.value);
      return tok;
    };
    return tokenizer;
  };
  lexer[INSTALLED] = true;
}

function assertSafeSymbol(value: unknown): void {
  if (typeof value !== "string" || !SAFE_SYMBOL_RE.test(value)) {
    throw new TemplateSecurityError("Template contains a name with characters that are not allowed.");
  }
  if (isForbiddenTemplateKey(value)) {
    throw new TemplateSecurityError(`Template access to \`${value}\` is not allowed.`);
  }
}

install();

let verified: boolean | undefined;

function selfTest(): boolean {
  try {
    const lib = nunjucks as any;
    if (lib.runtime?.memberLookup !== safeMemberLookup) return false;
    const env = new nunjucks.Environment(null, {
      autoescape: false,
      tags: { variableStart: "${", variableEnd: "}" },
    });
    const probe = { o: { a: "ok" }, k: "constructor" };
    // 1. Compile-time injection through a symbol name must be refused by the lexer.
    let lexerRefused = false;
    try {
      env.renderString('${a"&&"b}', probe);
    } catch (error) {
      lexerRefused = isTemplateSecurityError(error);
    }
    if (!lexerRefused) return false;
    // 2. Reflective access must resolve to nothing, statically and dynamically.
    if (env.renderString("[${o[k]}|${o[k][k]}|${o.a}]", probe) !== "[||ok]") return false;
    // 3. A top-level reflective name must not resolve either.
    let topLevelRefused = false;
    try {
      env.renderString("${constructor}", probe);
    } catch (error) {
      topLevelRefused = isTemplateSecurityError(error);
    }
    return topLevelRefused;
  } catch {
    return false;
  }
}

/** Nunjucks wraps render errors; look through the wrapper. */
export function isTemplateSecurityError(error: unknown): boolean {
  if (error instanceof TemplateSecurityError) return true;
  const e = error as { cause?: unknown; message?: unknown; name?: unknown } | null;
  if (!e) return false;
  if (e.cause instanceof TemplateSecurityError) return true;
  return typeof e.message === "string"
    && /TemplateSecurityError|Template (contains a name|access to|call to|sandbox is not active)/.test(e.message);
}

/**
 * Throws unless the sandbox hooks are provably active. Call before rendering:
 * the result is cached, so the cost is one probe per process.
 */
export function assertTemplateSandbox(): void {
  if (verified === undefined) verified = selfTest();
  if (!verified) {
    throw new TemplateSecurityError(
      "Template sandbox is not active; refusing to render templates.",
    );
  }
}

/** Test seam: drop the cached verdict so the next render re-runs the probe. */
export function resetTemplateSandboxVerdictForTests(): void {
  verified = undefined;
}
