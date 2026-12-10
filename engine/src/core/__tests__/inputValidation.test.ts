import { describe, expect, test } from "bun:test";
import {
  PLATFORM_RESERVED_INPUT_KEYS,
  buildCandidatePayload,
  buildEnforcedEndpointInput,
  buildLegacyEndpointInput,
  decideInputValidationGate,
  validateAgainstInputSchema,
  validateEndpointInput,
} from "../inputValidation";

const TITLE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["title"],
  properties: { title: { type: "string", minLength: 1 } },
};

const COUNT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    count: { type: "integer" },
    nested: {
      type: "object",
      additionalProperties: false,
      properties: { age: { type: "integer" } },
    },
    tags: { type: "array", items: { type: "string" } },
  },
};

describe("inputValidation — payload merge + coerce", () => {
  test("body overwrites query with production precedence", () => {
    const candidate = buildCandidatePayload(
      { name: "from-query", limit: "10" },
      { name: "from-body" },
      { type: "object", properties: { name: { type: "string" } } },
    );
    expect(candidate.ok).toBe(true);
    if (!candidate.ok) return;
    expect(candidate.payload.name).toBe("from-body");
    expect(candidate.payload.limit).toBe("10");
  });

  test("coerces numeric query params from schema", () => {
    const candidate = buildCandidatePayload(
      { count: "5" },
      {},
      { type: "object", properties: { count: { type: "integer" } } },
    );
    expect(candidate.ok).toBe(true);
    if (!candidate.ok) return;
    expect(candidate.payload.count).toBe(5);
  });

  test("coerces string integers in JSON body (not only query)", () => {
    const result = validateEndpointInput({
      schema: COUNT_SCHEMA,
      queryParams: {},
      body: { count: "5" },
      rawBodyPresent: true,
    });
    expect(result.ok).toBe(true);
    expect(result.normalized?.count).toBe(5);
  });

  test("rejects decimal strings for integer without truncating", () => {
    const result = validateEndpointInput({
      schema: COUNT_SCHEMA,
      queryParams: { count: "1.9" },
      body: {},
    });
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.code === "type")).toBe(true);
  });

  test("rejects non-integer numbers for integer schema", () => {
    const result = validateEndpointInput({
      schema: COUNT_SCHEMA,
      queryParams: {},
      body: { count: 1.9 },
      rawBodyPresent: true,
    });
    expect(result.ok).toBe(false);
  });

  test("coerces nullable integer regardless of union order", () => {
    for (const type of [["null", "integer"], ["integer", "null"]]) {
      const result = validateEndpointInput({
        schema: {
          type: "object",
          properties: { count: { type } },
        },
        queryParams: { count: "5" },
        body: {},
      });
      expect(result.ok).toBe(true);
      expect(result.normalized?.count).toBe(5);
    }
  });

  test("rejects integers outside JavaScript's safe range", () => {
    const result = validateEndpointInput({
      schema: COUNT_SCHEMA,
      queryParams: { count: "9007199254740993" },
      body: {},
    });
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.code === "range")).toBe(true);
  });

  test("rejects numeric strings that overflow to Infinity", () => {
    const result = validateEndpointInput({
      schema: {
        type: "object",
        properties: { amount: { type: "number" } },
      },
      queryParams: { amount: "1e309" },
      body: {},
    });
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.code === "range")).toBe(true);
  });

  test("rejects invalid nested objects recursively", () => {
    const result = validateEndpointInput({
      schema: COUNT_SCHEMA,
      queryParams: {},
      body: { nested: { age: "nope" } },
      rawBodyPresent: true,
    });
    expect(result.ok).toBe(false);
  });

  test("rejects nested arrays of wrong item type via Ajv", () => {
    const result = validateEndpointInput({
      schema: COUNT_SCHEMA,
      queryParams: {},
      body: { tags: [1, 2] },
      rawBodyPresent: true,
    });
    expect(result.ok).toBe(false);
  });

  test("validates declared reserved keys (limit=abc fails)", () => {
    const result = validateEndpointInput({
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          q: { type: "string" },
          limit: { type: "integer" },
        },
      },
      queryParams: { q: "x", limit: "abc" },
      body: {},
    });
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.path === "limit")).toBe(true);
  });

  test("rejects non-object JSON body", () => {
    const result = validateEndpointInput({
      schema: TITLE_SCHEMA,
      queryParams: {},
      body: ["not", "an", "object"],
      rawBodyPresent: true,
    });
    expect(result.ok).toBe(false);
    expect(result.issues[0]?.code).toBe("invalid_body");
  });

  test("rejects explicit JSON null body", () => {
    const result = validateEndpointInput({
      schema: { type: "object", properties: {} },
      queryParams: {},
      body: null,
      rawBodyPresent: true,
    });
    expect(result.ok).toBe(false);
    expect(result.issues[0]?.code).toBe("invalid_body");
  });
});

describe("inputValidation — execution payload compatibility", () => {
  const trigger = { source: "api" };

  test("legacy input keeps ordinary body precedence but query-owned platform fields", () => {
    const payload = buildLegacyEndpointInput(
      { name: "query", limit: "0", offset: "2", order: "desc" },
      { name: "body", limit: 999, order: "body-order" },
      trigger,
    );
    expect(payload.name).toBe("body");
    expect(payload.limit).toBe(0);
    expect(payload.offset).toBe(2);
    expect(payload.order).toBe("DESC");
    expect(payload.__trigger__).toEqual(trigger);
  });

  test("legacy input preserves invalid pagination and non-object spread behavior", () => {
    const invalid = buildLegacyEndpointInput(
      { limit: "not-a-number", offset: "also-bad" },
      ["first", "second"],
      trigger,
    );
    expect(Number.isNaN(invalid.limit)).toBe(true);
    expect(Number.isNaN(invalid.offset)).toBe(true);
    expect(invalid[0]).toBe("first");
    expect(invalid[1]).toBe("second");

    const nullBody = buildLegacyEndpointInput({}, null, trigger);
    expect(nullBody.limit).toBe(100);
    expect(nullBody.offset).toBe(0);
  });

  test("enforce uses declared validated reserved fields and legacy defaults otherwise", () => {
    const payload = buildEnforcedEndpointInput(
      { limit: "7", offset: "3", order: "desc" },
      { q: "ok", limit: 0 },
      {
        type: "object",
        properties: {
          q: { type: "string" },
          limit: { type: "integer" },
        },
      },
      trigger,
    );
    expect(payload.limit).toBe(0);
    expect(payload.offset).toBe(3);
    expect(payload.order).toBe("DESC");
  });
});

describe("inputValidation — Ajv schema checks", () => {
  test("rejects missing required and empty minLength", () => {
    const result = validateAgainstInputSchema(TITLE_SCHEMA, { title: "" });
    expect(result.ok).toBe(false);
    expect(result.issues.some((item) => item.code === "minLength")).toBe(true);
  });

  test("allows undeclared reserved pagination keys under additionalProperties:false", () => {
    const result = validateAgainstInputSchema(
      {
        type: "object",
        additionalProperties: false,
        properties: { q: { type: "string" } },
      },
      { q: "x", limit: 10, offset: 0, sort_by: "created_at", order: "ASC" },
    );
    expect(result.ok).toBe(true);
    expect(result.normalized?.limit).toBe(10);
    for (const key of PLATFORM_RESERVED_INPUT_KEYS) {
      expect(PLATFORM_RESERVED_INPUT_KEYS.has(key)).toBe(true);
    }
  });

  test("rejects unexpected non-reserved fields when additionalProperties false", () => {
    const result = validateAgainstInputSchema(
      {
        type: "object",
        additionalProperties: false,
        properties: { q: { type: "string" } },
      },
      { q: "x", surprise: true },
    );
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.code === "additionalProperties")).toBe(true);
  });
});

describe("inputValidation — handler gate (off/shadow/enforce)", () => {
  const base = {
    schema: COUNT_SCHEMA,
    queryParams: {},
    body: { count: "5" },
    rawBodyPresent: true,
    requestId: "req-1",
    endpoint: "demo",
  };

  test("off continues without normalized payload", () => {
    const gate = decideInputValidationGate({ ...base, mode: "off" });
    expect(gate.action).toBe("continue");
    expect(gate.executeWorkflow).toBe(true);
    if (gate.action === "continue") {
      expect(gate.normalized).toBeNull();
    }
  });

  test("enforce rejects invalid and marks workflow not executed", () => {
    const gate = decideInputValidationGate({
      ...base,
      mode: "enforce",
      body: { count: "1.9" },
    });
    expect(gate.action).toBe("reject");
    expect(gate.executeWorkflow).toBe(false);
    if (gate.action === "reject") {
      expect(gate.status).toBe(422);
      expect(gate.body.error_code).toBe("validation_failed");
    }
  });

  test("enforce returns normalized coerced payload for execution", () => {
    const gate = decideInputValidationGate({ ...base, mode: "enforce" });
    expect(gate.action).toBe("continue");
    expect(gate.executeWorkflow).toBe(true);
    if (gate.action === "continue") {
      expect(gate.normalized?.count).toBe(5);
      expect(typeof gate.normalized?.count).toBe("number");
    }
  });

  test("shadow continues executing even when invalid (no normalized)", () => {
    const gate = decideInputValidationGate({
      ...base,
      mode: "shadow",
      body: { count: "nope" },
    });
    expect(gate.action).toBe("continue");
    expect(gate.executeWorkflow).toBe(true);
    if (gate.action === "continue") {
      expect(gate.normalized).toBeNull();
    }
  });

  test("shadow keeps valid requests observational (no normalized payload)", () => {
    const gate = decideInputValidationGate({ ...base, mode: "shadow" });
    expect(gate.action).toBe("continue");
    expect(gate.executeWorkflow).toBe(true);
    if (gate.action === "continue") {
      expect(gate.normalized).toBeNull();
    }
  });

  test("enforce invalid JSON → 400 and workflow not executed", () => {
    const gate = decideInputValidationGate({
      ...base,
      mode: "enforce",
      body: {},
      bodyParseError: "JSON inválido: Unexpected token",
      rawBodyPresent: true,
    });
    expect(gate.action).toBe("reject");
    expect(gate.executeWorkflow).toBe(false);
    if (gate.action === "reject") {
      expect(gate.status).toBe(400);
      expect(gate.body.error_code).toBe("invalid_json");
    }
  });
});
