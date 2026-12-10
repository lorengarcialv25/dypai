import { describe, expect, it } from "bun:test";
import { parametersToJsonSchema } from "../jsonSchema";
import type { DypaiParameter } from "../types";

describe("parametersToJsonSchema", () => {
  it("returns an empty object schema when there are no parameters", () => {
    expect(parametersToJsonSchema([])).toEqual({
      type: "object",
      properties: {},
      additionalProperties: true,
    });
    expect(parametersToJsonSchema(undefined)).toEqual({
      type: "object",
      properties: {},
      additionalProperties: true,
    });
  });

  it("maps string / number / boolean / json to primitive types", () => {
    const params: DypaiParameter[] = [
      { name: "title", displayName: "Title", type: "string", description: "Short title" },
      { name: "count", displayName: "Count", type: "number" },
      { name: "is_live", displayName: "Is live", type: "boolean" },
      { name: "body", displayName: "Body", type: "json" },
    ];

    const schema = parametersToJsonSchema(params);

    expect(schema.properties.title).toMatchObject({ type: "string", title: "Title", description: "Short title" });
    expect(schema.properties.count).toMatchObject({ type: "number" });
    expect(schema.properties.is_live).toMatchObject({ type: "boolean" });
    expect(schema.properties.body).toMatchObject({ type: "object", additionalProperties: true });
  });

  it("uses `integer` + min/max when typeOptions declare them", () => {
    const params: DypaiParameter[] = [
      { name: "temperature", displayName: "Temp", type: "number", typeOptions: { min: 0, max: 2 } },
      { name: "max_tokens", displayName: "Max tokens", type: "number", typeOptions: { integer: true, min: 1 } },
    ];
    const schema = parametersToJsonSchema(params);
    expect(schema.properties.temperature).toMatchObject({ type: "number", minimum: 0, maximum: 2 });
    expect(schema.properties.max_tokens).toMatchObject({ type: "integer", minimum: 1 });
  });

  it("converts `options` into { type:'string', enum: [...] }", () => {
    const params: DypaiParameter[] = [
      {
        name: "provider",
        displayName: "Provider",
        type: "options",
        options: [
          { name: "OpenAI", value: "openai" },
          { name: "Anthropic", value: "anthropic" },
          { name: "Gemini", value: "gemini" },
        ],
      },
    ];
    const schema = parametersToJsonSchema(params);
    expect(schema.properties.provider).toMatchObject({
      type: "string",
      enum: ["openai", "anthropic", "gemini"],
    });
  });

  it("converts `multiOptions` into an array of enums with uniqueItems", () => {
    const params: DypaiParameter[] = [
      {
        name: "tags",
        displayName: "Tags",
        type: "multiOptions",
        options: [
          { name: "A", value: "a" },
          { name: "B", value: "b" },
        ],
      },
    ];
    const schema = parametersToJsonSchema(params);
    expect(schema.properties.tags).toMatchObject({
      type: "array",
      uniqueItems: true,
      items: { type: "string", enum: ["a", "b"] },
    });
  });

  it("tags credentialsSelect as string+uuid format", () => {
    const params: DypaiParameter[] = [
      { name: "credential_id", displayName: "Credential", type: "credentialsSelect", credentialType: "stripe" },
    ];
    const schema = parametersToJsonSchema(params);
    expect(schema.properties.credential_id).toMatchObject({ type: "string", format: "uuid" });
  });

  it("applies validateType hints (email, url)", () => {
    const params: DypaiParameter[] = [
      { name: "to", displayName: "To", type: "string", validateType: "email" },
      { name: "callback_url", displayName: "Callback URL", type: "string", validateType: "url" },
    ];
    const schema = parametersToJsonSchema(params);
    expect(schema.properties.to).toMatchObject({ type: "string", format: "email" });
    expect(schema.properties.callback_url).toMatchObject({ type: "string", format: "uri" });
  });

  it("populates required[] only for parameters with required=true", () => {
    const params: DypaiParameter[] = [
      { name: "a", displayName: "A", type: "string", required: true },
      { name: "b", displayName: "B", type: "string" },
      { name: "c", displayName: "C", type: "string", required: false },
      { name: "d", displayName: "D", type: "number", required: true },
    ];
    const schema = parametersToJsonSchema(params);
    expect(schema.required).toEqual(["a", "d"]);
  });

  it("copies `default` values into the schema", () => {
    const params: DypaiParameter[] = [
      { name: "retries", displayName: "Retries", type: "number", default: 3 },
      { name: "mode", displayName: "Mode", type: "options", default: "sync", options: [
        { name: "Sync", value: "sync" },
        { name: "Async", value: "async" },
      ]},
    ];
    const schema = parametersToJsonSchema(params);
    expect(schema.properties.retries.default).toBe(3);
    expect(schema.properties.mode.default).toBe("sync");
  });

  it("skips parameters with visibility=internal", () => {
    const params: DypaiParameter[] = [
      { name: "public_field", displayName: "Public", type: "string" },
      { name: "internal_state", displayName: "Internal", type: "string", visibility: "internal" },
    ];
    const schema = parametersToJsonSchema(params);
    expect(Object.keys(schema.properties)).toEqual(["public_field"]);
  });

  it("emits conditional required as allOf when displayOptions.show is present", () => {
    // Real-world case: `stripe` declares `id` required many times, one per
    // sub-operation via displayOptions.show. Universal required goes to
    // top-level `required`; conditional ones go to `allOf` with if/then.
    const params: DypaiParameter[] = [
      { name: "id", displayName: "ID", type: "string", required: true, displayOptions: { show: { operation: ["get"] } } },
      { name: "id", displayName: "ID", type: "string", required: true, displayOptions: { show: { operation: ["update"] } } },
      { name: "id", displayName: "ID", type: "string", required: true, displayOptions: { show: { operation: ["delete"] } } },
      { name: "amount", displayName: "Amount", type: "number", required: true },
    ];
    const schema = parametersToJsonSchema(params);
    // Only `amount` is universally required (no displayOptions).
    expect(schema.required).toEqual(["amount"]);
    expect(Object.keys(schema.properties)).toEqual(["id", "amount"]);
    // `id` becomes conditional: required when operation is get/update/delete.
    expect(schema.allOf?.length).toBe(3);
    const operations = schema.allOf!.map(r => r.if.properties.operation.enum[0]).sort();
    expect(operations).toEqual(["delete", "get", "update"]);
    // Each conditional rule requires `id`.
    for (const rule of schema.allOf!) {
      expect(rule.then.required).toEqual(["id"]);
    }
  });

  it("merges enum values when the same property is declared multiple times", () => {
    const params: DypaiParameter[] = [
      {
        name: "operation",
        displayName: "Operación",
        type: "options",
        required: true,
        displayOptions: { show: { resource: ["Mensaje"] } },
        options: [{ name: "Send", value: "telegram_send_message" }],
      },
      {
        name: "operation",
        displayName: "Operación",
        type: "options",
        required: true,
        displayOptions: { show: { resource: ["Administración"] } },
        options: [{ name: "Delete", value: "telegram_delete_message" }],
      },
    ];

    const schema = parametersToJsonSchema(params);
    expect(schema.properties.operation?.enum?.sort()).toEqual([
      "telegram_delete_message",
      "telegram_send_message",
    ]);
  });

  it("handles filter_list and collection types permissively", () => {
    const params: DypaiParameter[] = [
      { name: "filters", displayName: "Filters", type: "filter_list" },
      { name: "extra", displayName: "Extra", type: "collection" },
    ];
    const schema = parametersToJsonSchema(params);
    expect(schema.properties.filters).toMatchObject({
      type: "array",
      items: { type: "object", additionalProperties: true },
    });
    expect(schema.properties.extra).toMatchObject({ type: "object", additionalProperties: true });
  });
});
