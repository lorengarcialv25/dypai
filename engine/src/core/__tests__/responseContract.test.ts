import { describe, expect, test } from "bun:test";
import { normalizePublicResponse, parseResponseCardinality } from "../responseContract";

describe("parseResponseCardinality", () => {
  test("accepts canonical values", () => {
    expect(parseResponseCardinality("single")).toBe("single");
    expect(parseResponseCardinality("many")).toBe("many");
    expect(parseResponseCardinality("zero_or_one")).toBe("zero_or_one");
  });

  test("returns null for missing or legacy values", () => {
    expect(parseResponseCardinality(undefined)).toBeNull();
    expect(parseResponseCardinality("")).toBeNull();
    expect(parseResponseCardinality("one")).toBeNull();
  });
});

describe("normalizePublicResponse", () => {
  const endpoint = { name: "list-reservations" };

  test("single unwraps one-row array", () => {
    expect(
      normalizePublicResponse([{ reservations: [] }], {
        ...endpoint,
        response_cardinality: "single",
      }),
    ).toEqual({ reservations: [] });
  });

  test("single throws on empty array", () => {
    expect(() =>
      normalizePublicResponse([], { ...endpoint, response_cardinality: "single" }),
    ).toThrow(/returned 0 rows/);
  });

  test("zero_or_one returns null for empty array", () => {
    expect(
      normalizePublicResponse([], { ...endpoint, response_cardinality: "zero_or_one" }),
    ).toBeNull();
  });

  test("many keeps array", () => {
    expect(
      normalizePublicResponse([{ a: 1 }], { ...endpoint, response_cardinality: "many" }),
    ).toEqual([{ a: 1 }]);
  });

  test("legacy passthrough when response_cardinality is absent", () => {
    expect(normalizePublicResponse([{ a: 1 }], endpoint)).toEqual([{ a: 1 }]);
  });

  test("single passthrough when raw is already an object", () => {
    expect(
      normalizePublicResponse({ reservations: [] }, {
        ...endpoint,
        response_cardinality: "single",
      }),
    ).toEqual({ reservations: [] });
  });
});
