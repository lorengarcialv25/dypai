import { describe, it, expect } from "bun:test";
import { createSandboxHelpers, isBlockedHost, assertSafeQuery, quoteIdentifier, FULLY_BLOCKED_SCHEMAS, READ_ONLY_SCHEMAS } from "../javascript-code/helpers";
import { executeCodeBlock } from "../../../core/sandbox";
import type { CodeBlockContext } from "../../../core/sandbox";

// ─── Helper ──────────────────────────────────────────────────────────

function baseCtx(overrides: Partial<CodeBlockContext> = {}): CodeBlockContext {
  return {
    data: "data" in overrides ? overrides.data! : {},
    input: "input" in overrides ? overrides.input! : {},
    nodes: "nodes" in overrides ? overrides.nodes! : {},
    user: "user" in overrides ? overrides.user! : { id: "u1", email: "test@test.com", role: "user" },
    env: "env" in overrides ? overrides.env! : {},
    helpers: "helpers" in overrides ? overrides.helpers : undefined,
  };
}

// ═══════════════════════════════════════════════════════════════════════
// 1. DB Helper — SQL Safety
// ═══════════════════════════════════════════════════════════════════════

describe("JS Code Helpers — DB SQL Safety", () => {
  it("allows SELECT from system schema (read-only)", () => {
    expect(() => assertSafeQuery("SELECT * FROM system.endpoints")).not.toThrow();
    expect(() => assertSafeQuery("SELECT * FROM system.ai_memory")).not.toThrow();
  });

  it("blocks SELECT on system.credentials (encrypted credential blobs)", () => {
    expect(() => assertSafeQuery("SELECT * FROM system.credentials")).toThrow(/system\.credentials/);
    expect(() => assertSafeQuery('SELECT data_encrypted FROM system."credentials"')).toThrow(/system\.credentials/);
    expect(() => assertSafeQuery("SELECT c.id FROM system.credentials AS c WHERE c.id = $1")).toThrow(/system\.credentials/);
  });

  it("blocks system.credentials even when obfuscated with quotes/comments/whitespace", () => {
    expect(() => assertSafeQuery('SELECT * FROM "system".credentials')).toThrow(/system\.credentials/);
    expect(() => assertSafeQuery('SELECT * FROM "system"."credentials"')).toThrow(/system\.credentials/);
    expect(() => assertSafeQuery("SELECT * FROM system./**/credentials")).toThrow(/system\.credentials/);
    expect(() => assertSafeQuery("SELECT * FROM system . credentials")).toThrow(/system\.credentials/);
  });

  it("blocks quoted-identifier evasion of fully-blocked schemas", () => {
    expect(() => assertSafeQuery('SELECT * FROM "auth".users')).toThrow(/auth/);
    expect(() => assertSafeQuery('SELECT * FROM "auth"."users"')).toThrow(/auth/);
  });

  it("blocks writes to system schema", () => {
    expect(() => assertSafeQuery("INSERT INTO system.endpoints (name) VALUES ('hack')")).toThrow(/write.*system/i);
    expect(() => assertSafeQuery("UPDATE system.endpoints SET name = 'hack'")).toThrow(/write.*system/i);
    expect(() => assertSafeQuery("DELETE FROM system.ai_memory WHERE id = 1")).toThrow(/write.*system/i);
  });

  it("allows SELECT from storage schema (read-only)", () => {
    expect(() => assertSafeQuery("SELECT * FROM storage.objects")).not.toThrow();
  });

  it("blocks writes to storage schema", () => {
    expect(() => assertSafeQuery("INSERT INTO storage.objects (name) VALUES ('hack')")).toThrow(/write.*storage/i);
  });

  it("blocks all access to auth schema", () => {
    expect(() => assertSafeQuery("SELECT * FROM auth.users")).toThrow(/auth/);
  });

  it("blocks all access to pg_catalog", () => {
    expect(() => assertSafeQuery("SELECT * FROM pg_catalog.pg_tables")).toThrow(/pg_catalog/);
  });

  it("blocks SET search_path", () => {
    expect(() => assertSafeQuery("SET search_path TO system")).toThrow(/search_path/);
  });

  it("blocks DDL statements", () => {
    expect(() => assertSafeQuery("CREATE TABLE users (id uuid)")).toThrow(/DDL/);
    expect(() => assertSafeQuery("DROP TABLE users")).toThrow(/DDL/);
    expect(() => assertSafeQuery("ALTER TABLE users ADD COLUMN hack text")).toThrow(/DDL/);
    expect(() => assertSafeQuery("TRUNCATE users")).toThrow(/DDL/);
  });

  it("allows access to public tables", () => {
    expect(() => assertSafeQuery("SELECT * FROM users")).not.toThrow();
    expect(() => assertSafeQuery("SELECT * FROM public.orders")).not.toThrow();
  });

  it("allows normal INSERT/UPDATE/DELETE on public", () => {
    expect(() => assertSafeQuery("INSERT INTO users (name) VALUES ($1)")).not.toThrow();
    expect(() => assertSafeQuery("UPDATE users SET name = $1 WHERE id = $2")).not.toThrow();
    expect(() => assertSafeQuery("DELETE FROM users WHERE id = $1")).not.toThrow();
  });

  it("blocks all fully blocked schemas", () => {
    for (const schema of FULLY_BLOCKED_SCHEMAS) {
      expect(() => assertSafeQuery(`SELECT * FROM ${schema}.anything`)).toThrow();
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════
// 1b. DB Helper — Identifier Quoting
// ═══════════════════════════════════════════════════════════════════════

describe("JS Code Helpers — DB Identifier Quoting", () => {
  it("quotes valid identifiers", () => {
    expect(quoteIdentifier("users")).toBe('"users"');
    expect(quoteIdentifier("order_items")).toBe('"order_items"');
    expect(quoteIdentifier("_private")).toBe('"_private"');
  });

  it("rejects identifiers with special characters", () => {
    expect(() => quoteIdentifier("users; DROP TABLE")).toThrow(/Invalid identifier/);
    expect(() => quoteIdentifier("table-name")).toThrow(/Invalid identifier/);
    expect(() => quoteIdentifier("table.name")).toThrow(/Invalid identifier/);
    expect(() => quoteIdentifier("table name")).toThrow(/Invalid identifier/);
    expect(() => quoteIdentifier("123table")).toThrow(/Invalid identifier/);
  });

  it("rejects empty identifiers", () => {
    expect(() => quoteIdentifier("")).toThrow(/Invalid identifier/);
  });

  it("rejects SQL injection in identifiers", () => {
    expect(() => quoteIdentifier('users" OR 1=1 --')).toThrow(/Invalid identifier/);
    expect(() => quoteIdentifier("users'; DROP TABLE users;--")).toThrow(/Invalid identifier/);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// 2. HTTP Helper — IP Blocking
// ═══════════════════════════════════════════════════════════════════════

describe("JS Code Helpers — HTTP IP Blocking", () => {
  it("blocks localhost", () => {
    expect(isBlockedHost("localhost")).toBe(true);
  });

  it("blocks localhost subdomains", () => {
    expect(isBlockedHost("api.localhost")).toBe(true);
  });

  it("blocks 127.0.0.1", () => {
    expect(isBlockedHost("127.0.0.1")).toBe(true);
  });

  it("blocks IPv6 loopback", () => {
    expect(isBlockedHost("::1")).toBe(true);
  });

  it("blocks private class A (10.x)", () => {
    expect(isBlockedHost("10.0.0.1")).toBe(true);
    expect(isBlockedHost("10.255.255.255")).toBe(true);
  });

  it("blocks private class B (172.16-31.x)", () => {
    expect(isBlockedHost("172.16.0.1")).toBe(true);
    expect(isBlockedHost("172.31.255.255")).toBe(true);
  });

  it("blocks private class C (192.168.x)", () => {
    expect(isBlockedHost("192.168.1.1")).toBe(true);
  });

  it("blocks AWS/GCP metadata (169.254.x)", () => {
    expect(isBlockedHost("169.254.169.254")).toBe(true);
  });

  it("blocks metadata.google.internal", () => {
    expect(isBlockedHost("metadata.google.internal")).toBe(true);
  });

  it("blocks .internal domains", () => {
    expect(isBlockedHost("my-service.internal")).toBe(true);
  });

  it("blocks .svc.cluster.local (Kubernetes)", () => {
    expect(isBlockedHost("engine.default.svc.cluster.local")).toBe(true);
  });

  it("allows public domains", () => {
    expect(isBlockedHost("api.example.com")).toBe(false);
    expect(isBlockedHost("google.com")).toBe(false);
    expect(isBlockedHost("8.8.8.8")).toBe(false);
  });

  it("blocks 172.15.x (outside private range) = false", () => {
    expect(isBlockedHost("172.15.0.1")).toBe(false);
  });

  it("blocks 172.32.x (outside private range) = false", () => {
    expect(isBlockedHost("172.32.0.1")).toBe(false);
  });

  it("blocks redirects to internal hosts in http helper", async () => {
    const originalFetch = globalThis.fetch;
    const mockedFetch = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1/admin" },
      })) as unknown as typeof fetch;
    globalThis.fetch = mockedFetch;

    const helpers = createSandboxHelpers({
      sql: {} as any,
      storageClient: {} as any,
    });

    try {
      await expect(helpers.http.get("https://8.8.8.8")).rejects.toThrow(/internal host|redirects are not allowed/i);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════
// 3. Helpers injection into sandbox
// ═══════════════════════════════════════════════════════════════════════

describe("JS Code Helpers — Sandbox Integration", () => {
  it("tags stringified JSONB parameters in db.query so the driver does not store a string scalar", async () => {
    let executedParams: unknown[] | undefined;
    let typedCalls = 0;
    const mockSql = {
      typed: (value: unknown, oid: number) => {
        typedCalls++;
        return { __typed: true, value, oid };
      },
      unsafe: (_query: string, params?: unknown[]) => {
        if (!params) {
          return { describe: async () => ({ types: [3802] }) };
        }
        executedParams = params;
        return Promise.resolve([{ ok: true }]);
      },
    };

    const helpers = createSandboxHelpers({
      sql: mockSql as any,
      storageClient: {} as any,
    });

    await helpers.db.query(
      "SELECT public.create_storefront_order($1::jsonb)",
      ['{"items":[{"quantity":1}]}'],
    );

    expect(typedCalls).toBe(1);
    expect(executedParams?.[0]).toEqual({
      __typed: true,
      value: { items: [{ quantity: 1 }] },
      oid: 3802,
    });
  });

  it("db helper is accessible via ctx.db when injected", async () => {
    const mockDb = {
      query: async (sql: string, params: unknown[]) => [{ id: 1, name: "test" }],
      select: async () => [],
      insert: async () => [],
      update: async () => [],
      delete: async () => [],
    };

    const code = `async function main(data, { db }) {
      if (!db) return { error: "no db" };
      const rows = await db.query("SELECT 1");
      return { hasDb: true, rows };
    }`;

    const result = await executeCodeBlock(code, baseCtx({ helpers: { db: mockDb } }));
    expect(result.output).toEqual({ hasDb: true, rows: [{ id: 1, name: "test" }] });
  });

  it("http helper is accessible via ctx.http when injected", async () => {
    const mockHttp = {
      get: async (url: string) => ({ status: 200, body: { ok: true } }),
      post: async () => ({}),
      put: async () => ({}),
      patch: async () => ({}),
      delete: async () => ({}),
    };

    const code = `async function main(data, { http }) {
      if (!http) return { error: "no http" };
      const res = await http.get("https://api.example.com");
      return { hasHttp: true, status: res.status };
    }`;

    const result = await executeCodeBlock(code, baseCtx({ helpers: { http: mockHttp } }));
    expect(result.output).toEqual({ hasHttp: true, status: 200 });
  });

  it("dypai helper is accessible via ctx.dypai when injected", async () => {
    const mockDypai = {
      run: async (name: string, data: unknown) => ({ endpoint: name, result: "ok" }),
    };

    const code = `async function main(data, { dypai }) {
      if (!dypai) return { error: "no dypai" };
      const res = await dypai.run("calculate-shipping", { weight: 10 });
      return { hasDypai: true, endpoint: res.endpoint };
    }`;

    const result = await executeCodeBlock(code, baseCtx({ helpers: { dypai: mockDypai } }));
    expect(result.output).toEqual({ hasDypai: true, endpoint: "calculate-shipping" });
  });

  it("storage helper is accessible via ctx.storage when injected", async () => {
    const mockStorage = {
      read: async () => '{"config": true}',
      list: async () => ({ objects: [] }),
      getUrl: async () => "https://signed-url.example.com",
      delete: async () => {},
      upload: async () => ({ id: "file-1" }),
    };

    const code = `async function main(data, { storage }) {
      if (!storage) return { error: "no storage" };
      const content = await storage.read("mybucket", "config.json");
      return { hasStorage: true, content: JSON.parse(content) };
    }`;

    const result = await executeCodeBlock(code, baseCtx({ helpers: { storage: mockStorage } }));
    expect(result.output).toEqual({ hasStorage: true, content: { config: true } });
  });

  it("helpers are null when not provided", async () => {
    const code = `function main(data, { db, http, dypai, storage }) {
      return {
        db: db === null,
        http: http === null,
        dypai: dypai === null,
        storage: storage === null,
      };
    }`;

    const result = await executeCodeBlock(code, baseCtx());
    expect(result.output).toEqual({ db: true, http: true, dypai: true, storage: true });
  });

  it("rate limits db calls inside sandbox", async () => {
    // We can't easily test via createSandboxHelpers without a real sql,
    // so test the concept via direct sandbox call with a counting mock
    const code = `async function main(data, { db }) {
      const results = [];
      for (let i = 0; i < 5; i++) {
        try {
          await db.query("SELECT 1");
          results.push("ok");
        } catch(e) {
          results.push("limit: " + e.message.substring(0, 20));
        }
      }
      return results;
    }`;

    // Mock db with built-in rate limit
    let dbCalls = 0;
    const rateLimitedDb = {
      query: async () => {
        dbCalls++;
        if (dbCalls > 3) throw new Error("Rate limit exceeded: db helper allows max 3 calls");
        return [{ id: 1 }];
      },
      select: async () => [],
      insert: async () => [],
      update: async () => [],
      delete: async () => [],
    };

    const result = await executeCodeBlock(code, baseCtx({ helpers: { db: rateLimitedDb } }));
    const output = result.output as string[];
    expect(output[0]).toBe("ok");
    expect(output[1]).toBe("ok");
    expect(output[2]).toBe("ok");
    expect(output[3]).toContain("limit");
    expect(output[4]).toContain("limit");
  });

  it("helpers work together in a realistic scenario", async () => {
    const mockDb = {
      query: async () => [{ id: 1, name: "Alice", balance: 100 }],
      select: async () => [],
      insert: async () => [],
      update: async () => [],
      delete: async () => [],
    };
    const mockHttp = {
      get: async () => ({ status: 200, body: { rates: { EUR: 0.85 } } }),
      post: async () => ({}),
      put: async () => ({}),
      patch: async () => ({}),
      delete: async () => ({}),
    };

    const code = `async function main(data, { db, http }) {
      const users = await db.query("SELECT * FROM users");
      const rates = await http.get("https://api.exchangerate.host/latest");
      return users.map(u => ({
        name: u.name,
        balance_eur: u.balance * rates.body.rates.EUR,
      }));
    }`;

    const result = await executeCodeBlock(code, baseCtx({
      helpers: { db: mockDb, http: mockHttp },
    }));
    expect(result.output).toEqual([{ name: "Alice", balance_eur: 85 }]);
  });
});
