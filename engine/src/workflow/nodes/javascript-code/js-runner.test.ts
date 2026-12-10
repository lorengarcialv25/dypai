import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { runInJsRunner } from "./js-runner";

const settings = { JS_RUNNER_URL: "http://jsrunner:8790/", JS_RUNNER_SECRET: "s".repeat(40), JS_RUNNER_RPC_URL: "http://engine:8000/internal/cf/rpc" };
const req = { projectId: "p", code: "x", data: {}, input: {}, nodes: {}, user: null, env: {}, secrets: {}, timeoutMs: 1000, rpcToken: "t" };

describe("runInJsRunner", () => {
  let spy: ReturnType<typeof spyOn> | null = null;
  afterEach(() => spy?.mockRestore());

  test("sends code, secret header and the RPC callback; returns output + logs", async () => {
    spy = spyOn(globalThis, "fetch").mockImplementation((async (url: string, init: any) => {
      expect(url).toBe("http://jsrunner:8790/run");
      expect(init.headers["x-dypai-runner"]).toBe(settings.JS_RUNNER_SECRET);
      const body = JSON.parse(init.body);
      expect(body.rpc).toEqual({ url: settings.JS_RUNNER_RPC_URL, token: "t" });
      return Response.json({ ok: true, output: { a: 1 }, logs: [{ level: "log", args: ["hi"] }] });
    }) as any);
    const r = await runInJsRunner(settings, req);
    expect(r.output).toEqual({ a: 1 });
    expect(r.logs.length).toBe(1);
  });

  test("a failed run becomes a CodeSandboxError with the runner's message", async () => {
    spy = spyOn(globalThis, "fetch").mockImplementation((async () => Response.json({ ok: false, error: "boom" })) as any);
    await expect(runInJsRunner(settings, req)).rejects.toThrow("boom");
  });

  test("refuses to run without a callback URL", async () => {
    await expect(runInJsRunner({ ...settings, JS_RUNNER_RPC_URL: "" }, req)).rejects.toThrow(/JS_RUNNER_RPC_URL/);
  });
});
