import { databaseInfrastructureCause } from "../core/database-infrastructure-error";
/**
 * Expectations (DYP-266): the flow declared, with `.expect(fn)`, conditions its
 * FINAL OUTPUT must satisfy. `status: success` only says the run finished; an
 * expectation says whether it produced. An automation that runs on time,
 * throws nothing and leaves the queue undrained ends here as
 * `failed` / `reason_code: expect_failed` instead of a green row.
 *
 * What arrives from the database is a small declarative tree compiled by
 * `@dypai-ai/flow` (never user code). It is validated again here — the row is
 * untrusted input — BEFORE the first node runs (`prepareExpectations`), and
 * evaluated locally on the produced response: no Compute, no Redis, no
 * Postgres, no network. A malformed or unknown-version document fails the run
 * closed instead of being ignored: a runtime that cannot honour an expectation
 * must not report success. `EXPECTATIONS_MODE=reject` makes this runtime
 * refuse every workflow that carries expectations, which is the rollback
 * posture: visible failures, never silent successes.
 *
 * Semantics (three outcomes, pinned by `__tests__/expect.vectors.json`, the
 * twin of the vectors in @dypai-ai/flow):
 *   - A rule PASSES only when the predicate evaluates to exactly `true`.
 *   - A missing property, a comparison between incompatible types, or any
 *     operator applied to one of those, is INDETERMINATE: the rule fails and
 *     names the path or the mismatch. Negation does not turn it into a pass;
 *     `||` may still pass when another alternative evaluates to exactly true.
 *   - The explicit way to accept an absent field is `r.x === undefined`.
 *   - `===` / `!==` are strict equality; `<` `<=` `>` `>=` compare two numbers
 *     (non-NaN) or two strings, nothing else — no coercion.
 */
import { isSensitiveKey, redactSecrets, type SecretSource } from "../core/redact-secrets";
import { parseResponseCardinality } from "../core/responseContract";

export const EXPECT_FAILED_CODE = "EXPECT_FAILED" as const;
export const EXPECT_FAILED_REASON = "expect_failed" as const;
export const EXPECT_RUNTIME_REJECTED = "EXPECT_RUNTIME_REJECTED" as const;
export const EXPECT_DEFINITION_INVALID = "EXPECT_DEFINITION_INVALID" as const;
export const EXPECTATIONS_VERSION = 1 as const;

export type ExpectationsMode = "enforce" | "reject";

/** Identical to EXPECT_LIMITS in @dypai-ai/flow and EXPECTATIONS_LIMITS in workflow-core. */
export const EXPECTATION_LIMITS = {
  maxRules: 16,
  maxDepth: 32,
  maxPathLength: 16,
  maxSegmentLength: 128,
  maxWidth: 32,
  maxNodesPerRule: 256,
  maxDocumentBytes: 32 * 1024,
  maxStringLiteralLength: 500,
  maxMessageLength: 500,
  maxSourceLength: 2000,
  /** Observed values kept per failing rule. */
  maxObserved: 24,
  /** Strings longer than this are summarized (after redaction), never stored whole. */
  maxObservedString: 120,
} as const;

export type ExpectCompareOp = "eq" | "ne" | "gt" | "gte" | "lt" | "lte";

export type ExpectExpr =
  | { op: "literal"; value: string | number | boolean | null }
  | { op: "undefined" }
  | { op: "get"; path: Array<string | number> }
  | { op: "not"; arg: ExpectExpr }
  | { op: "and"; args: ExpectExpr[] }
  | { op: "or"; args: ExpectExpr[] }
  | { op: ExpectCompareOp; left: ExpectExpr; right: ExpectExpr };

export type Expectation = {
  id: string;
  message: string;
  source?: string;
  predicate: ExpectExpr;
};

export type Expectations = {
  version: typeof EXPECTATIONS_VERSION;
  rules: Expectation[];
};

export type ExpectationFailureReason =
  | "predicate_false"
  | "indeterminate"
  | "invalid_definition"
  | "runtime_rejected";

export type ExpectationFailure = {
  id: string;
  message: string;
  source?: string;
  reason: ExpectationFailureReason;
  /** Bounded, redacted view of the paths the predicate read (`result.summary.restan`). */
  observed?: Record<string, unknown>;
  detail?: string;
};

export type ExpectResult = {
  passed: boolean;
  evaluated: number;
  failures: ExpectationFailure[];
};

/** Reason attached to a failed run, persisted next to the error message. */
export type RunFailureDetails = {
  reason_code?: string;
  error_detail?: Record<string, unknown>;
};

/** Validated document, ready to evaluate. Produced before any node runs. */
export type PreparedExpectations = {
  expectations: Expectations;
};

const COMPARE_OPS = new Set<string>(["eq", "ne", "gt", "gte", "lt", "lte"]);
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const ID_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export class ExpectationFailedError extends Error {
  readonly code = EXPECT_FAILED_CODE;
  readonly reason_code = EXPECT_FAILED_REASON;
  readonly expect_result: ExpectResult;

  constructor(result: ExpectResult, message?: string) {
    super(message ?? expectationFailureMessage(result));
    this.name = "ExpectationFailedError";
    this.expect_result = result;
  }
}

/** A preflight refusal is NOT a postcondition: no output has been evaluated. */
export class ExpectationPreflightError extends Error {
  readonly code: typeof EXPECT_RUNTIME_REJECTED | typeof EXPECT_DEFINITION_INVALID;
  readonly reason_code: "expectations_rejected" | "expectations_invalid";
  readonly expect_result: ExpectResult;

  constructor(result: ExpectResult, message?: string) {
    super(message ?? expectationFailureMessage(result));
    this.name = "ExpectationPreflightError";
    this.expect_result = result;
    const rejected = result.failures[0]?.reason === "runtime_rejected";
    this.code = rejected ? EXPECT_RUNTIME_REJECTED : EXPECT_DEFINITION_INVALID;
    this.reason_code = rejected ? "expectations_rejected" : "expectations_invalid";
  }
}

export function isExpectationPreflightError(error: unknown): error is ExpectationPreflightError {
  return isRecord(error)
    && (error.code === EXPECT_RUNTIME_REJECTED || error.code === EXPECT_DEFINITION_INVALID)
    && isRecord(error.expect_result) && Array.isArray(error.expect_result.failures);
}

export function isExpectationError(error: unknown): error is ExpectationFailedError | ExpectationPreflightError {
  return isExpectationFailedError(error) || isExpectationPreflightError(error);
}

export function expectationHttpStatus(error: ExpectationFailedError | ExpectationPreflightError): 500 | 503 | 422 {
  return error.code === EXPECT_RUNTIME_REJECTED ? 503 : error.code === EXPECT_DEFINITION_INVALID ? 422 : 500;
}

export function expectationFailureMessage(result: ExpectResult): string {
  const first = result.failures[0];
  if (!first) return "Expectation failed";
  let head: string;
  switch (first.reason) {
    case "invalid_definition":
      head = `Expectations could not be evaluated: ${first.message}`;
      break;
    case "runtime_rejected":
      head = `Expectations rejected by this runtime: ${first.message}`;
      break;
    default:
      head = `Expectation '${first.id}' failed: ${first.message}`;
  }
  const rest = result.failures.length - 1;
  return rest > 0 ? `${head} (+${rest} more)` : head;
}

/**
 * Duck-typed on purpose: the error may have crossed a worker boundary, a
 * Compute RPC or a second copy of this module, and `instanceof` would lie.
 */
export function isExpectationFailedError(error: unknown): error is Error & {
  code: typeof EXPECT_FAILED_CODE;
  reason_code: typeof EXPECT_FAILED_REASON;
  expect_result: ExpectResult;
} {
  return isRecord(error)
    && error.code === EXPECT_FAILED_CODE
    && isRecord(error.expect_result)
    && Array.isArray(error.expect_result.failures);
}

/**
 * What to persist next to `error` for a failed run. Empty for ordinary
 * failures. A parent whose CHILD (`ctx.dypai.run`) failed its expectations is
 * an ordinary node failure with the child's cause attached — not an
 * expectation failure of its own.
 */
export function describeRunFailure(error: unknown): RunFailureDetails {
  if (isExpectationError(error)) {
    return {
      reason_code: error.reason_code,
      error_detail: { expect_result: error.expect_result },
    };
  }
  const cause = isRecord(error) ? error.cause : undefined;
  const infrastructure = databaseInfrastructureCause(error) || databaseInfrastructureCause(cause);
  if (infrastructure) return {
    reason_code: infrastructure.code.toLowerCase(),
    error_detail: { code: infrastructure.code, cause: infrastructure },
  };
  if (isExpectationError(cause)) {
    return {
      error_detail: {
        cause: {
          code: cause.code,
          reason_code: cause.reason_code,
          ...(isRecord(cause.expect_result) ? { expect_result: boundedCauseDiagnostic(cause.expect_result) } : {}),
        },
      },
    };
  }
  return {};
}

// Compute/VM causes are untrusted. Omit oversized strings in full rather
// than truncating a secret into an unredactable prefix. Callers still apply
// the run's value redaction after this bounded copy.
function boundedCauseDiagnostic(value: unknown, depth = 0, budget = { remaining: 1024 }): unknown {
  if (--budget.remaining < 0) return "[omitted: diagnostic budget]";
  if (typeof value === "string") return value.length <= 2000 ? value : "[omitted: oversized diagnostic]";
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= 6 || typeof value !== "object") return "[omitted]";
  if (Array.isArray(value)) return value.slice(0, EXPECTATION_LIMITS.maxRules).map((item) => boundedCauseDiagnostic(item, depth + 1, budget));
  return Object.fromEntries(Object.keys(value).slice(0, 32)
    .filter((key) => !FORBIDDEN_SEGMENTS.has(key) && key.length <= 512)
    .map((key) => [key, boundedCauseDiagnostic((value as Record<string, unknown>)[key], depth + 1, budget)]));
}

/**
 * Expectations see the response as the caller sees it: the published
 * cardinality (`single` unwraps a one-row array) applies before the rules.
 */
export function expectationSubject(lastResult: unknown, definition: { metadata?: unknown }): unknown {
  const metadata = isRecord(definition.metadata) ? definition.metadata : undefined;
  const cardinality = parseResponseCardinality(metadata?.response_cardinality);
  if (cardinality === "single" && Array.isArray(lastResult)) return lastResult[0];
  if (cardinality === "zero_or_one" && Array.isArray(lastResult)) return lastResult[0] ?? null;
  return lastResult;
}

/** A streamed (SSE) response has no final value to judge: the combination is refused. */
export function streamingConflictsWithExpectations(workflow: Record<string, unknown> | null | undefined): boolean {
  if (!workflow || typeof workflow !== "object") return false;
  const expectations = (workflow as { expectations?: unknown }).expectations;
  return expectations !== undefined && expectations !== null;
}

// ── Structural validation (the row is untrusted) ───────────────────────────
//
// Messages never interpolate values from the document except rule ids that
// already matched ID_PATTERN: a bad row cannot smuggle text into a diagnostic.

type Budget = { nodes: number };

function exprIssue(expr: unknown, depth: number, budget: Budget): string | null {
  budget.nodes += 1;
  if (budget.nodes > EXPECTATION_LIMITS.maxNodesPerRule) return `predicate has more than ${EXPECTATION_LIMITS.maxNodesPerRule} operations`;
  if (depth > EXPECTATION_LIMITS.maxDepth) return `predicate nests deeper than ${EXPECTATION_LIMITS.maxDepth} levels`;
  if (!isRecord(expr) || typeof expr.op !== "string") return "predicate node must be an object with an 'op'";
  switch (expr.op) {
    case "literal": {
      const value = expr.value;
      if (value === null || typeof value === "boolean") return null;
      if (typeof value === "number") return Number.isFinite(value) ? null : "literal number must be finite";
      if (typeof value === "string") {
        return value.length <= EXPECTATION_LIMITS.maxStringLiteralLength
          ? null
          : `string literal exceeds ${EXPECTATION_LIMITS.maxStringLiteralLength} characters`;
      }
      return "literal value must be a finite number, string, boolean or null";
    }
    case "undefined":
      return null;
    case "get": {
      if (!Array.isArray(expr.path)) return "get.path must be an array";
      if (expr.path.length > EXPECTATION_LIMITS.maxPathLength) {
        return `get.path exceeds ${EXPECTATION_LIMITS.maxPathLength} segments`;
      }
      for (const segment of expr.path) {
        if (typeof segment === "number") {
          if (!Number.isInteger(segment) || segment < 0) return "get.path index must be a non-negative integer";
          continue;
        }
        if (typeof segment !== "string" || !segment.length) return "get.path segments must be property names or non-negative integers";
        if (segment.length > EXPECTATION_LIMITS.maxSegmentLength) return `get.path segment exceeds ${EXPECTATION_LIMITS.maxSegmentLength} characters`;
        if (FORBIDDEN_SEGMENTS.has(segment)) return "get.path cannot read prototype members";
      }
      return null;
    }
    case "not":
      return exprIssue(expr.arg, depth + 1, budget);
    case "and":
    case "or": {
      if (!Array.isArray(expr.args) || expr.args.length < 2) return `${expr.op}.args must list at least two operands`;
      if (expr.args.length > EXPECTATION_LIMITS.maxWidth) return `${expr.op}.args exceeds ${EXPECTATION_LIMITS.maxWidth} operands`;
      for (const arg of expr.args) {
        const issue = exprIssue(arg, depth + 1, budget);
        if (issue) return issue;
      }
      return null;
    }
    default:
      if (!COMPARE_OPS.has(expr.op)) return "unsupported predicate operation";
      return exprIssue(expr.left, depth + 1, budget) ?? exprIssue(expr.right, depth + 1, budget);
  }
}

/** Returns the parsed document, or a human-readable reason it cannot be trusted. */
export function parseExpectations(raw: unknown): { ok: true; expectations: Expectations } | { ok: false; issue: string } {
  if (!isRecord(raw)) return { ok: false, issue: "expectations must be an object { version, rules }" };
  if (raw.version !== EXPECTATIONS_VERSION) {
    return { ok: false, issue: `unsupported expectations version (this engine evaluates version ${EXPECTATIONS_VERSION})` };
  }
  if (!Array.isArray(raw.rules)) return { ok: false, issue: "expectations.rules must be an array" };
  if (raw.rules.length > EXPECTATION_LIMITS.maxRules) {
    return { ok: false, issue: `a workflow may declare at most ${EXPECTATION_LIMITS.maxRules} expectations` };
  }
  let bytes: number;
  try {
    bytes = JSON.stringify(raw).length;
  } catch {
    return { ok: false, issue: "expectations document is not serializable" };
  }
  if (bytes > EXPECTATION_LIMITS.maxDocumentBytes) {
    return { ok: false, issue: `expectations document exceeds ${EXPECTATION_LIMITS.maxDocumentBytes} bytes` };
  }
  const seen = new Set<string>();
  const rules: Expectation[] = [];
  for (let index = 0; index < raw.rules.length; index += 1) {
    const rule = raw.rules[index];
    if (!isRecord(rule)) return { ok: false, issue: `rule ${index} is not an object` };
    if (typeof rule.id !== "string" || !ID_PATTERN.test(rule.id)) return { ok: false, issue: `rule ${index} has an invalid id` };
    if (seen.has(rule.id)) return { ok: false, issue: `rule id '${rule.id}' is declared twice` };
    seen.add(rule.id);
    if (typeof rule.message !== "string" || !rule.message.trim()) return { ok: false, issue: `rule '${rule.id}' has no message` };
    if (rule.message.length > EXPECTATION_LIMITS.maxMessageLength) return { ok: false, issue: `rule '${rule.id}' message is too long` };
    if (rule.source !== undefined && (typeof rule.source !== "string" || rule.source.length > EXPECTATION_LIMITS.maxSourceLength)) {
      return { ok: false, issue: `rule '${rule.id}' source is invalid` };
    }
    const issue = exprIssue(rule.predicate, 1, { nodes: 0 });
    if (issue) return { ok: false, issue: `rule '${rule.id}': ${issue}` };
    rules.push({
      id: rule.id,
      message: rule.message.trim(),
      ...(typeof rule.source === "string" ? { source: rule.source } : {}),
      predicate: rule.predicate as ExpectExpr,
    });
  }
  return { ok: true, expectations: { version: EXPECTATIONS_VERSION, rules } };
}

function invalidDefinitionResult(issue: string, secrets: Iterable<SecretSource>): ExpectResult {
  return {
    passed: false,
    evaluated: 0,
    failures: redactSecrets([{
      id: "expectations",
      message: "the workflow's expectations are malformed; republish the flow with a current @dypai-ai/flow",
      reason: "invalid_definition" as const,
      detail: issue,
    }], secrets),
  };
}

/**
 * Validate the definition's expectations BEFORE the first node runs. Returns
 * undefined when the workflow declares none; throws ExpectationPreflightError
 * when the document cannot be evaluated or this runtime refuses expectations
 * (`EXPECTATIONS_MODE=reject`), so no side effect happens for a run that
 * could never be judged.
 */
export function prepareExpectations(
  definition: { expectations?: unknown },
  mode: ExpectationsMode = "enforce",
  secrets: Iterable<SecretSource> = [],
): PreparedExpectations | undefined {
  if (definition.expectations === undefined || definition.expectations === null) return undefined;
  if (mode === "reject") {
    throw new ExpectationPreflightError({
      passed: false,
      evaluated: 0,
      failures: [{
        id: "expectations",
        message: "EXPECTATIONS_MODE=reject: this engine build refuses workflows that declare expectations instead of ignoring them",
        reason: "runtime_rejected",
      }],
    });
  }
  const parsed = parseExpectations(definition.expectations);
  if (!parsed.ok) throw new ExpectationPreflightError(invalidDefinitionResult(parsed.issue, secrets));
  return { expectations: parsed.expectations };
}

// ── Evaluation ─────────────────────────────────────────────────────────────

export type ExpectTerm =
  | { kind: "value"; value: unknown }
  | { kind: "missing"; path: string }
  | { kind: "indeterminate"; reason: string };

const SAFE_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const COMPARE_SYMBOLS: Record<ExpectCompareOp, string> = { eq: "===", ne: "!==", gt: ">", gte: ">=", lt: "<", lte: "<=" };

export function formatExpectPath(path: Array<string | number>, rootName = "result"): string {
  let text = rootName;
  for (const segment of path) {
    if (typeof segment === "number") text += `[${segment}]`;
    else if (SAFE_IDENT.test(segment)) text += `.${segment}`;
    else text += `[${JSON.stringify(segment)}]`;
  }
  return text;
}

export function formatExpectExpr(expr: ExpectExpr, rootName = "result"): string {
  switch (expr.op) {
    case "literal":
      return typeof expr.value === "string" ? JSON.stringify(expr.value) : String(expr.value);
    case "undefined":
      return "undefined";
    case "get":
      return formatExpectPath(expr.path, rootName);
    case "not": {
      const inner = formatExpectExpr(expr.arg, rootName);
      return ["get", "literal", "undefined", "not"].includes(expr.arg.op) ? `!${inner}` : `!(${inner})`;
    }
    case "and":
      return expr.args.map((arg) => (arg.op === "or" ? `(${formatExpectExpr(arg, rootName)})` : formatExpectExpr(arg, rootName))).join(" && ");
    case "or":
      return expr.args.map((arg) => formatExpectExpr(arg, rootName)).join(" || ");
    default: {
      const wrap = (side: ExpectExpr) => {
        const text = formatExpectExpr(side, rootName);
        return side.op === "and" || side.op === "or" || side.op in COMPARE_SYMBOLS ? `(${text})` : text;
      };
      return `${wrap(expr.left)} ${COMPARE_SYMBOLS[expr.op]} ${wrap(expr.right)}`;
    }
  }
}

export function readExpectPath(subject: unknown, path: Array<string | number>): { found: boolean; value: unknown } {
  let current: unknown = subject;
  for (const segment of path) {
    if (current === null || current === undefined) return { found: false, value: undefined };
    if (typeof segment === "string" && FORBIDDEN_SEGMENTS.has(segment)) return { found: false, value: undefined };
    if (typeof current === "string") {
      if (segment !== "length") return { found: false, value: undefined };
      current = current.length;
      continue;
    }
    if (typeof current !== "object") return { found: false, value: undefined };
    if (Array.isArray(current)) {
      if (segment === "length") current = current.length;
      else if (typeof segment === "number" && segment < current.length) current = current[segment];
      else return { found: false, value: undefined };
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(current, segment)) return { found: false, value: undefined };
    current = (current as Record<string, unknown>)[segment as string];
  }
  if (current === undefined) return { found: false, value: undefined };
  return { found: true, value: current };
}

function describeType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  if (typeof value === "number" && Number.isNaN(value)) return "NaN";
  if (typeof value === "object") return "an object";
  if (typeof value === "string") return "a string";
  if (typeof value === "number") return "a number";
  if (typeof value === "boolean") return "a boolean";
  return typeof value;
}

function describeTerm(term: ExpectTerm, expr: ExpectExpr, rootName: string): string {
  if (term.kind === "missing") return `${term.path} is missing`;
  if (term.kind === "indeterminate") return term.reason;
  return `${formatExpectExpr(expr, rootName)} is ${describeType(term.value)}`;
}

function isComparable(op: ExpectCompareOp, left: unknown, right: unknown): boolean {
  if (op === "eq" || op === "ne") return true;
  if (typeof left === "number" && typeof right === "number") return !Number.isNaN(left) && !Number.isNaN(right);
  return typeof left === "string" && typeof right === "string";
}

export function compareExpectValues(op: ExpectCompareOp, left: unknown, right: unknown): boolean {
  switch (op) {
    case "eq": return left === right;
    case "ne": return left !== right;
    case "gt": return (left as number | string) > (right as number | string);
    case "gte": return (left as number | string) >= (right as number | string);
    case "lt": return (left as number | string) < (right as number | string);
    case "lte": return (left as number | string) <= (right as number | string);
    default: return false;
  }
}

/** Bounded description of an observed value — never the whole payload. Redact BEFORE calling. */
export function summarizeObserved(value: unknown): unknown {
  if (value === undefined) return { type: "undefined" };
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") {
    if (value.length <= EXPECTATION_LIMITS.maxObservedString) return value;
    return { type: "string", length: value.length, preview: `${value.slice(0, EXPECTATION_LIMITS.maxObservedString)}…` };
  }
  if (Array.isArray(value)) return { type: "array", length: value.length };
  // Even counting keys enumerates the entire object. Diagnostics only need
  // its type; they must not turn an existence check into a payload traversal.
  if (typeof value === "object") return { type: "object" };
  return { type: typeof value };
}

/**
 * Redact observed STRINGS in full — by value with the run's secrets and by
 * sensitive property name — and only then summarize. Never traverse objects.
 * Truncating first would let a long secret slip past the value match (B1).
 */
function observe(path: Array<string | number>, value: unknown, secrets: Iterable<SecretSource>): unknown {
  const lastKey = [...path].reverse().find((segment): segment is string => typeof segment === "string") ?? "value";
  if (typeof value === "string" && isSensitiveKey(lastKey)) return "[REDACTED]";
  if (typeof value !== "string") return summarizeObserved(value);
  const redacted = redactSecrets(value, secrets);
  return summarizeObserved(redacted);
}

type EvalContext = {
  subject: unknown;
  observed: Map<string, { path: Array<string | number>; found: boolean; value: unknown }>;
  rootName: string;
};

function evaluate(expr: ExpectExpr, ctx: EvalContext): ExpectTerm {
  switch (expr.op) {
    case "literal":
      return { kind: "value", value: expr.value };
    case "undefined":
      return { kind: "value", value: undefined };
    case "get": {
      const read = readExpectPath(ctx.subject, expr.path);
      const label = formatExpectPath(expr.path, ctx.rootName);
      if (ctx.observed.size < EXPECTATION_LIMITS.maxObserved) {
        // Retain a bounded set of references, not payload copies. Only failed
        // rules need a diagnostic; passing rules never redact their output.
        ctx.observed.set(label, { path: expr.path, ...read });
      }
      return read.found ? { kind: "value", value: read.value } : { kind: "missing", path: label };
    }
    case "not": {
      const inner = evaluate(expr.arg, ctx);
      if (inner.kind !== "value") {
        return { kind: "indeterminate", reason: `!${formatExpectExpr(expr.arg, ctx.rootName)} is indeterminate: ${describeTerm(inner, expr.arg, ctx.rootName)}` };
      }
      return { kind: "value", value: !inner.value };
    }
    case "and": {
      let last: ExpectTerm = { kind: "value", value: true };
      for (const arg of expr.args) {
        last = evaluate(arg, ctx);
        if (last.kind !== "value") return { kind: "indeterminate", reason: describeTerm(last, arg, ctx.rootName) };
        if (!last.value) return last;
      }
      return last;
    }
    case "or": {
      let pending: ExpectTerm | null = null;
      let last: ExpectTerm = { kind: "value", value: false };
      for (const arg of expr.args) {
        last = evaluate(arg, ctx);
        if (last.kind !== "value") {
          if (!pending) pending = { kind: "indeterminate", reason: describeTerm(last, arg, ctx.rootName) };
          continue;
        }
        if (last.value) return last;
      }
      return pending ?? last;
    }
    default: {
      const left = evaluate(expr.left, ctx);
      const right = evaluate(expr.right, ctx);
      if (left.kind === "indeterminate") return left;
      if (right.kind === "indeterminate") return right;
      const equality = expr.op === "eq" || expr.op === "ne";
      if (left.kind === "missing" || right.kind === "missing") {
        // `r.x === undefined` / `!== undefined` is the explicit optional check.
        if (equality && (expr.right.op === "undefined" || expr.left.op === "undefined")
          && (left.kind === "missing") !== (right.kind === "missing")) {
          return { kind: "value", value: expr.op === "eq" };
        }
        const missing = left.kind === "missing" ? left : (right as { kind: "missing"; path: string });
        return { kind: "indeterminate", reason: `${missing.path} is missing` };
      }
      if (!isComparable(expr.op, left.value, right.value)) {
        return {
          kind: "indeterminate",
          reason: `${formatExpectExpr(expr, ctx.rootName)} compares ${describeType(left.value)} with ${describeType(right.value)}`,
        };
      }
      return { kind: "value", value: compareExpectValues(expr.op, left.value, right.value) };
    }
  }
}

function describeOutcomeValue(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === false) return "false";
  if (typeof value === "number") return `the number ${value}`;
  return describeType(value);
}

/** Evaluate an already validated document against the response. Pure and local. */
export function evaluatePreparedExpectations(
  prepared: PreparedExpectations,
  subject: unknown,
  secrets: Iterable<SecretSource> = [],
): ExpectResult {
  const failures: ExpectationFailure[] = [];
  for (const rule of prepared.expectations.rules) {
    const ctx: EvalContext = { subject, observed: new Map(), rootName: "result" };
    const term = evaluate(rule.predicate, ctx);
    if (term.kind === "value" && term.value === true) continue;
    failures.push({
      id: rule.id,
      message: rule.message,
      ...(rule.source ? { source: rule.source } : {}),
      reason: term.kind === "value" ? "predicate_false" : "indeterminate",
      observed: Object.fromEntries([...ctx.observed].map(([label, read]) => [
        label, read.found ? observe(read.path, read.value, secrets) : { type: "missing" },
      ])),
      detail: term.kind === "value"
        ? `predicate evaluated to ${describeOutcomeValue(term.value)}, not true`
        : describeTerm(term, rule.predicate, "result"),
    });
  }
  return {
    passed: failures.length === 0,
    evaluated: prepared.expectations.rules.length,
    // Observed values were redacted before summarizing; the pass here covers
    // messages and sources that came from the row.
    failures: failures.length ? redactSecrets(failures, secrets) : failures,
  };
}

/** Parse + evaluate in one step. Prefer prepareExpectations before running nodes. */
export function evaluateExpectations(raw: unknown, subject: unknown, secrets: Iterable<SecretSource> = []): ExpectResult {
  const parsed = parseExpectations(raw);
  if (!parsed.ok) return invalidDefinitionResult(parsed.issue, secrets);
  return evaluatePreparedExpectations({ expectations: parsed.expectations }, subject, secrets);
}

/**
 * Apply the definition's expectations to the produced response. Returns the
 * result when they hold, throws ExpectationFailedError when they do not, and
 * returns undefined when the workflow declares none.
 */
export function assertExpectations(
  definition: { expectations?: unknown; metadata?: unknown },
  lastResult: unknown,
  secrets: Iterable<SecretSource> = [],
  prepared?: PreparedExpectations,
): ExpectResult | undefined {
  const ready = prepared ?? prepareExpectations(definition, "enforce", secrets);
  if (!ready) return undefined;
  const result = evaluatePreparedExpectations(ready, expectationSubject(lastResult, definition), secrets);
  if (!result.passed) throw new ExpectationFailedError(result);
  return result;
}
