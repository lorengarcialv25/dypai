import { describe, it, expect, spyOn, afterEach } from "bun:test";
import dns from "node:dns/promises";
import { HttpRequestNode } from "../http-request";
import { mockContext } from "./helpers";

const skipExternal = !!process.env.CI;
let fetchSpy: ReturnType<typeof spyOn> | undefined;
let dnsSpy: ReturnType<typeof spyOn> | undefined;

afterEach(() => {
  fetchSpy?.mockRestore?.();
  fetchSpy = undefined;
  dnsSpy?.mockRestore?.();
  dnsSpy = undefined;
});

describe("HTTP Request Node", () => {
  describe("GET requests", () => {
    it.skipIf(skipExternal)("fetches JSON from public API", async () => {
      const ctx = mockContext({
        method: "GET",
        url: "https://jsonplaceholder.typicode.com/posts/1",
        auth_type: "none",
        response_type: "auto",
        timeout_ms: 10000,
        follow_redirects: true,
        never_error: false,
        retries: 0,
        pagination_mode: "off",
      });
      const result = await HttpRequestNode.run(ctx);
      expect(result.id).toBe(1);
      expect(result.title).toBeTruthy();
    });

    it.skipIf(skipExternal)("returns full response when requested", async () => {
      const ctx = mockContext({
        method: "GET",
        url: "https://jsonplaceholder.typicode.com/posts/1",
        auth_type: "none",
        response_type: "auto",
        full_response: true,
        timeout_ms: 10000,
        follow_redirects: true,
        never_error: false,
        retries: 0,
        pagination_mode: "off",
      });
      const result = await HttpRequestNode.run(ctx);
      expect(result.status_code).toBe(200);
      expect(result.ok).toBe(true);
      expect(result.headers).toBeDefined();
      expect(result.body.id).toBe(1);
    });

    it.skipIf(skipExternal)("adds query parameters", async () => {
      const ctx = mockContext({
        method: "GET",
        url: "https://jsonplaceholder.typicode.com/posts",
        auth_type: "none",
        query_params: { _limit: "2" },
        response_type: "auto",
        timeout_ms: 10000,
        follow_redirects: true,
        never_error: false,
        retries: 0,
        pagination_mode: "off",
      });
      const result = await HttpRequestNode.run(ctx);
      expect(Array.isArray(result)).toBe(true);
      expect(result.length).toBeLessThanOrEqual(2);
    });
  });

  describe("error handling", () => {
    it.skipIf(skipExternal)("throws on 404 by default", async () => {
      const ctx = mockContext({
        method: "GET",
        url: "https://jsonplaceholder.typicode.com/posts/99999",
        auth_type: "none",
        response_type: "auto",
        timeout_ms: 10000,
        follow_redirects: true,
        never_error: false,
        retries: 0,
        pagination_mode: "off",
      });
      // jsonplaceholder returns 404 for /posts/0
      const ctx404 = mockContext({
        method: "GET",
        url: "https://jsonplaceholder.typicode.com/posts/0",
        auth_type: "none",
        response_type: "auto",
        timeout_ms: 10000,
        follow_redirects: true,
        never_error: false,
        retries: 0,
        pagination_mode: "off",
      });
      expect(HttpRequestNode.run(ctx404)).rejects.toThrow("404");
    });

    it.skipIf(skipExternal)("does not throw on 404 with never_error", async () => {
      const ctx = mockContext({
        method: "GET",
        url: "https://jsonplaceholder.typicode.com/posts/0",
        auth_type: "none",
        response_type: "json",
        full_response: true,
        timeout_ms: 10000,
        follow_redirects: true,
        never_error: true,
        retries: 0,
        pagination_mode: "off",
      });
      const result = await HttpRequestNode.run(ctx);
      // jsonplaceholder returns 404 for /posts/0
      expect(result.status_code).toBe(404);
      expect(result.ok).toBe(false);
    });
  });

  describe("authentication", () => {
    it.skipIf(skipExternal)("adds bearer token header", async () => {
      const ctx = mockContext({
        method: "GET",
        url: "https://httpbin.org/headers",
        auth_type: "bearer",
        auth_bearer_token: "test-token-123",
        response_type: "json",
        timeout_ms: 10000,
        follow_redirects: true,
        never_error: false,
        retries: 0,
        pagination_mode: "off",
      });
      const result = await HttpRequestNode.run(ctx);
      expect(result.headers?.Authorization || result.headers?.authorization).toContain("Bearer test-token-123");
    });
  });

  describe("POST requests", () => {
    it.skipIf(skipExternal)("sends JSON body", async () => {
      const ctx = mockContext({
        method: "POST",
        url: "https://jsonplaceholder.typicode.com/posts",
        auth_type: "none",
        body_type: "json",
        body_json: { title: "test", body: "hello", userId: 1 },
        response_type: "auto",
        timeout_ms: 10000,
        follow_redirects: true,
        never_error: false,
        retries: 0,
        pagination_mode: "off",
      });
      const result = await HttpRequestNode.run(ctx);
      expect(result.id).toBeDefined();
      expect(result.title).toBe("test");
    });

    it("adds Idempotency-Key header on mutating requests when provided", async () => {
      fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );
      // api.example.com may not resolve offline; stub DNS so the SSRF guard
      // (which resolves hosts to detect private IPs) passes through to fetch.
      dnsSpy = spyOn(dns, "lookup").mockResolvedValue([{ address: "93.184.216.34", family: 4 }] as any);

      const ctx = mockContext({
        method: "POST",
        url: "https://api.example.com/orders",
        auth_type: "none",
        body_type: "json",
        body_json: { amount: 10 },
        idempotency_key: "order-123",
        response_type: "json",
        timeout_ms: 10000,
        follow_redirects: true,
        never_error: false,
        retries: 0,
        pagination_mode: "off",
      });

      const result = await HttpRequestNode.run(ctx);

      expect(result.ok).toBe(true);
      const [, opts] = fetchSpy.mock.calls[0];
      expect(opts.headers["Idempotency-Key"]).toBe("order-123");
    });
  });

  describe("validation", () => {
    it("rejects the unsupported body alias with actionable guidance and no payload values", () => {
      const issues = HttpRequestNode.validate!({
        method: "POST",
        body: { password: "private-value" },
      });
      expect(issues).toHaveLength(1);
      expect(issues[0]!.error).toBe("invalid_parameter");
      expect(issues[0]!.detail).toContain("body_type='json'");
      expect(issues[0]!.detail).toContain("body_json");
      expect(JSON.stringify(issues)).not.toContain("private-value");
    });

    it("rejects populated JSON without a serializer, including false and zero", () => {
      for (const body_type of [undefined, "none"]) {
        for (const body_json of [{ name: "Employee" }, [1], '{"name":"Employee"}', false, 0]) {
          const issues = HttpRequestNode.validate!({ method: "POST", body_type, body_json });
          expect(issues).toHaveLength(1);
          expect(issues[0]!.detail).toContain("body_json");
        }
      }
    });

    it("preserves bodyless public requests and empty editor controls", () => {
      for (const method of ["GET", "POST", "DELETE"]) {
        for (const body_json of [undefined, null, "", {}, []]) {
          expect(HttpRequestNode.validate!({ method, auth_type: "none", body_type: "none", body_json })).toEqual([]);
        }
      }
    });

    it("preserves explicit serializers and defers dynamic body type until runtime", () => {
      for (const params of [
        { body_type: "json", body_json: { name: "Employee" } },
        { body_type: "raw", body_raw: "hello", body_json: { old: "hidden editor value" } },
        { body_type: "form_urlencoded", body_form: { name: "Employee" } },
        { body_type: "form_data", body_form: { name: "Employee" } },
        { body_type: "${input.bodyType}", body_json: "${input.payload}" },
      ]) {
        expect(HttpRequestNode.validate!({ method: "POST", ...params })).toEqual([]);
      }
    });

    it("rejects ignored payloads at runtime before DNS or fetch", async () => {
      fetchSpy = spyOn(globalThis, "fetch");
      dnsSpy = spyOn(dns, "lookup");
      for (const payload of [
        { body: { password: "private-value" } },
        { body_json: { name: "Employee" } },
        { body_type: "none", body_json: { name: "Employee" } },
      ]) {
        await expect(HttpRequestNode.run(mockContext({
          method: "POST", url: "https://api.example.com/users", ...payload,
        }))).rejects.toThrow("HTTP_BODY_CONFIGURATION_INVALID");
      }
      expect(dnsSpy).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("sends the intended JSON body to a public API without adding authorization", async () => {
      fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ created: true }), { headers: { "Content-Type": "application/json" } }),
      );
      dnsSpy = spyOn(dns, "lookup").mockResolvedValue([{ address: "93.184.216.34", family: 4 }] as any);
      const payload = { name: "Employee", nested: { enabled: true } };
      const result = await HttpRequestNode.run(mockContext({
        method: "POST", url: "https://api.example.com/users", body_type: "json", body_json: payload,
      }));
      expect(result).toEqual({ created: true });
      const [, options] = fetchSpy.mock.calls[0]!;
      expect(options.body).toBe(JSON.stringify(payload));
      expect(options.headers["Content-Type"]).toBe("application/json");
      expect(options.headers.Authorization).toBeUndefined();
    });

    it("throws on missing URL", async () => {
      const ctx = mockContext({ method: "GET", url: "", auth_type: "none" });
      expect(HttpRequestNode.run(ctx)).rejects.toThrow("URL is required");
    });

    it.skipIf(skipExternal)("auto-adds https:// prefix", async () => {
      const ctx = mockContext({
        method: "GET",
        url: "jsonplaceholder.typicode.com/posts/1",
        auth_type: "none",
        response_type: "auto",
        timeout_ms: 10000,
        follow_redirects: true,
        never_error: false,
        retries: 0,
        pagination_mode: "off",
      });
      const result = await HttpRequestNode.run(ctx);
      expect(result.id).toBe(1);
    });
  });

  describe("SSRF protection", () => {
    const ssrfCtx = (url: string) =>
      mockContext({
        method: "GET",
        url,
        auth_type: "none",
        response_type: "auto",
        timeout_ms: 5000,
        follow_redirects: true,
        never_error: false,
        retries: 0,
        pagination_mode: "off",
      });

    it("blocks the cloud metadata address", async () => {
      await expect(HttpRequestNode.run(ssrfCtx("http://169.254.169.254/latest/meta-data/"))).rejects.toThrow(/not allowed/);
    });

    it("blocks localhost", async () => {
      await expect(HttpRequestNode.run(ssrfCtx("http://localhost:8080/admin"))).rejects.toThrow(/not allowed/);
    });

    it("blocks private IP ranges", async () => {
      await expect(HttpRequestNode.run(ssrfCtx("http://10.0.0.5/"))).rejects.toThrow(/not allowed/);
    });
  });
});
