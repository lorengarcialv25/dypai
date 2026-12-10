import { describe, expect, it } from "bun:test";
import { inferOidFromValue, typeBindValues, typeBindValuesAuto } from "../typed-binds";

const sizes = [99_999, 100_000, 100_001, 120_000, 250_000, 1_000_000, 5_000_000, 10_000_000];

export function largeContainer(size: number, array = true): string {
  const value = { comidas: [{ nombre: "Desayuno 🥑", opciones: [{ items: ["á"] }] }], padding: "", tail: "END" };
  const base = JSON.stringify(array ? [value] : value);
  value.padding = "ñ".repeat(size - base.length);
  return JSON.stringify(array ? [value] : value);
}

describe("large JSON binds preserve containers at increasing sizes", () => {
  for (const size of sizes) {
    for (const array of [true, false]) {
      it(`${array ? "array" : "object"}, ${size} characters`, async () => {
        const encoded = largeContainer(size, array);
        expect(encoded.length).toBe(size);
        expect(inferOidFromValue(encoded)).toBe(3802);
        for (const oid of [114, 3802]) {
          const cast = oid === 114 ? "json" : "jsonb";
          const sql: any = {
            typed: (value: unknown, type: number) => ({ value, type }),
            unsafe: () => ({ describe: async () => ({ types: [oid] }) }),
          };
          const fallback: any = { ...sql, unsafe: () => ({ describe: async () => { throw new Error("describe unavailable"); } }) };
          const bound = [
            typeBindValues(sql, [encoded])[0],
            typeBindValues(sql, [encoded], new Set([0]), new Map([[0, cast]]))[0],
            (await typeBindValuesAuto(sql, "INSERT INTO plans VALUES ($1)", [encoded]))[0],
            (await typeBindValuesAuto(sql, `SELECT $1::${cast}`, [encoded], new Set([0])))[0],
            (await typeBindValuesAuto(fallback, `SELECT $1::${cast}`, [encoded], new Set([0])))[0],
          ] as Array<{ value: unknown; type: number }>;
          for (const bind of bound) {
            expect(typeof bind.value).toBe("object");
            expect(Array.isArray(bind.value)).toBe(array);
            // Compare a boolean to avoid dumping multi-megabyte content on failure.
            expect(JSON.stringify(bind.value) === encoded).toBe(true);
          }
          // Explicit text casts must continue to carry the original text.
          expect(typeBindValues(sql, [encoded], new Set([0]), new Map([[0, "text"]]))[0] === encoded).toBe(true);
        }
      });
    }
  }

  it("keeps invalid large JSON and JSON scalar strings unchanged", () => {
    const sql: any = { typed: (value: unknown) => value };
    for (const value of ["[" + "x".repeat(120_000), '"' + "x".repeat(120_000) + '"', "true", "null"]) {
      expect(inferOidFromValue(value)).toBeNull();
      expect(typeBindValues(sql, [value], new Set([0]), new Map([[0, "jsonb"]]))[0] === value).toBe(true);
    }
  });
});
