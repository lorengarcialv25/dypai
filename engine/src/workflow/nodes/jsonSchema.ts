/**
 * JSON Schema types + auto-derivation from DYPAI node parameters.
 *
 * Each node already declares its inputs via `parameters: DypaiParameter[]`
 * (rich UI-oriented metadata: name, type, required, default, options, …).
 * Rather than duplicating that information in a hand-written JSON Schema
 * per node, we derive a draft-07 JSON Schema automatically here.
 *
 * A node can still override the derivation by setting `input_schema`
 * explicitly in its definition — useful when the parameter shape isn't
 * expressive enough (e.g. conditional validation across sibling fields).
 */
import type { DypaiParameter } from "./types";

export type JsonSchemaCardinality = "single" | "many" | "zero_or_one";

/** Subset of JSON Schema draft-07 we use across the catalog. */
export interface JsonSchemaProperty {
  type?: "string" | "number" | "integer" | "boolean" | "array" | "object" | "null";
  /** Multi-type (e.g. ["string","null"]) for optional fields that may be null. */
  types?: JsonSchemaProperty["type"][];
  enum?: Array<string | number | boolean | null>;
  default?: any;
  description?: string;
  /** Human-readable label (keeps UI info alongside validation info). */
  title?: string;
  /** For numeric types — translated from `min`/`max` typeOptions if present. */
  minimum?: number;
  maximum?: number;
  /** For string types. */
  minLength?: number;
  maxLength?: number;
  format?: "email" | "uri" | "uuid" | "date-time";
  /** For arrays. */
  items?: JsonSchemaProperty;
  /** For objects. */
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
  additionalProperties?: boolean | JsonSchemaProperty;
  /** For `multiOptions`: the set of allowed item values. */
  uniqueItems?: boolean;
  /**
   * DYPAI extension for node outputs: describes whether an array-shaped result
   * should be treated as one row or many rows by tooling/runtime helpers.
   */
  cardinality?: JsonSchemaCardinality;
  /** Conditional: nested if/then for sibling-driven required fields. */
  const?: any;
}

/** Conditional rule: if `<key>` matches one of `<values>`, then `then.required` applies. */
export interface ConditionalRule {
  if: { properties: Record<string, { enum: any[] }>; required?: string[] };
  then: { required: string[] };
}

export interface JsonSchemaObject {
  type: "object";
  properties: Record<string, JsonSchemaProperty>;
  required?: string[];
  additionalProperties?: boolean;
  description?: string;
  /** DYPAI extension, mainly used by output schemas. */
  cardinality?: JsonSchemaCardinality;
  /** Conditional schema branches — emitted automatically from `displayOptions.show`. */
  allOf?: ConditionalRule[];
}

/** Array-shaped node output (e.g. dypai_database row list). */
export interface JsonSchemaArray {
  type: "array";
  items?: JsonSchemaProperty;
  description?: string;
  cardinality?: JsonSchemaCardinality;
}

export type NodeOutputSchema = JsonSchemaObject | JsonSchemaArray;

/**
 * Converts a `DypaiParameter` array into a draft-07 JSON Schema object.
 *
 * Mapping rules (see DypaiParameter in `types.ts`):
 *  - type="string"           → { type: "string" }
 *  - type="number"           → { type: "number" }  (integer if typeOptions.integer)
 *  - type="boolean"          → { type: "boolean" }
 *  - type="options"          → { type: "string", enum: options[].value }
 *  - type="multiOptions"     → { type: "array", items: { enum: options[].value } }
 *  - type="json"             → { type: "object" }  (permissive)
 *  - type="collection"       → { type: "object" }  (permissive — inner shape varies)
 *  - type="filter_list"      → { type: "array", items: { type: "object" } }
 *  - type="credentialsSelect"→ { type: "string", format: "uuid" }
 *  - validateType="email"    → adds format: "email"
 *  - validateType="url"      → adds format: "uri"
 *  - required=true           → name appears in schema.required[]
 *  - default                 → copied to schema.default
 *  - description             → copied
 */
export function parametersToJsonSchema(parameters: DypaiParameter[] | undefined): JsonSchemaObject {
  const schema: JsonSchemaObject = {
    type: "object",
    properties: {},
    additionalProperties: true,
  };
  if (!parameters || parameters.length === 0) return schema;

  // Top-level required: ONLY for params that are required AND have NO
  // displayOptions.show — those are universally required (the rest are
  // conditional on a sibling field's value, captured below in allOf).
  const universallyRequired = new Set<string>();

  // conditionalRequired[selectorField][selectorValue] = [param names required when match]
  // Example: { operation: { query: ["query"], mutation: ["table"] } }
  const conditionalRequired: Record<string, Record<string, Set<string>>> = {};

  for (const param of parameters) {
    if (!param?.name) continue;
    if (param.visibility === "internal") continue;

    const prop = parameterToJsonSchemaProperty(param);
    const existing = schema.properties[param.name];
    if (existing) {
      schema.properties[param.name] = mergeJsonSchemaProperty(existing, prop);
    } else {
      schema.properties[param.name] = prop;
    }

    if (param.required !== true) continue;

    const showRules = param.displayOptions?.show;
    const showKeys = showRules ? Object.keys(showRules) : [];

    if (showKeys.length === 0) {
      // No display condition → universally required
      universallyRequired.add(param.name);
      continue;
    }

    // We only support the simple case: required when ONE sibling field
    // takes one of N values. Compound conditions are treated as
    // "conditionally required" too but only the first key is tracked.
    // (The catalog uses single-key shows in practice.)
    const selectorField = showKeys[0];
    const selectorValues = (showRules![selectorField] || []).map(v => String(v));
    if (!conditionalRequired[selectorField]) conditionalRequired[selectorField] = {};
    for (const val of selectorValues) {
      if (!conditionalRequired[selectorField][val]) {
        conditionalRequired[selectorField][val] = new Set<string>();
      }
      conditionalRequired[selectorField][val].add(param.name);
    }
  }

  if (universallyRequired.size > 0) schema.required = [...universallyRequired];

  // Emit allOf with if/then for each conditional rule. Validators that
  // understand draft-07 conditional schemas will enforce per-operation
  // requirements; the local validator's heuristic also walks allOf so it
  // can produce accurate diagnostics without hardcoding node names.
  const conditionals: ConditionalRule[] = [];
  for (const [selectorField, byValue] of Object.entries(conditionalRequired)) {
    for (const [value, requiredNames] of Object.entries(byValue)) {
      if (requiredNames.size === 0) continue;
      conditionals.push({
        if: { properties: { [selectorField]: { enum: [value] } }, required: [selectorField] },
        then: { required: [...requiredNames] },
      });
    }
  }
  if (conditionals.length > 0) schema.allOf = conditionals;

  return schema;
}

function mergeJsonSchemaProperty(
  existing: JsonSchemaProperty,
  incoming: JsonSchemaProperty,
): JsonSchemaProperty {
  const merged: JsonSchemaProperty = { ...existing, ...incoming };
  const existingEnum = Array.isArray(existing.enum) ? existing.enum : [];
  const incomingEnum = Array.isArray(incoming.enum) ? incoming.enum : [];
  if (existingEnum.length > 0 || incomingEnum.length > 0) {
    merged.enum = [...new Set([...existingEnum, ...incomingEnum])];
  }
  return merged;
}

function parameterToJsonSchemaProperty(param: DypaiParameter): JsonSchemaProperty {
  const base: JsonSchemaProperty = {};
  if (param.displayName) base.title = param.displayName;
  if (param.description) base.description = param.description;
  if (param.default !== undefined) base.default = param.default;

  switch (param.type) {
    case "string": {
      base.type = "string";
      if (param.validateType === "email") base.format = "email";
      if (param.validateType === "url") base.format = "uri";
      return base;
    }
    case "number": {
      base.type = param.typeOptions?.integer === true ? "integer" : "number";
      if (typeof param.typeOptions?.min === "number") base.minimum = param.typeOptions.min;
      if (typeof param.typeOptions?.max === "number") base.maximum = param.typeOptions.max;
      return base;
    }
    case "boolean": {
      base.type = "boolean";
      return base;
    }
    case "options": {
      base.type = "string";
      const values = (param.options ?? [])
        .map((o) => o?.value)
        .filter((v): v is string => typeof v === "string" && v.length > 0);
      if (values.length > 0) base.enum = values;
      return base;
    }
    case "multiOptions": {
      base.type = "array";
      const values = (param.options ?? [])
        .map((o) => o?.value)
        .filter((v): v is string => typeof v === "string" && v.length > 0);
      base.items = values.length > 0 ? { type: "string", enum: values } : { type: "string" };
      base.uniqueItems = true;
      return base;
    }
    case "json":
    case "collection": {
      base.type = "object";
      base.additionalProperties = true;
      return base;
    }
    case "filter_list": {
      base.type = "array";
      base.items = { type: "object", additionalProperties: true };
      return base;
    }
    case "credentialsSelect": {
      base.type = "string";
      base.format = "uuid";
      return base;
    }
    default: {
      // Unknown types stay permissive so unknown parameters don't break validation.
      return base;
    }
  }
}
