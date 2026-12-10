/**
 * Runtime validation of endpoint.input JSON Schema on /api/v0/*.
 *
 * Modes (resolved via live vs draft flags in config):
 *   off     — no-op
 *   shadow  — validate + log/metric; execute the exact legacy payload unchanged
 *   enforce — validate; 400/422 and do not execute
 *
 * Platform-reserved keys (limit/offset/sort/sort_by/order):
 *   - If declared in the Flow schema → validated + coerced like any field
 *   - If undeclared → allowed (not additionalProperties failures) and kept
 */

import AjvModule from "ajv";
import addFormatsModule from "ajv-formats";
import { getSettings } from "./config";
import { isDraftMode } from "./current-project";
import { logger } from "./logger";

// Bun/CJS interop: ajv may expose `.default` depending on resolution.
const Ajv = (AjvModule as any).default ?? AjvModule;
const addFormats = (addFormatsModule as any).default ?? addFormatsModule;

export type InputValidationMode = "off" | "shadow" | "enforce";

export type InputValidationIssue = {
  path: string;
  message: string;
  code: string;
};

export type InputValidationResult = {
  ok: boolean;
  issues: InputValidationIssue[];
  /** Payload that passed validation (coerced). Use this for execution. */
  normalized?: Record<string, unknown>;
};

/** Keys the engine injects / accepts on every HTTP endpoint. */
export const PLATFORM_RESERVED_INPUT_KEYS = new Set([
  "limit",
  "offset",
  "sort",
  "sort_by",
  "order",
]);

type JsonSchema = {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  minLength?: number;
  minimum?: number;
  maximum?: number;
  format?: string;
  items?: JsonSchema;
  enum?: unknown[];
  [key: string]: unknown;
};

const ajv = new Ajv({
  allErrors: true,
  coerceTypes: false,
  removeAdditional: false,
  strict: false,
  validateSchema: false,
});
addFormats(ajv);
type CachedValidator = ((data: unknown) => boolean) & { errors?: any[] | null };
const validatorCache = new WeakMap<object, CachedValidator>();

export function resolveInputValidationMode(
  draftMode: boolean = isDraftMode(),
  settings = getSettings(),
): InputValidationMode {
  const mode = draftMode
    ? settings.ENDPOINT_INPUT_VALIDATION_DRAFT_MODE
    : settings.ENDPOINT_INPUT_VALIDATION_MODE;
  return mode === "shadow" || mode === "enforce" ? mode : "off";
}

function schemaType(schema: JsonSchema | undefined): string | undefined {
  if (!schema?.type) return undefined;
  if (!Array.isArray(schema.type)) return schema.type;
  // JSON Schema union order is not semantic. Coerce only when there is one
  // unambiguous non-null type (the common nullable scalar case).
  const nonNullTypes = schema.type.filter((type) => type !== "null");
  return nonNullTypes.length === 1 ? nonNullTypes[0] : undefined;
}

/**
 * Strict string→scalar coercion. Never truncates decimals into integers.
 */
export function strictCoerceQueryValue(
  schema: JsonSchema | undefined,
  raw: unknown,
  path: string,
): { ok: true; value: unknown } | { ok: false; issue: InputValidationIssue } {
  if (raw === undefined || raw === null || typeof raw !== "string") {
    return { ok: true, value: raw };
  }
  const type = schemaType(schema);
  const trimmed = raw.trim();

  if (type === "integer") {
    if (!/^-?\d+$/.test(trimmed)) {
      return {
        ok: false,
        issue: {
          path,
          code: "type",
          message: `Field '${path}' must be an integer (got '${raw}').`,
        },
      };
    }
    const value = Number(trimmed);
    if (!Number.isSafeInteger(value)) {
      return {
        ok: false,
        issue: {
          path,
          code: "range",
          message: `Field '${path}' must be a safe integer (got '${raw}').`,
        },
      };
    }
    return { ok: true, value };
  }

  if (type === "number") {
    if (!/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(trimmed)) {
      return {
        ok: false,
        issue: {
          path,
          code: "type",
          message: `Field '${path}' must be a number (got '${raw}').`,
        },
      };
    }
    const value = Number(trimmed);
    if (!Number.isFinite(value)) {
      return {
        ok: false,
        issue: {
          path,
          code: "range",
          message: `Field '${path}' must be a finite number (got '${raw}').`,
        },
      };
    }
    return { ok: true, value };
  }

  if (type === "boolean") {
    if (trimmed === "true" || trimmed === "1") return { ok: true, value: true };
    if (trimmed === "false" || trimmed === "0") return { ok: true, value: false };
    return {
      ok: false,
      issue: {
        path,
        code: "type",
        message: `Field '${path}' must be a boolean (got '${raw}').`,
      },
    };
  }

  return { ok: true, value: raw };
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Reproduce the pre-validation /api/v0 input contract byte-for-byte in spirit.
 * This path is load-bearing for off/shadow: query controls platform pagination
 * fields, while ordinary body fields overwrite ordinary query fields.
 */
export function buildLegacyEndpointInput(
  queryParams: Record<string, string | undefined>,
  body: unknown,
  trigger: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...queryParams,
    ...(body as any),
    limit: parseInt(queryParams.limit || "100"),
    offset: parseInt(queryParams.offset || "0"),
    sort_by: queryParams.sort_by || queryParams.sort,
    order: (queryParams.order || "ASC").toUpperCase(),
    __trigger__: trigger,
  };
}

/**
 * Build the enforce-mode input. Declared platform fields use their validated
 * values; undeclared platform fields retain the legacy query-owned defaults.
 */
export function buildEnforcedEndpointInput(
  queryParams: Record<string, string | undefined>,
  normalized: Record<string, unknown>,
  schema: JsonSchema | null | undefined,
  trigger: Record<string, unknown>,
): Record<string, unknown> {
  const properties = schema?.properties || {};
  const declared = (key: string) => Object.prototype.hasOwnProperty.call(properties, key);
  const legacyLimit = parseInt(queryParams.limit || "100");
  const legacyOffset = parseInt(queryParams.offset || "0");
  const sortBy = declared("sort_by")
    ? normalized.sort_by
    : declared("sort")
      ? normalized.sort
      : queryParams.sort_by || queryParams.sort;
  const order = declared("order")
    ? normalized.order
    : queryParams.order || "ASC";

  return {
    ...normalized,
    limit: declared("limit") && normalized.limit !== undefined
      ? normalized.limit
      : legacyLimit,
    offset: declared("offset") && normalized.offset !== undefined
      ? normalized.offset
      : legacyOffset,
    sort_by: sortBy,
    order: String(order ?? "ASC").toUpperCase(),
    __trigger__: trigger,
  };
}

/**
 * Recursively coerce string scalars (query/body) according to schema types.
 * Rejects integer truncation (e.g. "1.9" for integer).
 */
export function strictCoerceBySchema(
  schema: JsonSchema | undefined,
  value: unknown,
  path: string,
): { ok: true; value: unknown } | { ok: false; issues: InputValidationIssue[] } {
  if (!schema) return { ok: true, value };

  const type = schemaType(schema);

  if (typeof value === "string") {
    const coerced = strictCoerceQueryValue(schema, value, path || "input");
    if (!coerced.ok) return { ok: false, issues: [coerced.issue] };
    return { ok: true, value: coerced.value };
  }

  // Reject non-integer numbers for integer schemas (silent Math.floor was a bug).
  if (type === "integer" && typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      return {
        ok: false,
        issues: [{
          path: path || "input",
          code: "type",
          message: `Field '${path || "input"}' must be a safe integer (got ${value}).`,
        }],
      };
    }
    return { ok: true, value };
  }

  if (type === "object" || (schema.properties && isPlainObject(value))) {
    if (value === undefined || value === null) return { ok: true, value };
    if (!isPlainObject(value)) {
      return {
        ok: false,
        issues: [{
          path: path || "input",
          code: "type",
          message: `Field '${path || "input"}' must be an object.`,
        }],
      };
    }
    const properties = schema.properties || {};
    const out: Record<string, unknown> = {};
    const issues: InputValidationIssue[] = [];
    for (const [key, child] of Object.entries(value)) {
      const childPath = path ? `${path}.${key}` : key;
      const childSchema = properties[key]
        ?? (typeof schema.additionalProperties === "object" ? schema.additionalProperties : undefined);
      const coerced = strictCoerceBySchema(childSchema, child, childPath);
      if (!coerced.ok) {
        issues.push(...coerced.issues);
        continue;
      }
      out[key] = coerced.value;
    }
    if (issues.length) return { ok: false, issues };
    return { ok: true, value: out };
  }

  if (type === "array" && schema.items) {
    if (value === undefined || value === null) return { ok: true, value };
    if (!Array.isArray(value)) {
      return {
        ok: false,
        issues: [{
          path: path || "input",
          code: "type",
          message: `Field '${path || "input"}' must be an array.`,
        }],
      };
    }
    const out: unknown[] = [];
    const issues: InputValidationIssue[] = [];
    for (let i = 0; i < value.length; i++) {
      const childPath = `${path || "input"}[${i}]`;
      const coerced = strictCoerceBySchema(schema.items, value[i], childPath);
      if (!coerced.ok) {
        issues.push(...coerced.issues);
        continue;
      }
      out.push(coerced.value);
    }
    if (issues.length) return { ok: false, issues };
    return { ok: true, value: out };
  }

  return { ok: true, value };
}

/**
 * Merge query + body (body wins), strictly coerce schema-typed values
 * (including reserved keys when declared).
 */
export function buildCandidatePayload(
  queryParams: Record<string, string | undefined>,
  body: Record<string, unknown>,
  schema: JsonSchema | null | undefined,
): { ok: true; payload: Record<string, unknown> } | { ok: false; issues: InputValidationIssue[] } {
  const merged: Record<string, unknown> = { ...queryParams };
  for (const [key, value] of Object.entries(body || {})) {
    merged[key] = value;
  }
  // Drop undefined query holes
  for (const key of Object.keys(merged)) {
    if (merged[key] === undefined) delete merged[key];
  }

  const coerced = strictCoerceBySchema(
    schema && typeof schema === "object"
      ? { type: "object", properties: schema.properties, additionalProperties: schema.additionalProperties ?? true }
      : { type: "object", additionalProperties: true },
    merged,
    "",
  );
  if (!coerced.ok) return { ok: false, issues: coerced.issues };
  return { ok: true, payload: coerced.value as Record<string, unknown> };
}

function pathFromAjv(instancePath: string | undefined, missingProperty?: string): string {
  if (missingProperty) {
    const base = (instancePath || "").replace(/^\//, "").replace(/\//g, ".");
    return base ? `${base}.${missingProperty}` : missingProperty;
  }
  return (instancePath || "").replace(/^\//, "").replace(/\//g, ".") || "";
}

export function validateAgainstInputSchema(
  schema: JsonSchema | null | undefined,
  payload: Record<string, unknown>,
): InputValidationResult {
  if (!schema || typeof schema !== "object") {
    return { ok: true, issues: [], normalized: { ...payload } };
  }

  const properties = schema.properties || {};
  // Undeclared reserved keys are platform-owned: strip for Ajv when
  // additionalProperties:false, then restore onto the normalized result.
  const undeclaredReserved: Record<string, unknown> = {};
  const forAjv: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (PLATFORM_RESERVED_INPUT_KEYS.has(key) && !(key in properties)) {
      undeclaredReserved[key] = value;
      continue;
    }
    forAjv[key] = value;
  }

  let validateFn;
  try {
    validateFn = validatorCache.get(schema);
    if (!validateFn) {
      validateFn = ajv.compile(schema) as CachedValidator;
      validatorCache.set(schema, validateFn);
    }
  } catch (error: any) {
    logger.warn("[input-validation] invalid endpoint.input schema", {
      error: error?.message || String(error),
    });
    // Fail-open on broken schema metadata — do not brick the endpoint.
    return { ok: true, issues: [], normalized: { ...payload } };
  }

  const valid = validateFn(forAjv);
  if (valid) {
    return {
      ok: true,
      issues: [],
      normalized: { ...forAjv, ...undeclaredReserved },
    };
  }

  const issues: InputValidationIssue[] = (validateFn.errors || []).map((err: any) => ({
    path: pathFromAjv(err.instancePath, err.params?.missingProperty),
    code: String(err.keyword || "invalid"),
    message: err.message
      ? `${pathFromAjv(err.instancePath, err.params?.missingProperty) || "input"} ${err.message}`
      : "Invalid input",
  }));

  return { ok: false, issues };
}

export function validateEndpointInput(opts: {
  schema: JsonSchema | null | undefined;
  queryParams: Record<string, string | undefined>;
  body: unknown;
  bodyParseError?: string | null;
  rawBodyPresent?: boolean;
}): InputValidationResult {
  if (opts.bodyParseError && /JSON inválido/i.test(opts.bodyParseError)) {
    return {
      ok: false,
      issues: [{ path: "", code: "invalid_json", message: opts.bodyParseError }],
    };
  }

  // Non-object JSON bodies (array/string/number/null) are rejected when a body was sent.
  if (opts.rawBodyPresent && !isPlainObject(opts.body)) {
    return {
      ok: false,
      issues: [{
        path: "",
        code: "invalid_body",
        message: "Request body must be a JSON object.",
      }],
    };
  }

  const body = isPlainObject(opts.body) ? opts.body : {};
  const candidate = buildCandidatePayload(opts.queryParams, body, opts.schema);
  if (!candidate.ok) {
    return { ok: false, issues: candidate.issues };
  }
  return validateAgainstInputSchema(opts.schema, candidate.payload);
}

/**
 * Handler gate: decide reject vs continue + which payload the workflow must see.
 * RBAC must already have passed before calling this.
 */
export function decideInputValidationGate(opts: {
  mode: InputValidationMode;
  schema: JsonSchema | null | undefined;
  queryParams: Record<string, string | undefined>;
  body: unknown;
  bodyParseError?: string | null;
  rawBodyPresent?: boolean;
  requestId: string;
  endpoint: string;
}):
  | { action: "continue"; normalized: Record<string, unknown> | null; executeWorkflow: true }
  | {
      action: "reject";
      status: 400 | 422;
      body: Record<string, unknown>;
      executeWorkflow: false;
    } {
  if (opts.mode === "off") {
    return { action: "continue", normalized: null, executeWorkflow: true };
  }

  const validation = validateEndpointInput({
    schema: opts.schema,
    queryParams: opts.queryParams,
    body: opts.body,
    bodyParseError: opts.bodyParseError,
    rawBodyPresent: opts.rawBodyPresent,
  });

  if (!validation.ok) {
    const isJsonError = validation.issues.some(
      (i) => i.code === "invalid_json" || i.code === "invalid_body",
    );
    if (opts.mode === "shadow") {
      logInputValidationShadow({
        requestId: opts.requestId,
        endpoint: opts.endpoint,
        mode: opts.mode,
        issues: validation.issues,
        bodyParseError: opts.bodyParseError,
      });
      // Shadow still executes; do not hand a failed coerce as "normalized".
      return { action: "continue", normalized: null, executeWorkflow: true };
    }
    return {
      action: "reject",
      status: isJsonError ? 400 : 422,
      executeWorkflow: false,
      body: {
        error: isJsonError
          ? (validation.issues[0]?.message || "Invalid request body")
          : "Input validation failed",
        error_code: isJsonError
          ? (validation.issues[0]?.code || "invalid_json")
          : "validation_failed",
        error_category: "validation",
        request_id: opts.requestId,
        retryable: false,
        ...(isJsonError ? {} : { issues: validation.issues }),
      },
    };
  }

  if (opts.mode === "shadow") {
    // Shadow is observational only. A valid request must keep the same raw
    // values and merge semantics it had before validation existed.
    return { action: "continue", normalized: null, executeWorkflow: true };
  }

  return {
    action: "continue",
    normalized: validation.normalized ?? null,
    executeWorkflow: true,
  };
}

export function logInputValidationShadow(opts: {
  requestId: string;
  endpoint: string;
  mode: InputValidationMode;
  issues: InputValidationIssue[];
  bodyParseError?: string | null;
}): void {
  logger.info("[input-validation] would reject request (shadow)", {
    request_id: opts.requestId,
    endpoint: opts.endpoint,
    mode: opts.mode,
    issue_count: opts.issues.length,
    issues: opts.issues.slice(0, 10),
    body_parse_error: opts.bodyParseError || null,
  });
}
