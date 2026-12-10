import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { requestSqlStorage } from "../db";
import { loadRedactionSources } from "../redaction-sources";

// Exercise the installed postgres.js Query, not a reimplementation of cancel().
const require = createRequire(import.meta.url);
const { Query } = require(join(dirname(require.resolve("postgres")), "query.js"));

describe("redaction timeout cancellation", () => {
  test("a failed cancellation is handled without a process-level rejection", async () => {
    let cancellations = 0;
    const pending = new Query(["SELECT fixture"], [], () => {}, () => {
      cancellations++;
      return Promise.reject(new Error("synthetic cancellation connection failure"));
    });
    const unhandled: unknown[] = [];
    const record = (error: unknown) => { unhandled.push(error); };
    process.on("unhandledRejection", record);
    try {
      const result = await requestSqlStorage.run((() => pending) as any, () => loadRedactionSources(10));
      expect(result).toEqual({ complete: false, reason: "timeout" });
      await Bun.sleep(20);
      expect(cancellations).toBe(1);
      expect(unhandled).toEqual([]);
    } finally { process.off("unhandledRejection", record); }
  });
});
