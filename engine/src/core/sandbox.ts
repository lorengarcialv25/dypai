/**
 * Expression & Code Sandbox — Multi-level security for user-provided JavaScript.
 *
 * Two execution modes:
 *
 * 1. **Expressions** (evaluateExpression) — Single-line expressions for placeholders.
 *    Parses with Acorn and evaluates through a capability-limited AST interpreter.
 *    Expression text is never compiled or executed as host JavaScript.
 *
 * 2. **Code Blocks** (executeCodeBlock) — legacy/dedicated JS Code Node runtime.
 *    Uses `node:vm` with defense-in-depth guards. Multi-tenant pool traffic MUST use
 *    the external Cloudflare isolate; node:vm is not treated as a security boundary.
 */

import * as acorn from "acorn";
import { getSettings } from "./config";
import { isPoolMode } from "./pool-mode";
import { logger } from "./logger";
import { gunzipBounded, type GunzipOptions } from "./compress";
import { describeRunFailure, isExpectationError } from "../workflow/expectations";

// ─── Unsafe property denylist ────────────────────────────────────────

const UNSAFE_PROPERTIES = new Set([
  "__proto__",
  "prototype",
  "constructor",
  "getPrototypeOf",
  "setPrototypeOf",
  "getOwnPropertyDescriptor",
  "getOwnPropertyDescriptors",
  "__lookupGetter__",
  "__lookupSetter__",
  "__defineGetter__",
  "__defineSetter__",
  "caller",
  "callee",
  "mainModule",
  "binding",
  "_load",
]);

// ─── Regex pre-checks ────────────────────────────────────────────────

const DANGEROUS_PATTERNS: { regex: RegExp; message: string }[] = [
  { regex: /\.\s*constructor/gm, message: "Access to .constructor is not allowed" },
  { regex: /\bimport\s*\(/gm, message: "Dynamic import() is not allowed" },
  { regex: /\brequire\s*\(/gm, message: "require() is not allowed" },
  { regex: /\bglobalThis\b/gm, message: "Access to globalThis is not allowed" },
  { regex: /\bBun\b/gm, message: "Access to Bun runtime is not allowed" },
  { regex: /\bDeno\b/gm, message: "Access to Deno runtime is not allowed" },
];

/**
 * Level 1 — Fast regex pre-check.
 * Rejects expressions containing known dangerous patterns before compilation.
 * Cost: ~1-5μs per expression.
 */
export function validateExpression(expr: string): void {
  for (const { regex, message } of DANGEROUS_PATTERNS) {
    regex.lastIndex = 0;
    if (regex.test(expr)) {
      throw new ExpressionSandboxError(message, expr);
    }
  }
}

// ─── AST-level property sanitizer (Level 2) ──────────────────────────
//
// The regex pre-check only catches DOTTED `.constructor`. A real attacker
// reaches the Function constructor through bracket / computed access that the
// regex can't see — `x['constructor']`, `x['con'+'structor']`, `x[k]` — which
// is a sandbox escape (full RCE). We can't statically reject computed access
// (legit expressions use dynamic keys like `item[field]`), so instead we
// rewrite the SOURCE so every computed key is routed through `sanitizeProperty`
// at runtime: `obj[k]` becomes `obj[__dypaiSafeKey__(k)]`. The guard throws only
// when the RESOLVED key is one of UNSAFE_PROPERTIES, so `item['price']` keeps
// working while `x['con'+'structor']` throws. Static `.constructor` / `.__proto__`
// / `.prototype` access (no legit use) is rejected outright.

const SAFE_KEY_GUARD = "__dypaiSafeKey__";

type AstNode = { type: string; start: number; end: number; [key: string]: unknown };

function walkAst(node: unknown, visit: (n: AstNode) => void): void {
  if (!node || typeof (node as AstNode).type !== "string") return;
  const astNode = node as AstNode;
  visit(astNode);
  for (const key of Object.keys(astNode)) {
    if (key === "start" || key === "end") continue;
    const value = astNode[key];
    if (Array.isArray(value)) {
      for (const child of value) walkAst(child, visit);
    } else if (value && typeof value === "object") {
      walkAst(value, visit);
    }
  }
}

/** Wrap every computed-member-key span with the runtime guard, nesting-aware. */
function wrapComputedKeys(src: string, spans: Array<{ start: number; end: number }>): string {
  // Sort outermost-first so a containing span is emitted before its children.
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  let i = 0;
  function emit(lo: number, hi: number): string {
    let out = "";
    let cursor = lo;
    while (i < sorted.length && sorted[i].start < hi) {
      const span = sorted[i];
      if (span.start < lo) { i += 1; continue; }
      out += src.slice(cursor, span.start);
      i += 1; // consume this span; nested spans are emitted by the recursive call
      out += `${SAFE_KEY_GUARD}(${emit(span.start, span.end)})`;
      cursor = span.end;
    }
    return out + src.slice(cursor, hi);
  }
  return emit(0, src.length);
}

/**
 * Parse the expression and return an equivalent source where computed keys are
 * guarded. Rejects parse failures, trailing smuggled code, and static unsafe
 * property access. Throws ExpressionSandboxError on any of those.
 */
export function sanitizeExpressionSource(expr: string): string {
  // The guard binding must not be shadowable by the expression itself.
  if (expr.includes(SAFE_KEY_GUARD)) {
    throw new ExpressionSandboxError(
      `Expression may not reference the internal guard ${SAFE_KEY_GUARD}.`,
      expr,
    );
  }

  let ast: AstNode;
  try {
    ast = acorn.parseExpressionAt(expr, 0, { ecmaVersion: "latest" }) as unknown as AstNode;
  } catch (err) {
    throw new ExpressionSandboxError(
      `Failed to parse expression: ${err instanceof Error ? err.message : String(err)}`,
      expr,
    );
  }
  // Reject anything after the single parsed expression (no smuggled suffix).
  if (expr.slice(ast.end).trim() !== "") {
    throw new ExpressionSandboxError("Expression contains trailing code after the first expression.", expr);
  }

  const computedKeySpans: Array<{ start: number; end: number }> = [];
  walkAst(ast, (node) => {
    if (node.type !== "MemberExpression") return;
    const property = node.property as AstNode & { name?: string };
    if (node.computed === true) {
      computedKeySpans.push({ start: property.start, end: property.end });
      return;
    }
    if (property.type === "Identifier" && property.name && UNSAFE_PROPERTIES.has(property.name)) {
      throw new ExpressionSandboxError(
        `Access to "${property.name}" is not allowed due to security concerns`,
        expr,
      );
    }
  });

  if (computedKeySpans.length === 0) return expr;
  return wrapComputedKeys(expr, computedKeySpans);
}

// ─── Runtime property sanitizer ──────────────────────────────────────

export function sanitizeProperty(prop: unknown): unknown {
  if (typeof prop === "string" && UNSAFE_PROPERTIES.has(prop)) {
    throw new ExpressionSandboxError(
      `Access to "${prop}" is not allowed due to security concerns`,
    );
  }
  return prop;
}

export function isSafeProperty(prop: string): boolean {
  return !UNSAFE_PROPERTIES.has(prop);
}

// ─── Expression evaluator ────────────────────────────────────────────

const expressionCache = new Map<string, AstNode>();

type EvalScope = {
  values: Record<string, unknown>;
  thisValue: Record<string, unknown>;
  args: unknown[];
  callee?: SafeCallable;
};

type SafeCallable = {
  readonly __dypaiSafeCallable: true;
  invoke: (args: unknown[]) => unknown;
};

const safeCallable = (invoke: (args: unknown[]) => unknown): SafeCallable =>
  Object.freeze({ __dypaiSafeCallable: true as const, invoke });

const isSafeCallable = (value: unknown): value is SafeCallable =>
  Boolean(value && typeof value === "object" && (value as any).__dypaiSafeCallable === true);

const BUILTIN_NAMESPACES = Object.freeze({
  Math: Object.freeze({ kind: "Math" }),
  JSON: Object.freeze({ kind: "JSON" }),
  Object: Object.freeze({ kind: "Object" }),
  Array: Object.freeze({ kind: "Array" }),
  String: Object.freeze({ kind: "String" }),
  Number: Object.freeze({ kind: "Number" }),
  Boolean: Object.freeze({ kind: "Boolean" }),
  Date: Object.freeze({ kind: "Date" }),
  RegExp: Object.freeze({ kind: "RegExp" }),
  Map: Object.freeze({ kind: "Map" }),
  Set: Object.freeze({ kind: "Set" }),
});

const DIRECT_SAFE_CALLS: Record<string, (...args: any[]) => unknown> = {
  parseInt,
  parseFloat,
  isNaN: Number.isNaN,
  isFinite: Number.isFinite,
  encodeURI,
  encodeURIComponent,
  decodeURI,
  decodeURIComponent,
};

const SAFE_MATH_METHODS = new Set(
  Object.getOwnPropertyNames(Math).filter((name) => typeof (Math as any)[name] === "function"),
);
const SAFE_JSON_METHODS = new Set(["parse", "stringify"]);
const SAFE_OBJECT_METHODS = new Set(["keys", "values", "entries", "fromEntries", "hasOwn"]);
const SAFE_ARRAY_STATIC_METHODS = new Set(["isArray", "from", "of"]);
const SAFE_NUMBER_METHODS = new Set(["isFinite", "isInteger", "isNaN", "isSafeInteger", "parseFloat", "parseInt"]);
const SAFE_STRING_METHODS = new Set(["fromCharCode", "fromCodePoint", "raw"]);
const SAFE_ARRAY_METHODS = new Set([
  "at", "concat", "every", "filter", "find", "findIndex", "flat", "flatMap",
  "includes", "indexOf", "join", "lastIndexOf", "map", "reduce", "reduceRight",
  "slice", "some", "toReversed", "toSorted", "toSpliced", "with",
]);
const SAFE_STRING_INSTANCE_METHODS = new Set([
  "at", "charAt", "charCodeAt", "codePointAt", "concat", "endsWith", "includes",
  "indexOf", "lastIndexOf", "localeCompare", "match", "matchAll", "normalize", "padEnd",
  "padStart", "repeat", "replace", "replaceAll", "search", "slice", "split", "startsWith",
  "substring", "toLowerCase", "toUpperCase", "trim", "trimEnd", "trimStart", "valueOf",
]);
const SAFE_NUMBER_INSTANCE_METHODS = new Set(["toExponential", "toFixed", "toPrecision", "toString", "valueOf"]);
const SAFE_DATE_INSTANCE_METHODS = new Set([
  "getDate", "getDay", "getFullYear", "getHours", "getMilliseconds", "getMinutes", "getMonth",
  "getSeconds", "getTime", "getTimezoneOffset", "getUTCDate", "getUTCDay", "getUTCFullYear",
  "getUTCHours", "getUTCMilliseconds", "getUTCMinutes", "getUTCMonth", "getUTCSeconds",
  "toISOString", "toJSON", "toLocaleDateString", "toLocaleString", "toLocaleTimeString",
  "toString", "toUTCString", "valueOf",
]);

function builtinKind(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const kind = (value as any).kind;
  return Object.values(BUILTIN_NAMESPACES).includes(value as any) ? kind : null;
}

function safePropertyName(value: unknown): string | number | symbol {
  const sanitized = sanitizeProperty(value);
  if (typeof sanitized === "string" || typeof sanitized === "number" || typeof sanitized === "symbol") {
    return sanitized;
  }
  return String(sanitized);
}

function getNamespaceMember(kind: string, property: string): unknown {
  const call = (fn: (...args: any[]) => unknown) => safeCallable((args) => fn(...args));
  if (kind === "Math") {
    if (SAFE_MATH_METHODS.has(property)) return call((Math as any)[property].bind(Math));
    if (Object.prototype.hasOwnProperty.call(Math, property) && typeof (Math as any)[property] !== "function") {
      return (Math as any)[property];
    }
  }
  if (kind === "JSON" && SAFE_JSON_METHODS.has(property)) return call((JSON as any)[property].bind(JSON));
  if (kind === "Object" && SAFE_OBJECT_METHODS.has(property)) return call((Object as any)[property].bind(Object));
  if (kind === "Array" && SAFE_ARRAY_STATIC_METHODS.has(property)) return call((Array as any)[property].bind(Array));
  if (kind === "Number" && SAFE_NUMBER_METHODS.has(property)) return call((Number as any)[property].bind(Number));
  if (kind === "String" && SAFE_STRING_METHODS.has(property)) return call((String as any)[property].bind(String));
  if (kind === "Date" && property === "now") return call(Date.now.bind(Date));
  if (kind === "Date" && property === "parse") return call(Date.parse.bind(Date));
  if (kind === "Date" && property === "UTC") return call(Date.UTC.bind(Date));
  throw new ExpressionSandboxError(`Access to ${kind}.${property} is not permitted`);
}

function invokeArrayMethod(target: unknown[], property: string, args: unknown[]): unknown {
  if (!SAFE_ARRAY_METHODS.has(property)) {
    throw new ExpressionSandboxError(`Array method '${property}' is not permitted`);
  }
  const callbackAtZero = new Set(["every", "filter", "find", "findIndex", "flatMap", "map", "some"]);
  if (callbackAtZero.has(property)) {
    const callback = args[0];
    if (!isSafeCallable(callback)) throw new ExpressionSandboxError(`${property}() requires an inline safe callback`);
    const rest = args.slice(1);
    return (target as any)[property]((value: unknown, index: number, array: unknown[]) =>
      callback.invoke([value, index, array]), ...rest);
  }
  if (property === "reduce" || property === "reduceRight") {
    const callback = args[0];
    if (!isSafeCallable(callback)) throw new ExpressionSandboxError(`${property}() requires an inline safe callback`);
    const reducer = (acc: unknown, value: unknown, index: number, array: unknown[]) =>
      callback.invoke([acc, value, index, array]);
    return args.length > 1
      ? (target as any)[property](reducer, args[1])
      : (target as any)[property](reducer);
  }
  return (Array.prototype as any)[property].apply(target, args);
}

function getInstanceMember(target: unknown, property: string | number | symbol): unknown {
  if (target === null || target === undefined) {
    throw new TypeError(`Cannot read properties of ${target}`);
  }
  const key = safePropertyName(property);
  const prop = String(key);

  if (Array.isArray(target) && typeof key !== "symbol") {
    if (/^(0|[1-9]\d*)$/.test(prop) || prop === "length") return (target as any)[key as any];
    if (SAFE_ARRAY_METHODS.has(prop)) return safeCallable((args) => invokeArrayMethod(target, prop, args));
  }
  if (typeof target === "string" && typeof key !== "symbol") {
    if (/^(0|[1-9]\d*)$/.test(prop) || prop === "length") return (target as any)[key as any];
    if (SAFE_STRING_INSTANCE_METHODS.has(prop)) {
      return safeCallable((args) => (String.prototype as any)[prop].apply(target, args));
    }
  }
  if (typeof target === "number" && SAFE_NUMBER_INSTANCE_METHODS.has(prop)) {
    return safeCallable((args) => (Number.prototype as any)[prop].apply(target, args));
  }
  if (target instanceof RegExp && (prop === "test" || prop === "exec")) {
    return safeCallable((args) => (RegExp.prototype as any)[prop].apply(target, args));
  }
  if (target instanceof Date && SAFE_DATE_INSTANCE_METHODS.has(prop)) {
    return safeCallable((args) => (Date.prototype as any)[prop].apply(target, args));
  }
  if ((target instanceof Map || target instanceof Set) && prop === "size") return target.size;

  if ((typeof target === "object" || typeof target === "function") && Object.prototype.hasOwnProperty.call(target, key)) {
    const value = (target as any)[key as any];
    if (typeof value === "function") {
      throw new ExpressionSandboxError(`Calling function-valued property '${prop}' is not permitted`);
    }
    return value;
  }

  return undefined;
}

function createArrowCallable(node: any, scope: EvalScope): SafeCallable {
  return safeCallable((args) => {
    const values = { ...scope.values };
    for (let i = 0; i < node.params.length; i += 1) {
      const param = node.params[i];
      if (param.type !== "Identifier") {
        throw new ExpressionSandboxError("Only identifier callback parameters are supported");
      }
      values[param.name] = args[i];
    }
    const child: EvalScope = { ...scope, values, args };
    if (node.body.type === "BlockStatement") {
      for (const statement of node.body.body) {
        if (statement.type === "ReturnStatement") {
          return statement.argument ? evaluateAst(statement.argument, child) : undefined;
        }
        throw new ExpressionSandboxError(`Unsupported callback statement: ${statement.type}`);
      }
      return undefined;
    }
    return evaluateAst(node.body, child);
  });
}

function evaluateAst(node: any, scope: EvalScope): any {
  switch (node.type) {
    case "Literal": return node.value;
    case "Identifier": {
      if (Object.prototype.hasOwnProperty.call(scope.values, node.name)) return scope.values[node.name];
      if (Object.prototype.hasOwnProperty.call(BUILTIN_NAMESPACES, node.name)) return (BUILTIN_NAMESPACES as any)[node.name];
      if (Object.prototype.hasOwnProperty.call(DIRECT_SAFE_CALLS, node.name)) {
        return safeCallable((args) => DIRECT_SAFE_CALLS[node.name](...args));
      }
      if (node.name === "undefined") return undefined;
      if (node.name === "NaN") return NaN;
      if (node.name === "Infinity") return Infinity;
      if (node.name === "arguments") {
        const argsObject: Record<string, unknown> = { length: scope.args.length };
        for (let i = 0; i < scope.args.length; i += 1) argsObject[String(i)] = scope.args[i];
        return argsObject;
      }
      throw new ReferenceError(`${node.name} is not defined`);
    }
    case "ThisExpression": return scope.thisValue;
    case "ArrayExpression": {
      const out: unknown[] = [];
      for (const element of node.elements) {
        if (!element) { out.push(undefined); continue; }
        if (element.type === "SpreadElement") out.push(...evaluateAst(element.argument, scope));
        else out.push(evaluateAst(element, scope));
      }
      return out;
    }
    case "ObjectExpression": {
      const out: Record<string, unknown> = {};
      for (const property of node.properties) {
        if (property.type === "SpreadElement") {
          Object.assign(out, evaluateAst(property.argument, scope));
          continue;
        }
        if (property.kind !== "init") throw new ExpressionSandboxError("Getters and setters are not permitted");
        const key = property.computed
          ? safePropertyName(evaluateAst(property.key, scope))
          : property.key.type === "Identifier" ? safePropertyName(property.key.name) : safePropertyName(property.key.value);
        out[String(key)] = evaluateAst(property.value, scope);
      }
      return out;
    }
    case "TemplateLiteral": {
      let out = "";
      for (let i = 0; i < node.quasis.length; i += 1) {
        out += node.quasis[i].value.cooked ?? node.quasis[i].value.raw;
        if (i < node.expressions.length) out += String(evaluateAst(node.expressions[i], scope));
      }
      return out;
    }
    case "UnaryExpression": {
      if (node.operator === "typeof") {
        try {
          const value = evaluateAst(node.argument, scope);
          return isSafeCallable(value) || builtinKind(value) ? "function" : typeof value;
        } catch (error) {
          if (error instanceof ReferenceError) return "undefined";
          throw error;
        }
      }
      const value = evaluateAst(node.argument, scope);
      if (node.operator === "!") return !value;
      if (node.operator === "+") return +value;
      if (node.operator === "-") return -value;
      if (node.operator === "~") return ~value;
      if (node.operator === "void") return undefined;
      throw new ExpressionSandboxError(`Unsupported unary operator: ${node.operator}`);
    }
    case "BinaryExpression": {
      const left = evaluateAst(node.left, scope);
      const right = evaluateAst(node.right, scope);
      switch (node.operator) {
        case "==": return left == right;
        case "!=": return left != right;
        case "===": return left === right;
        case "!==": return left !== right;
        case "<": return left < right;
        case "<=": return left <= right;
        case ">": return left > right;
        case ">=": return left >= right;
        case "+": return left + right;
        case "-": return left - right;
        case "*": return left * right;
        case "/": return left / right;
        case "%": return left % right;
        case "**": return left ** right;
        case "|": return left | right;
        case "&": return left & right;
        case "^": return left ^ right;
        case "<<": return left << right;
        case ">>": return left >> right;
        case ">>>": return left >>> right;
        case "in": return left in Object(right);
        default: throw new ExpressionSandboxError(`Unsupported binary operator: ${node.operator}`);
      }
    }
    case "LogicalExpression": {
      const left = evaluateAst(node.left, scope);
      if (node.operator === "&&") return left ? evaluateAst(node.right, scope) : left;
      if (node.operator === "||") return left ? left : evaluateAst(node.right, scope);
      if (node.operator === "??") return left ?? evaluateAst(node.right, scope);
      throw new ExpressionSandboxError(`Unsupported logical operator: ${node.operator}`);
    }
    case "ConditionalExpression":
      return evaluateAst(node.test, scope) ? evaluateAst(node.consequent, scope) : evaluateAst(node.alternate, scope);
    case "MemberExpression": {
      const target = evaluateAst(node.object, scope);
      if (node.optional && (target === null || target === undefined)) return undefined;
      const property = node.computed ? evaluateAst(node.property, scope) : node.property.name;
      const key = safePropertyName(property);
      const kind = builtinKind(target);
      return kind ? getNamespaceMember(kind, String(key)) : getInstanceMember(target, key);
    }
    case "ChainExpression": return evaluateAst(node.expression, scope);
    case "CallExpression": {
      if (node.callee.type === "Identifier") {
        const name = node.callee.name;
        const constructorCalls: Record<string, (...args: any[]) => unknown> = {
          Object: (value?: unknown) => Object(value),
          Array: (...values: unknown[]) => Array(...values),
          String: (value?: unknown) => String(value),
          Number: (value?: unknown) => Number(value),
          Boolean: (value?: unknown) => Boolean(value),
          Date: () => Date(),
          RegExp: (pattern?: string, flags?: string) => new RegExp(pattern, flags),
        };
        if (Object.prototype.hasOwnProperty.call(constructorCalls, name)) {
          const args = node.arguments.map((arg: any) => evaluateAst(arg, scope));
          return constructorCalls[name](...args);
        }
      }
      const callee = evaluateAst(node.callee, scope);
      if (node.optional && (callee === null || callee === undefined)) return undefined;
      if (!isSafeCallable(callee)) throw new ExpressionSandboxError("Calling this value is not permitted");
      const args = node.arguments.map((arg: any) => {
        if (arg.type === "SpreadElement") return { spread: true, value: evaluateAst(arg.argument, scope) };
        return { spread: false, value: evaluateAst(arg, scope) };
      }).flatMap((entry: any) => entry.spread ? [...entry.value] : [entry.value]);
      return callee.invoke(args);
    }
    case "NewExpression": {
      if (node.callee.type !== "Identifier") throw new ExpressionSandboxError("Dynamic constructors are not permitted");
      const args = node.arguments.map((arg: any) => evaluateAst(arg, scope));
      if (node.callee.name === "RegExp") return new RegExp(...args as [any, any]);
      if (node.callee.name === "Date") return new Date(...args as []);
      if (node.callee.name === "Map") return new Map(args[0] as any);
      if (node.callee.name === "Set") return new Set(args[0] as any);
      if (node.callee.name === "Error") return new Error(args[0] as any);
      if (node.callee.name === "TypeError") return new TypeError(args[0] as any);
      if (node.callee.name === "RangeError") return new RangeError(args[0] as any);
      throw new ExpressionSandboxError(`Constructor '${node.callee.name}' is not permitted`);
    }
    case "ArrowFunctionExpression": return createArrowCallable(node, scope);
    default: throw new ExpressionSandboxError(`Unsupported expression syntax: ${node.type}`);
  }
}

/**
 * Safe expression evaluator. The AST interpreter below only implements the
 * operators, literals, collection helpers and pure built-ins workflows need.
 * It never invokes a function obtained from user data or the host prototype
 * chain, and never compiles expression text with Function/eval.
 *
 * @param expr       - JavaScript expression string
 * @param variables  - Variables available on `this`
 * @param argNames   - Formal parameter names (e.g. ["item", "index"])
 * @param argValues  - Values for argNames
 */
export function evaluateExpression(
  expr: string,
  variables: Record<string, unknown>,
  argNames: string[] = [],
  argValues: unknown[] = [],
): unknown {
  // 1. Fast pre-check for explicitly forbidden syntax.
  validateExpression(expr);

  // 2. Parse once and cache the AST. Expressions are interpreted below; they
  // are never compiled with Function/eval, so host globals are unreachable.
  const cacheKey = `${argNames.join(",")}:${expr}`;
  let ast = expressionCache.get(cacheKey);

  if (!ast) {
    try {
      ast = acorn.parseExpressionAt(expr, 0, { ecmaVersion: "latest" }) as unknown as AstNode;
      if (expr.slice(ast.end).trim() !== "") {
        throw new Error("Expression contains trailing code after the first expression.");
      }
    } catch (err: any) {
      throw new ExpressionSandboxError(
        `Failed to parse expression: ${err.message}`,
        expr,
      );
    }
    expressionCache.set(cacheKey, ast);
  }

  const values: Record<string, unknown> = { ...variables };
  for (let i = 0; i < argNames.length; i += 1) values[argNames[i]] = argValues[i];
  const thisValue = Object.freeze({ ...values });
  const rootCallable = safeCallable(() => undefined);

  try {
    return evaluateAst(ast, { values, thisValue, args: argValues, callee: rootCallable });
  } catch (err: any) {
    // A guard rejection is already a blocked sandbox error — keep its precise
    // "Access to X is not allowed" message so callers can recognize it.
    if (err instanceof ExpressionSandboxError) throw err;
    throw new ExpressionSandboxError(
      `Failed to evaluate expression: ${err.message}`,
      expr,
    );
  }
}

// ─── Error class ─────────────────────────────────────────────────────

export class ExpressionSandboxError extends Error {
  public readonly expression?: string;

  constructor(message: string, expression?: string) {
    super(message);
    this.name = "ExpressionSandboxError";
    this.expression = expression;
  }
}

// ─── Cache management ────────────────────────────────────────────────

export function clearExpressionCache(): void {
  expressionCache.clear();
}

export function getExpressionCacheSize(): number {
  return expressionCache.size;
}

// ═══════════════════════════════════════════════════════════════════════
// Code Block Execution — vm.createContext() realm isolation
// ═══════════════════════════════════════════════════════════════════════

import vm from "node:vm";

// ─── Types ───────────────────────────────────────────────────────────

export interface CodeBlockContext {
  /** Input data (first arg to main) */
  data: unknown;
  /** Original workflow request/input, independent from legacy data */
  input?: unknown;
  /** Results from previous nodes (read-only) */
  nodes: Record<string, unknown>;
  /** Current authenticated user */
  user: { id: string; email?: string; role?: string; metadata?: Record<string, unknown> } | null;
  /** User-defined env vars (NEVER system env vars) */
  env: Record<string, string>;
  /**
   * Project secrets resolved by name (system.credentials type='custom').
   * Exposed ONLY as `ctx.secrets` — NOT as a bare top-level `const secrets` —
   * so existing user code that declares its own `secrets` variable never collides.
   */
  secrets?: Record<string, string>;
  /** Phase 2 helpers (db, http, dypai, storage) — optional, injected when available */
  helpers?: {
    db?: Record<string, Function>;
    http?: Record<string, Function>;
    dypai?: Record<string, Function>;
    storage?: Record<string, Function>;
  };
}

export interface CodeBlockOptions {
  /** Timeout in ms (default 5000, max 30000) */
  timeout?: number;
  /** Max console.log calls captured (default 50) */
  maxConsoleLogs?: number;
}

export interface CodeBlockResult {
  /** Return value from main() */
  output: unknown;
  /** Captured console.log/warn/error calls */
  logs: Array<{ level: "log" | "warn" | "error"; args: unknown[] }>;
}

// ─── Regex pre-checks for code blocks ────────────────────────────────

const CODE_DANGEROUS_PATTERNS: { regex: RegExp; message: string }[] = [
  { regex: /\bimport\s*\(/gm, message: "Dynamic import() is not allowed" },
  { regex: /\brequire\s*\(/gm, message: "require() is not allowed" },
  { regex: /\bprocess\s*\.\s*env/gm, message: "Access to process.env is not allowed" },
  { regex: /\bprocess\s*\.\s*exit/gm, message: "process.exit() is not allowed" },
  // Prototype-escape vectors. The VM context gets host-realm objects (URL,
  // TextEncoder, the db/http helpers, …) whose `.constructor` is the host
  // `Function` — reaching it is full RCE + `process.env` exfiltration. Block
  // the static forms here; computed forms (`x['con'+'structor']`) are closed
  // by `sanitizeCodeBlockSource`'s runtime key-guard below.
  { regex: /\.\s*constructor\b/gm, message: "Access to .constructor is not allowed" },
  { regex: /\.\s*__proto__\b/gm, message: "Access to __proto__ is not allowed" },
  { regex: /\.\s*prototype\b/gm, message: "Access to .prototype is not allowed" },
  { regex: /\[\s*['"]constructor['"]\s*\]/gm, message: 'Access to "constructor" is not allowed' },
  { regex: /\[\s*['"]__proto__['"]\s*\]/gm, message: 'Access to "__proto__" is not allowed' },
  { regex: /\[\s*['"]prototype['"]\s*\]/gm, message: 'Access to "prototype" is not allowed' },
  // Indirect code generation / eval — bypasses the static + AST guards by
  // constructing identifiers at runtime inside a string.
  { regex: /\beval\s*\(/gm, message: "eval() is not allowed" },
  { regex: /\bFunction\s*\(/gm, message: "Function() constructor is not allowed" },
];

function validateCodeBlock(code: string): void {
  for (const { regex, message } of CODE_DANGEROUS_PATTERNS) {
    regex.lastIndex = 0;
    if (regex.test(code)) {
      throw new CodeSandboxError(message);
    }
  }
}

/**
 * Level 2 (code blocks) — AST computed-key sanitizer.
 *
 * Mirrors `sanitizeExpressionSource` for the expression sandbox: parse the
 * user program, route every computed member/property key through the runtime
 * guard (`__dypaiSafeKey__` → `sanitizeProperty`) so a key that RESOLVES to
 * `constructor` / `__proto__` / `prototype` / … throws at runtime, and reject
 * static unsafe property access up front. This closes the bracket/computed
 * escape (`URL['con'+'structor']('return process')()`) that the regex can't
 * see, and the destructuring read `{ ['constructor']: c } = URL`.
 *
 * Note: `node:vm` is realm isolation, NOT a security boundary on its own — a
 * complete defense also requires running user code without platform secrets in
 * scope (worker thread / isolated-vm). This guard closes the known prototype
 * property-name paths to the host `Function` constructor.
 */
export function sanitizeCodeBlockSource(code: string): string {
  // The guard binding must not be shadowable by the user code itself.
  if (code.includes(SAFE_KEY_GUARD)) {
    throw new CodeSandboxError(
      `Code may not reference the internal guard ${SAFE_KEY_GUARD}.`,
    );
  }

  let ast: AstNode;
  try {
    ast = acorn.parse(code, {
      ecmaVersion: "latest",
      sourceType: "script",
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
    }) as unknown as AstNode;
  } catch (err) {
    // Match the vm.Script compile path's wording ("Syntax error: …") so callers
    // that match on /syntax/i keep working.
    throw new CodeSandboxError(
      `Syntax error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const computedKeySpans: Array<{ start: number; end: number }> = [];
  walkAst(ast, (node) => {
    if (node.type === "MemberExpression") {
      const property = node.property as AstNode & { name?: string };
      if (node.computed === true) {
        computedKeySpans.push({ start: property.start, end: property.end });
        return;
      }
      if (property.type === "Identifier" && property.name && UNSAFE_PROPERTIES.has(property.name)) {
        throw new CodeSandboxError(
          `Access to "${property.name}" is not allowed due to security concerns`,
        );
      }
      return;
    }
    // Computed property keys — object literals `{ [k]: v }` (creation) and
    // destructuring `{ [k]: v } = obj` (read). Guarding the key blocks
    // `constructor`/`__proto__` exfiltration via computed destructuring.
    if (node.type === "Property") {
      const key = node.key as AstNode & { name?: string };
      if (node.computed === true) {
        computedKeySpans.push({ start: key.start, end: key.end });
        return;
      }
      if (key.type === "Identifier" && key.name && UNSAFE_PROPERTIES.has(key.name)) {
        throw new CodeSandboxError(
          `Access to "${key.name}" is not allowed due to security concerns`,
        );
      }
    }
  });

  if (computedKeySpans.length === 0) return code;
  return wrapComputedKeys(code, computedKeySpans);
}

function freezeShallowValue(value: unknown): unknown {
  if (value && typeof value === "object") {
    if (Array.isArray(value)) return Object.freeze([...value]);
    return Object.freeze({ ...(value as Record<string, unknown>) });
  }
  return value;
}

// ─── VM context factory ──────────────────────────────────────────────

function createVmContext(
  ctx: CodeBlockContext,
  consoleLogs: Array<{ level: "log" | "warn" | "error"; args: unknown[] }>,
  maxLogs: number,
): vm.Context {
  const captureLog = (level: "log" | "warn" | "error") => (...args: unknown[]) => {
    if (consoleLogs.length < maxLogs) {
      // Serialize to avoid passing VM objects out — keep it simple
      const safeArgs = args.map((a) => {
        try {
          return typeof a === "object" && a !== null ? JSON.parse(JSON.stringify(a)) : a;
        } catch {
          return String(a);
        }
      });
      consoleLogs.push({ level, args: safeArgs });
    }
  };

  // Freeze nodes to prevent mutation of workflow state
  const frozenNodes: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(ctx.nodes)) {
    frozenNodes[key] = value;
  }
  Object.freeze(frozenNodes);

  // Built-ins injected into the VM. Some (URL, TextEncoder, atob, …) are
  // host-realm constructors, and the db/http/dypai/storage helpers are host
  // objects — each carries the host `Function` via `.constructor`. We do NOT
  // rely on vm realm isolation alone: `sanitizeCodeBlockSource` rewrites every
  // computed key through `__dypaiSafeKey__` (below) and the regex blocks static
  // `.constructor`/`.__proto__`/`.prototype`/`eval(`/`Function(`, so the
  // prototype property-name paths to the host Function constructor are closed.
  const sandbox: Record<string, unknown> = {
    // Runtime guard for computed member/property keys (rewritten by
    // sanitizeCodeBlockSource). Throws when a resolved key is in
    // UNSAFE_PROPERTIES (constructor / __proto__ / prototype / …).
    [SAFE_KEY_GUARD]: sanitizeProperty,
    // Safe value built-ins (no constructors that we'll freeze)
    Math,
    JSON,
    parseInt,
    parseFloat,
    isNaN: Number.isNaN,
    isFinite: Number.isFinite,
    Infinity,
    NaN,
    undefined,
    encodeURI,
    encodeURIComponent,
    decodeURI,
    decodeURIComponent,
    atob: globalThis.atob,
    btoa: globalThis.btoa,
    structuredClone: globalThis.structuredClone,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    // Console (captured)
    console: Object.freeze({
      log: captureLog("log"),
      warn: captureLog("warn"),
      error: captureLog("error"),
      info: captureLog("log"),
      debug: captureLog("log"),
    }),
    // Workflow context
    __data__: ctx.data,
    __input__: freezeShallowValue(ctx.input ?? ctx.data),
    __nodes__: frozenNodes,
    __user__: ctx.user !== undefined && ctx.user !== null ? Object.freeze({ ...ctx.user }) : null,
    __env__: Object.freeze({ ...ctx.env }),
    __secrets__: Object.freeze({ ...(ctx.secrets ?? {}) }),
    // Phase 2 helpers (only injected if provided)
    // Descompresión acotada. Es una función pura del anfitrión, del mismo tipo
    // que db/http/storage, y NUNCA debe convertirse en un helper del puente
    // RPC: ahí la expansión ocurriría en el proceso compartido. En Compute la
    // hace el isolate con DecompressionStream. DYP-277.
    __compress__: Object.freeze({
      gunzip: async (input: unknown, options?: GunzipOptions) => gunzipBounded(input, options),
    }),
    __db__: ctx.helpers?.db ?? null,
    __http__: ctx.helpers?.http ?? null,
    __dypai__: ctx.helpers?.dypai ?? null,
    __storage__: ctx.helpers?.storage ?? null,
  };

  const vmContext = vm.createContext(sandbox);

  // Freeze prototypes of VM-internal constructors (NOT the outer realm's).
  // NOTE: Error is intentionally NOT frozen — freezing Error.prototype prevents
  // new Error("msg") from setting .message, which breaks all error handling.
  vm.runInContext(
    `
    [Object, Array, String, Number, Boolean, RegExp, Map, Set, Date, Promise]
      .forEach(ctor => { if (ctor.prototype) Object.freeze(ctor.prototype); });
    Object.freeze(Object);
    Object.freeze(Array);
    `,
    vmContext,
    { timeout: 1000 },
  );

  return vmContext;
}

// ─── Wrapper code ────────────────────────────────────────────────────

/**
 * Wraps user code so that legacy main(data[, ctx]) keeps working, while
 * agent-first main(ctx) / main({ input, nodes }) receives the full context.
 * The __*__ variables are injected via the VM context and NOT exposed to user code.
 */
function wrapUserCode(code: string): string {
  return `
(async () => {
  "use strict";
  const data = __data__;
  const input = __input__;
  const automation = input && typeof input === "object" && input.__automation__ ? input.__automation__ : {};
  const nodes = __nodes__;
  const user = __user__;
  const env = __env__;
  const db = __db__;
  const http = __http__;
  const dypai = __dypai__;
  const storage = __storage__;
  const now = new Date().toISOString();
  // secrets is exposed ONLY via ctx.secrets (and destructuring from ctx) — deliberately
  // NOT as a top-level "const secrets" — so existing user code that declares its own
  // \`secrets\` variable keeps compiling and running unchanged.
  // compress se expone SOLO por ctx, por el mismo motivo que secrets: un
  // \`const compress\` de primer nivel rompería el código de usuario que ya
  // declare esa variable.
  const __ctx__ = Object.freeze({ input, automation, nodes, user, env, secrets: __secrets__, db, http, dypai, storage, compress: __compress__, now });

  ${code}

  if (typeof main !== "function") {
    throw new Error("Code must define a main(data, ctx) function.");
  }
  function __readFirstParam__(srcRaw) {
    const src = String(srcRaw || "").trim();
    const arrow = src.indexOf("=>");
    const open = src.indexOf("(");
    if (arrow >= 0 && (open < 0 || arrow < open)) {
      const before = src.slice(0, arrow).trim().replace(/^async\\s+/, "").trim();
      if (!before || before.includes(" ") || before.includes("=")) return { name: "", destructured: false };
      return {
        name: before[0] === "{" || before[0] === "[" ? "" : before,
        destructured: before[0] === "{" || before[0] === "[",
      };
    }
    if (open < 0) return { name: "", destructured: false };
    let depth = 0;
    let first = "";
    for (let i = open + 1; i < src.length; i += 1) {
      const ch = src[i];
      if (ch === "(" || ch === "{" || ch === "[") depth += 1;
      else if (ch === ")" || ch === "}" || ch === "]") {
        if (depth === 0 && ch === ")") break;
        depth = Math.max(0, depth - 1);
      }
      if (ch === "," && depth === 0) break;
      first += ch;
    }
    first = first.trim();
    if (!first) return { name: "", destructured: false };
    if (first[0] === "{" || first[0] === "[") return { name: "", destructured: true };
    const eq = first.indexOf("=");
    if (eq >= 0) first = first.slice(0, eq).trim();
    if (/^[A-Za-z_$][\\w$]*$/.test(first)) return { name: first, destructured: false };
    return { name: "", destructured: false };
  }

  const __firstParam__ = __readFirstParam__(main.toString());
  const __ctxOnly__ = main.length <= 1
    && (
      __firstParam__.destructured
      || __firstParam__.name === "ctx"
      || __firstParam__.name === "context"
    );
  if (__ctxOnly__) return await main(__ctx__);
  if (main.length === 1) return await main(data);
  if (main.length === 0) return await main();
  return await main(data, __ctx__);
})()
`;
}

// ─── Output validation ───────────────────────────────────────────────

const MAX_OUTPUT_SIZE = 5 * 1024 * 1024; // 5MB

function validateOutput(output: unknown): unknown {
  if (output === undefined || output === null) return output;

  // Must be JSON-serializable (also catches circular refs)
  let serialized: string;
  try {
    serialized = JSON.stringify(output);
  } catch (err: any) {
    if (err.message?.includes("circular") || err.message?.includes("cyclic")) {
      throw new CodeSandboxError("Return value contains circular references — cannot serialize.");
    }
    throw new CodeSandboxError(`Return value is not JSON-serializable: ${err.message}`);
  }

  if (serialized.length > MAX_OUTPUT_SIZE) {
    throw new CodeSandboxError(
      `Return value too large (${(serialized.length / 1024 / 1024).toFixed(1)}MB). Maximum is 5MB.`,
    );
  }

  // Re-parse to strip non-serializable artifacts (functions, symbols, etc.)
  return JSON.parse(serialized);
}

// ─── In-process VM guard ─────────────────────────────────────────────

export type InProcessVmGuardMode = "off" | "shadow" | "enforce";

/**
 * The rule itself, free of environment lookups so it can be tested directly.
 *
 * Kept separate on purpose: mocking the config module to exercise this would
 * leak the mock into every test file that runs afterwards.
 */
export function inProcessVmDecision(
  mode: InProcessVmGuardMode,
  poolMode: boolean,
): "allow" | "record" | "block" {
  // A dedicated engine serves exactly one tenant, so the legacy VM is the
  // sanctioned runtime there and the guard must stay out of its way.
  if (!poolMode || mode === "off") return "allow";
  return mode === "enforce" ? "block" : "record";
}

/**
 * Refuse to run project JavaScript inside a process that holds platform-wide
 * secrets.
 *
 * Routing already sends pool traffic to the isolated runtimes, but it decides
 * from the request; this decides from the process, which is what actually sets
 * the blast radius. The pool engine carries PLATFORM_ENCRYPTION_KEY and
 * CONFIG_DATABASE_URL, so an escape here does not expose the calling project —
 * it exposes every tenant's secrets. That asymmetry is why the check belongs on
 * the dangerous function rather than on one router: a future caller, or a
 * request that arrives without the context the router keys on, must not be able
 * to reopen the path in silence.
 */
export function assertInProcessVmAllowed(): void {
  const decision = inProcessVmDecision(getSettings().INPROCESS_JS_VM_GUARD, isPoolMode());
  if (decision === "allow") return;

  const message =
    "In-process JavaScript (node:vm) was reached in pool mode. Project code must run "
    + "in the isolated Compute/Cloudflare runtime because this process holds "
    + "platform-wide secrets.";

  if (decision === "record") {
    // Loud on purpose, and with a stack: the whole point of shadow mode is to
    // name the caller that nobody knew existed.
    logger.error(`[sandbox] ${message} Allowed by INPROCESS_JS_VM_GUARD=shadow.`, {
      caller: new Error("in-process VM reached").stack,
    });
    return;
  }

  throw new CodeSandboxError(message);
}

// ─── Main entry point ────────────────────────────────────────────────

/**
 * Execute a user-provided JavaScript code block in the legacy VM context.
 *
 * Security:
 *   - Pool mode must never reach this function; it uses the per-project CF
 *     isolate or DYPAI Compute. `assertInProcessVmAllowed()` enforces that
 *     rather than assuming it.
 *   - `vm.createContext()` creates a separate realm for dedicated-mode compatibility.
 *   - Prototypes frozen inside VM (prevents pollution)
 *   - Regex pre-check blocks import()/require()/process.env patterns
 *   - Timeout enforced natively by VM (kills infinite loops)
 *   - Output validated for size + serializability
 */
export async function executeCodeBlock(
  code: string,
  context: CodeBlockContext,
  options: CodeBlockOptions = {},
): Promise<CodeBlockResult> {
  assertInProcessVmAllowed();

  const timeout = Math.min(Math.max(options.timeout ?? 5000, 100), 30000);
  const maxLogs = options.maxConsoleLogs ?? 50;

  // 1. Validate code
  if (!code || !code.trim()) {
    throw new CodeSandboxError("Code cannot be empty.");
  }
  validateCodeBlock(code);

  // 2. Sanitize computed keys (AST) — blocks prototype-escape via
  //    `x['con'+'structor']` / destructuring reads before we wrap & run it.
  const sanitizedCode = sanitizeCodeBlockSource(code);

  // 3. Create isolated VM context
  const consoleLogs: Array<{ level: "log" | "warn" | "error"; args: unknown[] }> = [];
  const vmContext = createVmContext(context, consoleLogs, maxLogs);

  // 4. Compile + execute
  const wrappedCode = wrapUserCode(sanitizedCode);
  let script: vm.Script;
  try {
    script = new vm.Script(wrappedCode, { filename: "user-code.js" });
  } catch (err: any) {
    throw new CodeSandboxError(`Syntax error: ${err.message}`);
  }

  let rawOutput: unknown;
  try {
    // runInContext returns a Promise (our wrapper is async IIFE)
    const promise = script.runInContext(vmContext, { timeout });
    rawOutput = await promise;
  } catch (err: any) {
    if (err.code === "ERR_SCRIPT_EXECUTION_TIMEOUT" || err.message?.includes("Script execution timed out")) {
      throw new CodeSandboxError(`Execution timed out after ${timeout}ms. Check for infinite loops or heavy computation.`);
    }
    // Errors from the VM realm may not have .message (different Error prototype).
    // Extract the message from toString(), name+message, or stringify.
    const msg = err.message || err.toString?.() || String(err) || "Unknown execution error";
    const wrapped = new CodeSandboxError(msg);
    // A child endpoint's expectation failure (ctx.dypai.run, DYP-266) that the
    // user code let escape: this node fails as user code — never as an
    // expectation of the parent — and the structured cause travels with it.
    if (isExpectationError(err)) {
      (wrapped as Error & { cause?: unknown }).cause = {
        code: err.code,
        reason_code: err.reason_code,
        expect_result: err.expect_result,
      };
    } else {
      const cause = describeRunFailure(err).error_detail?.cause;
      if (cause) wrapped.cause = cause;
    }
    throw wrapped;
  }

  // 5. Validate output
  const output = validateOutput(rawOutput);

  return { output, logs: consoleLogs };
}

// ─── Error class ─────────────────────────────────────────────────────

export class CodeSandboxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CodeSandboxError";
  }
}
