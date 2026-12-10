import { describe, expect, it } from "bun:test";
import { processRuntimePlaceholders } from "../placeholders";
import { typeBindValues, typeBindValuesAuto } from "../typed-binds";

describe("SQL input data integrity", () => {
  it("preserves literal strings resembling null or invalid numbers", () => {
    for (const value of ["null", "undefined", "NaN", "", "0", "false"]) {
      const result = processRuntimePlaceholders("SELECT ${input.value}::text", { input: { value } });
      expect(result.query).toBe("SELECT $1::text");
      expect(result.params).toEqual([value]);
    }
  });
  it("rejects non-finite numbers instead of silently storing SQL NULL", () => {
    for (const value of [NaN, Infinity, -Infinity]) {
      expect(() => processRuntimePlaceholders("UPDATE plans SET value=${input.value}", { input: { value } })).toThrow("SQL_BIND_INVALID_NUMBER");
    }
  });
  it("resolves deeply nested values past the flattening optimization", () => {
    const input: any = {};
    let node = input;
    const keys = [];
    for (let i = 0; i < 30; i++) { keys.push(`level${i}`); node[keys[i]!] = {}; node = node[keys[i]!]; }
    node.value = "keep-me";
    const result = processRuntimePlaceholders("SELECT ${input." + keys.join(".") + ".value}", { input });
    expect(result.params).toEqual(["keep-me"]);
  });
  it("resolves array indices from raw input and never inherited properties", () => {
    const input = { rows: [{ value: "keep-me" }] };
    expect(processRuntimePlaceholders("SELECT ${input.rows[0].value}", { input }).params).toEqual(["keep-me"]);
    expect(processRuntimePlaceholders("SELECT ${input.rows.constructor}", { input }).query).toBe("SELECT NULL");
  });
  it("preserves SQL literal, identifier, comment and dollar-quoted content byte for byte", () => {
    const query = "SELECT '{name}', '{{name}}', '${{name}}', 'LIMIT ${limit}', 'OFFSET ${offset}', $$ {name} $$ AS \"{name}\", ${input.value} -- {{name}}\n/* {name} */";
    const result = processRuntimePlaceholders(query, { input: { value: "ok", name: "wrong" } });
    expect(result.query).toBe(query.replace("${input.value}", "$1"));
    expect(result.params).toEqual(["ok"]);
  });
  it("continues to normalize legacy placeholders outside SQL literals", () => {
    const result = processRuntimePlaceholders("SELECT {input.value}, {{input.value}}, ${{input.value}}", { input: { value: "ok" } });
    expect(result.query).toBe("SELECT $1, $1, $1");
    expect(result.params).toEqual(["ok"]);
  });
  it("rejects nested non-finite JSON numbers before serialization loses them", () => {
    for (const value of [{ amount: NaN }, [{ options: [Infinity] }]]) {
      expect(() => processRuntimePlaceholders("UPDATE plans SET body=${input.value}::jsonb", { input: { value } })).toThrow("SQL_BIND_INVALID_NUMBER");
    }
  });
  it("parses JSON containers with valid leading JSON whitespace", async () => {
    const sql: any = { typed: (value: unknown) => value, unsafe: () => ({ describe: async () => ({ types: [3802] }) }) };
    for (const prefix of [" ", "\t", "\r\n"]) {
      for (const json of ['[{"a":1}]', '{"a":[1]}']) {
        const value = prefix + json;
        expect(typeBindValues(sql, [value])[0]).toEqual(JSON.parse(json));
        expect((await typeBindValuesAuto(sql, "SELECT $1::jsonb", [value], new Set([0])))[0]).toEqual(JSON.parse(json));
      }
    }
  });
});
