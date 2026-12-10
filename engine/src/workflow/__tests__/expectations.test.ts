import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { GraphScheduler } from "../graphScheduler";
import { Orchestrator } from "../orchestrator";
import { debugEventBus } from "../../core/debugEventBus";
import { telemetry } from "../../core/telemetry";
import { getSettings } from "../../core/config";
import {
  EXPECTATION_LIMITS,
  EXPECT_FAILED_CODE,
  EXPECT_FAILED_REASON,
  ExpectationFailedError,
  ExpectationPreflightError,
  isExpectationPreflightError,
  assertExpectations,
  describeRunFailure,
  evaluateExpectations,
  expectationSubject,
  isExpectationFailedError,
  parseExpectations,
  prepareExpectations,
  streamingConflictsWithExpectations,
  summarizeObserved,
  type ExpectExpr,
} from "../expectations";
import vectors from "./expect.vectors.json";

/**
 * DYP-266: una automatización que corre a su hora, no lanza nada y no
 * produce debe terminar `failed` / `expect_failed`, no `success`. Estas
 * pruebas cubren el evaluador (puro, local, tres resultados, cerrado ante
 * definiciones inválidas) y el punto único de aplicación en el orquestador.
 */

const rule = (id: string, predicate: unknown, message = `rule ${id}`) => ({ id, message, source: `r.${id}`, predicate });
const get = (...path: Array<string | number>) => ({ op: "get", path });
const lit = (value: unknown) => ({ op: "literal", value });

const queueDrained = {
  version: 1,
  rules: [
    rule("queue_drained", { op: "eq", left: get("summary", "restan"), right: lit(0) }, "Reports still pending"),
    rule("ingested", { op: "gt", left: get("summary", "ingested"), right: lit(0) }, "Nothing ingested"),
  ],
};

describe("evaluateExpectations", () => {
  it("passes when every rule evaluates to exactly true", () => {
    const result = evaluateExpectations(queueDrained, { summary: { restan: 0, ingested: 12 } });
    expect(result).toEqual({ passed: true, evaluated: 2, failures: [] });
  });

  it("fails with the rule id, static message, reason and a bounded view of what it read", () => {
    const result = evaluateExpectations(queueDrained, { summary: { restan: 14, ingested: 0 } });
    expect(result.passed).toBe(false);
    expect(result.evaluated).toBe(2);
    expect(result.failures).toEqual([
      {
        id: "queue_drained",
        message: "Reports still pending",
        source: "r.queue_drained",
        reason: "predicate_false",
        observed: { "result.summary.restan": 14 },
        detail: "predicate evaluated to false, not true",
      },
      {
        id: "ingested",
        message: "Nothing ingested",
        source: "r.ingested",
        reason: "predicate_false",
        observed: { "result.summary.ingested": 0 },
        detail: "predicate evaluated to false, not true",
      },
    ]);
  });

  it("agrees with every shared vector (twin of @dypai-ai/flow's expect.vectors.json)", () => {
    expect(vectors.vectors.length).toBeGreaterThan(40);
    for (const vector of vectors.vectors) {
      const doc = { version: 1, rules: [rule("v", vector.predicate as ExpectExpr, vector.name)] };
      const result = evaluateExpectations(doc, vector.subject);
      const got = result.passed ? "pass" : result.failures[0]!.reason === "indeterminate" ? "indeterminate" : "fail";
      expect(got, vector.name).toBe(vector.expect);
      if ("detail" in vector && vector.detail) {
        expect(result.failures[0]?.detail, vector.name).toContain(vector.detail);
      }
    }
  });

  it("reports the two false-success cases from the review as indeterminate", () => {
    const bothMissing = { version: 1, rules: [rule("eq", { op: "eq", left: get("summary", "actual"), right: get("summary", "expected") })] };
    const a = evaluateExpectations(bothMissing, { summary: {} });
    expect(a.passed).toBe(false);
    expect(a.failures[0]).toMatchObject({ reason: "indeterminate", detail: "result.summary.actual is missing" });
    expect(a.failures[0]?.observed).toEqual({ "result.summary.actual": { type: "missing" }, "result.summary.expected": { type: "missing" } });

    const negated = { version: 1, rules: [rule("neg", { op: "not", arg: { op: "gt", left: get("summary", "pending"), right: lit(0) } })] };
    const b = evaluateExpectations(negated, { summary: { pending: "10" } });
    expect(b.passed).toBe(false);
    expect(b.failures[0]?.reason).toBe("indeterminate");
    expect(b.failures[0]?.detail).toContain("compares a string with a number");
  });

  it("never lets a missing or mistyped field pass an ordering comparison", () => {
    const gtZero = { version: 1, rules: [rule("n", { op: "gt", left: get("count"), right: lit(0) })] };
    for (const subject of [{}, { count: "10" }, { count: null }, { count: [1] }, { count: Number.NaN }, null, "text"]) {
      const result = evaluateExpectations(gtZero, subject);
      expect(result.passed).toBe(false);
      expect(result.failures[0]?.reason).toBe("indeterminate");
    }
    const ltFive = { version: 1, rules: [rule("n", { op: "lt", left: get("count"), right: lit(5) })] };
    expect(evaluateExpectations(ltFive, {}).passed).toBe(false); // `undefined < 5` would be true in JS
    expect(evaluateExpectations(ltFive, { count: 3 }).passed).toBe(true);
  });

  it("only an exact true passes; truthy values are reported with a detail", () => {
    const truthy = { version: 1, rules: [rule("items", get("items"))] };
    const result = evaluateExpectations(truthy, { items: [1, 2] });
    expect(result.failures[0]).toMatchObject({ reason: "predicate_false", detail: "predicate evaluated to an array, not true" });
    expect(result.failures[0]?.observed).toEqual({ "result.items": { type: "array", length: 2 } });
  });

  it("never reaches prototype members and rejects them structurally", () => {
    expect(parseExpectations({ version: 1, rules: [rule("p", get("constructor"))] }).ok).toBe(false);
    expect(parseExpectations({ version: 1, rules: [rule("p", get("summary", "__proto__"))] }).ok).toBe(false);
    const own = { version: 1, rules: [rule("p", { op: "eq", left: get("toString"), right: { op: "undefined" } })] };
    expect(evaluateExpectations(own, {}).passed).toBe(true);
  });

  it("fails closed on a malformed, unbounded or unknown-version document", () => {
    const wide = { op: "or", args: new Array(EXPECTATION_LIMITS.maxWidth + 1).fill(lit(true)) };
    const chain = (n: number) => ({ op: "and", args: new Array(n).fill({ op: "eq", left: get("a"), right: lit(1) }) });
    const overBudget = { op: "or", args: new Array(4).fill(chain(30)) };
    for (const raw of [
      { version: 2, rules: [] },
      { version: "1", rules: [] },
      { version: 1, rules: [{ id: "x", message: "m", predicate: { op: "call" } }] },
      { version: 1, rules: [rule("Bad Id", lit(true))] },
      { version: 1, rules: [rule("dup", lit(true)), rule("dup", lit(true))] },
      { version: 1, rules: [rule("and1", { op: "and", args: [lit(true)] })] },
      { version: 1, rules: [rule("wide", wide)] },
      { version: 1, rules: [rule("budget", overBudget)] },
      { version: 1, rules: [rule("seg", get("a".repeat(EXPECTATION_LIMITS.maxSegmentLength + 1)))] },
      { version: 1, rules: [rule("lit", lit("x".repeat(EXPECTATION_LIMITS.maxStringLiteralLength + 1)))] },
      { version: 1, rules: new Array(17).fill(null).map((_, i) => rule(`r${i}`, lit(true))) },
      { version: 1, rules: [{ ...rule("big", lit(true)), source: "s".repeat(EXPECTATION_LIMITS.maxSourceLength + 1) }] },
      "not an object",
      null,
    ]) {
      const result = evaluateExpectations(raw, { anything: true });
      expect(result.passed).toBe(false);
      expect(result.evaluated).toBe(0);
      expect(result.failures[0]).toMatchObject({ id: "expectations", reason: "invalid_definition" });
      expect(typeof result.failures[0]?.detail).toBe("string");
    }
    const big = {
      version: 1,
      rules: new Array(16).fill(null).map((_, i) => ({
        id: `r${i}`, message: "m".repeat(500), source: "s".repeat(2000),
        predicate: { op: "eq", left: get("a"), right: lit("x".repeat(400)) },
      })),
    };
    expect(evaluateExpectations(big, {}).failures[0]?.detail).toContain("bytes");
  });

  it("never interpolates document values into invalid-definition diagnostics", () => {
    const token = "sk_live_9f8e7d6c5b4a3210_" + "z".repeat(140);
    const result = evaluateExpectations({ version: token, rules: [] }, {}, [{ name: "SYNTHETIC", value: token }]);
    expect(JSON.stringify(result)).not.toContain(token);
    expect(JSON.stringify(result)).not.toContain(token.slice(0, 40));
    expect(result.failures[0]?.detail).toBe("unsupported expectations version (this engine evaluates version 1)");
  });

  it("redacts the whole observed value before summarizing, so a long secret never leaks a prefix", () => {
    const secret = "sk_live_" + "9f8e7d6c5b4a3210".repeat(12); // > 120 chars: crosses the summary limit
    const rules = { version: 1, rules: [rule("url", { op: "eq", left: get("url"), right: lit("done") })] };
    const result = evaluateExpectations(
      rules,
      { url: `https://example.invalid/?value=${secret}` },
      [{ name: "SYNTHETIC", value: secret }],
    );
    const json = JSON.stringify(result);
    expect(json).not.toContain(secret);
    expect(json).not.toContain(secret.slice(0, 70));
    expect(json).toContain("[secret:SYNTHETIC]");
  });

  it("redacts sensitive keys by name even when the value is unknown to the run", () => {
    const rules = { version: 1, rules: [rule("tok", { op: "eq", left: get("auth", "access_token"), right: lit("x") })] };
    const result = evaluateExpectations(rules, { auth: { access_token: "opaque-value-nobody-registered" } });
    expect(result.failures[0]?.observed).toEqual({ "result.auth.access_token": "[REDACTED]" });
    const nested = { version: 1, rules: [rule("obj", { op: "eq", left: get("auth"), right: lit("x") })] };
    expect(evaluateExpectations(nested, { auth: { password: "hunter22" } }).failures[0]?.observed)
      .toEqual({ "result.auth": { type: "object" } });
  });

  it("never walks array elements or enumerates object fields to observe a rule", () => {
    const items = new Proxy(new Array(100_000), {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) throw new Error("visited an element");
        return Reflect.get(target, key, receiver);
      },
    });
    const object = new Proxy({}, { ownKeys() { throw new Error("enumerated output"); } });
    for (const value of [items, object]) {
      for (const op of ["eq", "ne"]) {
        const raw = { version: 1, rules: [rule("exists", { op, left: get("items"), right: lit(null) })] };
        const result = evaluateExpectations(raw, { items: value });
        expect(result.passed).toBe(op === "ne");
      }
    }
  });

  it("does not redact observed output on the success path", () => {
    const secrets = { *[Symbol.iterator](): Generator<never> { throw new Error("unnecessary diagnostic redaction"); } };
    const raw = { version: 1, rules: [rule("ok", { op: "eq", left: get("value"), right: lit("ok") })] };
    expect(evaluateExpectations(raw, { value: "ok" }, secrets).passed).toBe(true);
  });

  it("bounds long observed strings and the number of observed entries", () => {
    const rules = { version: 1, rules: [rule("url", { op: "eq", left: get("url"), right: lit("done") })] };
    const long = evaluateExpectations(rules, { url: "y".repeat(500) });
    const observed = long.failures[0]?.observed?.["result.url"] as { type: string; length: number; preview: string };
    expect(observed).toMatchObject({ type: "string", length: 500 });
    expect(observed.preview.length).toBeLessThan(200);
    expect(summarizeObserved({ a: 1, b: 2 })).toEqual({ type: "object" });
    expect(summarizeObserved(undefined)).toEqual({ type: "undefined" });

    const args = new Array(EXPECTATION_LIMITS.maxWidth).fill(null).map((_, i) => ({ op: "eq", left: get(`k${i}`), right: lit(1) }));
    const wide = { version: 1, rules: [rule("wide", { op: "or", args })] };
    const result = evaluateExpectations(wide, {});
    expect(Object.keys(result.failures[0]?.observed ?? {}).length).toBeLessThanOrEqual(EXPECTATION_LIMITS.maxObserved);
  });
});

describe("expectationSubject", () => {
  it("applies the published cardinality before the rules see the response", () => {
    expect(expectationSubject([{ a: 1 }], { metadata: { response_cardinality: "single" } })).toEqual({ a: 1 });
    expect(expectationSubject([], { metadata: { response_cardinality: "single" } })).toBeUndefined();
    expect(expectationSubject([], { metadata: { response_cardinality: "zero_or_one" } })).toBeNull();
    expect(expectationSubject([{ a: 1 }], { metadata: { response_cardinality: "many" } })).toEqual([{ a: 1 }]);
    expect(expectationSubject({ a: 1 }, { metadata: { response_cardinality: "single" } })).toEqual({ a: 1 });
    expect(expectationSubject([1, 2], {})).toEqual([1, 2]);
  });
});

describe("prepareExpectations / assertExpectations / ExpectationFailedError", () => {
  it("returns undefined without expectations and the result when they hold", () => {
    expect(prepareExpectations({})).toBeUndefined();
    expect(prepareExpectations({ expectations: null })).toBeUndefined();
    expect(assertExpectations({}, { anything: 1 })).toBeUndefined();
    expect(assertExpectations({ expectations: queueDrained }, { summary: { restan: 0, ingested: 3 } }))
      .toEqual({ passed: true, evaluated: 2, failures: [] });
  });

  it("rejects an invalid document before anything runs", () => {
    expect(() => prepareExpectations({ expectations: { version: 99 } })).toThrow("Expectations could not be evaluated");
    let thrown: unknown;
    try { prepareExpectations({ expectations: { version: 1, rules: [rule("x", { op: "call" })] } }); } catch (e) { thrown = e; }
    expect(isExpectationFailedError(thrown)).toBe(false);
    expect(isExpectationPreflightError(thrown)).toBe(true);
    expect((thrown as ExpectationPreflightError).code).toBe("EXPECT_DEFINITION_INVALID");
    expect((thrown as ExpectationPreflightError).expect_result.failures[0]?.reason).toBe("invalid_definition");
  });

  it("EXPECTATIONS_MODE=reject refuses every workflow that carries expectations, and only those", () => {
    expect(prepareExpectations({}, "reject")).toBeUndefined();
    let thrown: unknown;
    try { prepareExpectations({ expectations: queueDrained }, "reject"); } catch (e) { thrown = e; }
    expect(isExpectationPreflightError(thrown)).toBe(true);
    expect(isExpectationFailedError(thrown)).toBe(false);
    expect((thrown as Error).message).toContain("Expectations rejected by this runtime");
    expect((thrown as ExpectationFailedError).expect_result.failures[0]?.reason).toBe("runtime_rejected");
  });

  it("throws a typed error the rest of the engine can recognise without instanceof", () => {
    let thrown: unknown;
    try {
      assertExpectations({ expectations: queueDrained }, { summary: { restan: 2, ingested: 3 } });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ExpectationFailedError);
    const error = thrown as ExpectationFailedError;
    expect(error.code).toBe(EXPECT_FAILED_CODE);
    expect(error.reason_code).toBe(EXPECT_FAILED_REASON);
    expect(error.message).toBe("Expectation 'queue_drained' failed: Reports still pending");
    expect(error.expect_result.failures.map((f) => f.id)).toEqual(["queue_drained"]);
    expect(isExpectationFailedError(error)).toBe(true);
    // `code` / `expect_result` are own enumerable fields: a JSON clone that
    // crossed a worker or RPC boundary is still recognised.
    expect(isExpectationFailedError(JSON.parse(JSON.stringify(error)))).toBe(true);
    expect(isExpectationFailedError(new Error("Expectation 'x' failed"))).toBe(false);
    expect(describeRunFailure(error)).toEqual({
      reason_code: "expect_failed",
      error_detail: { expect_result: error.expect_result },
    });
    expect(describeRunFailure(new Error("boom"))).toEqual({});
  });

  it("a parent whose child failed its expectations is a node failure with the cause attached", () => {
    const parent = Object.assign(new Error("DYPAI Compute USER_CODE_ERROR: ctx.dypai.run: Expectation 'x' failed"), {
      cause: { code: "EXPECT_FAILED", reason_code: "expect_failed", expect_result: { passed: false, evaluated: 1, failures: [] } },
    });
    expect(isExpectationFailedError(parent)).toBe(false);
    expect(describeRunFailure(parent)).toEqual({
      error_detail: { cause: { code: "EXPECT_FAILED", reason_code: "expect_failed", expect_result: { passed: false, evaluated: 1, failures: [] } } },
    });
  });

  it("bounds untrusted child diagnostics and omits oversized strings without leaving prefixes", () => {
    const secret = "long-secret-".repeat(300);
    const cause = { code: "EXPECT_FAILED", reason_code: "expect_failed", expect_result: {
      passed: false, evaluated: 1000, failures: Array.from({ length: 1000 }, () => ({ id: "x", message: secret, reason: "predicate_false" })),
    } };
    const details = describeRunFailure({ cause });
    const result = (details.error_detail!.cause as any).expect_result;
    expect(result.failures).toHaveLength(EXPECTATION_LIMITS.maxRules);
    expect(JSON.stringify(result)).not.toContain("long-secret-");
    expect(details.reason_code).toBeUndefined();
  });

  it("mentions how many more rules failed", () => {
    const rules = { version: 1, rules: [rule("a", lit(false), "A"), rule("b", lit(false), "B"), rule("c", lit(false), "C")] };
    expect(() => assertExpectations({ expectations: rules }, {})).toThrow("Expectation 'a' failed: A (+2 more)");
  });

  it("a streamed response cannot be combined with expectations", () => {
    expect(streamingConflictsWithExpectations({ nodes: [], expectations: queueDrained })).toBe(true);
    expect(streamingConflictsWithExpectations({ nodes: [] })).toBe(false);
    expect(streamingConflictsWithExpectations({ nodes: [], expectations: null })).toBe(false);
    expect(streamingConflictsWithExpectations(null)).toBe(false);
  });
});

// ── Orchestrator: single point of application ──────────────────────────────

const spies: Array<{ mockRestore: () => void }> = [];
afterEach(() => {
  while (spies.length) spies.pop()!.mockRestore();
});

function runWith(lastResult: unknown) {
  const runSpy = spyOn(GraphScheduler.prototype, "run").mockResolvedValue(lastResult);
  const emitSpy = spyOn(debugEventBus, "emit").mockResolvedValue(undefined as any);
  const trackSpy = spyOn(telemetry, "trackExecution").mockResolvedValue(undefined as any);
  spies.push(runSpy, emitSpy, trackSpy);
  return { runSpy, emitSpy, trackSpy };
}

const definition = (extra: Record<string, unknown> = {}) => ({
  id: "wf-expect",
  nodes: [{ id: "return", node_type: "set_fields", parameters: { operation: "compose", fields: {} }, is_return: true }],
  edges: [],
  expectations: queueDrained,
  ...extra,
});

const identity = { id: "u1", role: "authenticated", execution_id: "exec-expect" };

describe("orchestrator applies expectations to the produced response", () => {
  it("returns the response untouched when the expectations hold", async () => {
    const { trackSpy } = runWith({ summary: { restan: 0, ingested: 5 } });
    const result = await Orchestrator.getInstance().executeWorkflow(definition() as any, {}, identity, "project-x", "wf-expect");
    expect(result).toEqual({ summary: { restan: 0, ingested: 5 } });
    const tracked = trackSpy.mock.calls[0]![0] as any;
    expect(tracked.status).toBe("success");
    expect(tracked.metadata.expect_result).toEqual({ passed: true, evaluated: 2 });
  });

  it("fails the run with reason_code expect_failed when they do not", async () => {
    const { emitSpy, trackSpy } = runWith({ summary: { restan: 9, ingested: 5 } });
    let thrown: unknown;
    try {
      await Orchestrator.getInstance().executeWorkflow(definition() as any, {}, identity, "project-x", "wf-expect");
    } catch (error) {
      thrown = error;
    }
    expect(isExpectationFailedError(thrown)).toBe(true);
    expect((thrown as Error).message).toBe("Expectation 'queue_drained' failed: Reports still pending");

    const tracked = trackSpy.mock.calls.map(([m]) => m as any).find((m) => m.status !== "success");
    expect(tracked.status).toBe("error");
    expect(tracked.metadata.reason_code).toBe("expect_failed");
    expect(tracked.metadata.expect_result.failures[0].id).toBe("queue_drained");

    const failed = emitSpy.mock.calls.find(([event]) => (event as any).type === "execution_failed");
    expect((failed![0] as any).payload.reason_code).toBe("expect_failed");
    expect((failed![0] as any).payload.expect_result.passed).toBe(false);
  });

  it("refuses a malformed expectations document BEFORE running a single node", async () => {
    const { runSpy, trackSpy } = runWith({ summary: { restan: 0, ingested: 5 } });
    await expect(
      Orchestrator.getInstance().executeWorkflow(definition({ expectations: { version: 99 } }) as any, {}, identity, "project-x", "wf-expect"),
    ).rejects.toThrow("Expectations could not be evaluated");
    expect(runSpy).not.toHaveBeenCalled();
    const tracked = trackSpy.mock.calls[0]![0] as any;
    expect(tracked.status).toBe("error");
    expect(tracked.metadata.reason_code).toBe("expectations_invalid");
    expect(tracked.metadata.expect_result.failures[0].reason).toBe("invalid_definition");
  });

  it("EXPECTATIONS_MODE=reject refuses the workflow before running a single node", async () => {
    const { runSpy } = runWith({ summary: { restan: 0, ingested: 5 } });
    const settings = getSettings();
    const previous = settings.EXPECTATIONS_MODE;
    (settings as any).EXPECTATIONS_MODE = "reject";
    try {
      await expect(
        Orchestrator.getInstance().executeWorkflow(definition() as any, {}, identity, "project-x", "wf-expect"),
      ).rejects.toThrow("Expectations rejected by this runtime");
      expect(runSpy).not.toHaveBeenCalled();
      // Workflows without expectations are untouched by the mode.
      const plain = await Orchestrator.getInstance().executeWorkflow(definition({ expectations: undefined }) as any, {}, identity, "project-x", "wf-expect");
      expect(plain).toEqual({ summary: { restan: 0, ingested: 5 } });
    } finally {
      (settings as any).EXPECTATIONS_MODE = previous;
    }
  });

  it("leaves workflows without expectations exactly as before", async () => {
    const { trackSpy } = runWith({ summary: { restan: 9 } });
    const result = await Orchestrator.getInstance().executeWorkflow(definition({ expectations: undefined }) as any, {}, identity, "project-x", "wf-expect");
    expect(result).toEqual({ summary: { restan: 9 } });
    expect((trackSpy.mock.calls[0]![0] as any).metadata.expect_result).toBeUndefined();
  });

  it("skips expectations for partial (stop_at_node) executions", async () => {
    runWith({ partial: true });
    const result = await Orchestrator.getInstance().executeWorkflow(
      definition() as any, {}, identity, "project-x", "wf-expect", { stop_at_node: "return" },
    );
    expect(result).toEqual({ partial: true });
  });

  it("sees the response through its published cardinality", async () => {
    runWith([{ summary: { restan: 0, ingested: 1 } }]);
    const result = await Orchestrator.getInstance().executeWorkflow(
      definition({ metadata: { response_cardinality: "single" } }) as any, {}, identity, "project-x", "wf-expect",
    );
    expect(result).toEqual([{ summary: { restan: 0, ingested: 1 } }]);
  });

  it("persists and emits a child's cause without making it the parent's reason", async () => {
    const childResult = { passed: false, evaluated: 1, failures: [{ id: "child", message: "timeout backlog", reason: "predicate_false" }] };
    const cause = { code: "EXPECT_FAILED", reason_code: "expect_failed", expect_result: childResult };
    const parent = Object.assign(new Error("child failed"), { name: "CodeSandboxError", cause });
    const { runSpy, trackSpy, emitSpy } = runWith(null);
    runSpy.mockRejectedValue(parent);
    await expect(Orchestrator.getInstance().executeWorkflow(definition() as any, {}, identity, "project-x", "wf-expect")).rejects.toThrow("child failed");
    const tracked = trackSpy.mock.calls[0]![0] as any;
    expect(tracked.metadata.reason_code).toBeUndefined();
    expect(tracked.metadata.cause).toEqual(cause);
    const failed = emitSpy.mock.calls.find(([event]) => (event as any).type === "execution_failed");
    expect((failed![0] as any).payload.cause).toEqual(cause);
  });

  it("keeps the original failure when the workflow itself threw", async () => {
    const runSpy = spyOn(GraphScheduler.prototype, "run").mockRejectedValue(new Error("node exploded"));
    const emitSpy = spyOn(debugEventBus, "emit").mockResolvedValue(undefined as any);
    const trackSpy = spyOn(telemetry, "trackExecution").mockResolvedValue(undefined as any);
    spies.push(runSpy, emitSpy, trackSpy);
    await expect(
      Orchestrator.getInstance().executeWorkflow(definition() as any, {}, identity, "project-x", "wf-expect"),
    ).rejects.toThrow("node exploded");
    const tracked = trackSpy.mock.calls[0]![0] as any;
    expect(tracked.metadata.reason_code).toBeUndefined();
  });
});
