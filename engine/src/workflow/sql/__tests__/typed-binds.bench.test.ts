/**
 * Microbenchmark for typeBindValues — runs once via `bun test`. Not a real
 * test (no expects); just measures throughput so we know typed-binds isn't
 * a hot-path bottleneck.
 */
import { describe, it } from "bun:test";
import { typeBindValues, inferOidFromValue } from "../typed-binds";

const UUID = "5e5e5e5e-0000-4000-8000-000000000085";

const mockSql: any = {
  typed: (v: unknown, oid: number) => ({ __typed: true, v, oid }),
};

function bench(name: string, iters: number, fn: () => void) {
  // Warmup
  for (let i = 0; i < 1000; i++) fn();
  const start = performance.now();
  for (let i = 0; i < iters; i++) fn();
  const elapsed = performance.now() - start;
  const perOp = (elapsed * 1000) / iters; // microseconds per call
  console.log(
    `  ${name.padEnd(50)} ${perOp.toFixed(3).padStart(8)} µs/op  (${iters.toLocaleString()} iters in ${elapsed.toFixed(1)}ms)`
  );
}

describe("typed-binds perf", () => {
  it("benchmarks (informational)", () => {
    console.log("\n--- typeBindValues throughput ---");

    // Realistic typical case: 1 UUID bind for `WHERE user_id = $1`
    bench("1 bind (UUID)", 100_000, () => {
      typeBindValues(mockSql, [UUID]);
    });

    // Wider INSERT: 10 binds, mix of types
    bench("10 binds (mixed: uuid, text, num, date, json)", 100_000, () => {
      typeBindValues(mockSql, [
        UUID, "John Doe", 42, "2026-04-16", '{"a":1}',
        UUID, "draft", 100.5, "2026-04-16T12:34:56Z", "extra notes"
      ]);
    });

    // Worst case: 50 binds, all need JSON.parse validation
    const jsonStr = '{"key":"value","nested":{"a":1,"b":2}}';
    bench("50 binds (all valid JSON, requires parse)", 10_000, () => {
      typeBindValues(mockSql, Array(50).fill(jsonStr));
    });

    // Hot path: just 1 plain string (most common in practice)
    bench("1 bind (plain text — most common)", 100_000, () => {
      typeBindValues(mockSql, ["hello world"]);
    });

    // Pure detection (no sql.typed call)
    bench("inferOidFromValue(UUID) only", 1_000_000, () => {
      inferOidFromValue(UUID);
    });
    bench("inferOidFromValue(plain text) only", 1_000_000, () => {
      inferOidFromValue("hello world");
    });
  });
});
