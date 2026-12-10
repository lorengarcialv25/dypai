import { describe, expect, it } from "bun:test";
import { createSandboxHelpers } from "./helpers";

describe("JavaScript helper RPC compatibility", () => {
  it("normalizes the JSON null produced by an omitted db.query params argument", async () => {
    let receivedParams: unknown;
    const fakeSql = {
      unsafe: (_query: string, params: unknown[]) => {
        receivedParams = params;
        return Promise.resolve([{ ok: true }]);
      },
    };
    const helpers = createSandboxHelpers({
      sql: fakeSql as any,
      storageClient: {} as any,
    });

    const rows = await (helpers.db.query as any)("SELECT 1", null);

    expect(rows).toEqual([{ ok: true }]);
    expect(receivedParams).toEqual([]);
  });

  it("rejects a non-array db.query params value", async () => {
    const helpers = createSandboxHelpers({
      sql: { unsafe: () => Promise.resolve([]) } as any,
      storageClient: {} as any,
    });

    expect((helpers.db.query as any)("SELECT 1", { bad: true })).rejects.toThrow(
      "params must be an array",
    );
  });
});
