import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { executeHttpAction } from "../httpExecutor";
import type { DypaiAction } from "../types";

// ─── Fake fetch helper ──────────────────────────────────────────
function mockFetch(body: any, status = 200) {
  return spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    })
  );
}

afterEach(() => {
  // @ts-ignore - restore original fetch
  globalThis.fetch?.mockRestore?.();
});

// ─── Minimal action fixtures ────────────────────────────────────
const getAction: DypaiAction = {
  key: "test_get",
  label: "Test GET",
  version: "0.0.1",
  inputs: {},
  outputs: {},
  api: {
    url: () => "/v1/items",
    method: "GET",
    headers: (p: any) => ({ Authorization: `Bearer ${p.apiKey}` }),
  },
};

const postAction: DypaiAction = {
  key: "test_post",
  label: "Test POST",
  version: "0.0.1",
  inputs: {},
  outputs: {},
  api: {
    url: () => "/v1/items",
    method: "POST",
    headers: () => ({ "Content-Type": "application/json" }),
    body: (p: any) => ({ name: p.name }),
  },
};

const actionWithMapResponse: DypaiAction = {
  key: "test_map",
  label: "Test Map",
  version: "0.0.1",
  inputs: {},
  outputs: {},
  api: {
    url: "https://absolute.url/data",
    method: "GET",
    headers: () => ({}),
  },
  mapResponse: async (response: Response) => {
    const data = (await response.json()) as any;
    return { transformed: true, original: data };
  },
};

// ─── Tests ──────────────────────────────────────────────────────
describe("httpExecutor", () => {
  it("builds correct URL with baseUrl for relative paths", async () => {
    const spy = mockFetch({ id: 1 });
    await executeHttpAction(getAction, { apiKey: "sk_test" }, "https://api.example.com");

    expect(spy).toHaveBeenCalledTimes(1);
    const [url] = spy.mock.calls[0];
    expect(url).toBe("https://api.example.com/v1/items");
  });

  it("uses absolute URL when action provides one", async () => {
    const spy = mockFetch({ data: [] });
    await executeHttpAction(actionWithMapResponse, {});

    const [url] = spy.mock.calls[0];
    expect(url).toBe("https://absolute.url/data");
  });

  it("passes correct headers", async () => {
    const spy = mockFetch({});
    await executeHttpAction(getAction, { apiKey: "sk_test_123" }, "https://api.example.com");

    const [, opts] = spy.mock.calls[0];
    expect(opts).toBeDefined();
    const headers = opts!.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk_test_123");
  });

  it("sends body for POST requests", async () => {
    const spy = mockFetch({ id: 1 });
    await executeHttpAction(postAction, { name: "Test Item" }, "https://api.example.com");

    const [, opts] = spy.mock.calls[0];
    expect(opts).toBeDefined();
    expect(opts!.method).toBe("POST");
    expect(opts!.body).toBe(JSON.stringify({ name: "Test Item" }));
  });

  it("does not send body for GET requests", async () => {
    const spy = mockFetch({ id: 1 });
    await executeHttpAction(getAction, { apiKey: "sk_test" }, "https://api.example.com");

    const [, opts] = spy.mock.calls[0];
    expect(opts).toBeDefined();
    expect(opts!.method).toBe("GET");
    expect(opts!.body).toBeUndefined();
  });

  it("returns raw JSON when no mapResponse", async () => {
    mockFetch({ id: 42, name: "widget" });
    const result = await executeHttpAction(getAction, { apiKey: "sk_test" }, "https://api.example.com");

    expect(result).toEqual({ id: 42, name: "widget" });
  });

  it("applies mapResponse when defined", async () => {
    mockFetch({ items: [1, 2, 3] });
    const result = await executeHttpAction(actionWithMapResponse, {});

    expect(result.transformed).toBe(true);
    expect(result.original).toEqual({ items: [1, 2, 3] });
  });

  it("throws when action has no api definition", async () => {
    const noApiAction = { key: "no_api", label: "No API", version: "0.0.1", inputs: {}, outputs: {} } as any;
    expect(executeHttpAction(noApiAction, {})).rejects.toThrow("no api definition");
  });
});
