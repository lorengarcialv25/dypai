import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { connectorFetch, callConnector, type ConnectorSpec } from "../connector-runtime";

let fetchSpy: ReturnType<typeof spyOn>;
afterEach(() => fetchSpy?.mockRestore?.());

function jsonResponse(body: any, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("connectorFetch", () => {
  it("returns parsed body and ok for 2xx", async () => {
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({ hello: "world" }));
    const res = await connectorFetch("https://api.example.com/x");
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ hello: "world" });
  });

  it("does NOT throw on non-2xx (returns ok=false — caller decides)", async () => {
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({ error: "nope" }, 404));
    const res = await connectorFetch("https://api.example.com/x");
    expect(res.ok).toBe(false);
    expect(res.status).toBe(404);
  });

  it("retries on 429 then succeeds", async () => {
    fetchSpy = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ error: "rate" }, 429))
      .mockResolvedValueOnce(jsonResponse({ done: true }, 200));
    const res = await connectorFetch("https://api.example.com/x", { retryDelayMs: 1 });
    expect(res.status).toBe(200);
    expect(fetchSpy.mock.calls.length).toBe(2);
  });

  it("blocks internal/metadata hosts (SSRF) before any network call", async () => {
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({}));
    await expect(connectorFetch("http://169.254.169.254/latest/meta-data/")).rejects.toThrow(/not allowed/);
    await expect(connectorFetch("http://localhost:9000/")).rejects.toThrow(/not allowed/);
    expect(fetchSpy.mock.calls.length).toBe(0);
  });
});

describe("callConnector", () => {
  const SPEC: ConnectorSpec = { name: "Demo", baseUrl: "https://api.demo.com/v1", auth: { type: "bearer", field: "token" } };

  it("applies bearer auth, builds URL + JSON body, returns body", async () => {
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({ id: 1 }));
    const out = await callConnector(SPEC, { method: "POST", path: "/things", body: { name: "x" } }, { token: "T" });
    const [url, opts] = fetchSpy.mock.calls[0];
    expect(url).toBe("https://api.demo.com/v1/things");
    expect(opts.headers.Authorization).toBe("Bearer T");
    expect(JSON.parse(opts.body)).toEqual({ name: "x" });
    expect(out).toEqual({ id: 1 });
  });

  it("throws a normalized error on non-2xx by default", async () => {
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({ message: "bad" }, 400));
    await expect(callConnector(SPEC, { path: "/x" }, { token: "T" })).rejects.toThrow(/Demo API error/);
  });

  it("honors a custom isError hook (200 with api-level error flag still fails)", async () => {
    const apiSpec: ConnectorSpec = { ...SPEC, isError: (r) => (r.body?.ok === true ? null : `boom: ${r.body?.error}`) };
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({ ok: false, error: "denied" }, 200));
    await expect(callConnector(apiSpec, { path: "/x" }, { token: "T" })).rejects.toThrow("boom: denied");
  });

  it("applies a custom header auth scheme", async () => {
    const hSpec: ConnectorSpec = { name: "H", baseUrl: "https://h.com", auth: { type: "header", field: "key", name: "X-Api-Key" } };
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({}));
    await callConnector(hSpec, { path: "/x" }, { key: "SECRET" });
    const [, opts] = fetchSpy.mock.calls[0];
    expect(opts.headers["X-Api-Key"]).toBe("SECRET");
  });
});
