import { describe, it, expect } from "bun:test";
import { enrichEngineError, listEnrichmentPatterns } from "../error-enrichment";

describe("enrichEngineError", () => {
  describe("Postgres patterns", () => {
    it("classifies text=uuid mismatch", () => {
      const r = enrichEngineError("operator does not exist: text = uuid");
      expect(r.category).toBe("type_mismatch");
      expect(r.fix_hint).toMatch(/auto-cast|TEXT/i);
    });

    it("classifies relation does not exist + extracts table name", () => {
      const r = enrichEngineError(`relation "projects" does not exist`);
      expect(r.category).toBe("missing_table");
      expect(r.fix_hint).toContain("'projects'");
      expect(r.fix_hint).toMatch(/CREATE TABLE/);
    });

    it("classifies column does not exist + extracts column name", () => {
      const r = enrichEngineError(`column "user_id" does not exist`);
      expect(r.category).toBe("missing_column");
      expect(r.fix_hint).toContain("'user_id'");
    });

    it("classifies an untyped placeholder inside a function + names the cast to add", () => {
      // Verbatim from production: EntrenaFlow's /save-onboarding, 338 failures
      // in five days, caused by COALESCE(${a}, ${b}) over a numeric column.
      const r = enrichEngineError(
        `column "brazo" is of type numeric but expression is of type text`,
      );
      expect(r.category).toBe("param_type_inference");
      expect(r.fix_hint).toContain("'brazo'");
      expect(r.fix_hint).toMatch(/COALESCE/);
      expect(r.fix_hint).toContain("::numeric");
    });

    it("classifies NOT NULL violation + extracts column", () => {
      const r = enrichEngineError(`null value in column "email" violates not-null constraint`);
      expect(r.category).toBe("not_null_violation");
      expect(r.fix_hint).toContain("'email'");
    });

    it("classifies unique violation", () => {
      const r = enrichEngineError(`duplicate key value violates unique constraint "users_email_key"`);
      expect(r.category).toBe("unique_violation");
      expect(r.fix_hint).toContain("ON CONFLICT");
    });

    it("classifies FK violation", () => {
      const r = enrichEngineError(`insert or update on table "orders" violates foreign key constraint "orders_user_id_fkey"`);
      expect(r.category).toBe("fk_violation");
    });

    it("classifies invalid uuid input", () => {
      const r = enrichEngineError("invalid input syntax for type uuid: \"abc\"");
      expect(r.category).toBe("invalid_uuid");
    });

    it("classifies invalid timestamp/date input", () => {
      const r = enrichEngineError("invalid input syntax for type date: \"\"");
      expect(r.category).toBe("invalid_datetime");
      expect(r.fix_hint).toMatch(/ISO 8601/);
    });

    it("classifies invalid jsonb input", () => {
      const r = enrichEngineError("invalid input syntax for type json");
      expect(r.category).toBe("invalid_json");
    });

    it("classifies permission denied", () => {
      const r = enrichEngineError(`permission denied for schema auth`);
      expect(r.category).toBe("permission_denied");
    });
  });

  describe("HTTP patterns (only for http_request node)", () => {
    it("ECONNREFUSED → unreachable hint", () => {
      const r = enrichEngineError("connect ECONNREFUSED 127.0.0.1:8080", { nodeType: "http_request" });
      expect(r.category).toBe("http_unreachable");
      expect(r.fix_hint).toMatch(/refused/i);
    });

    it("ENOTFOUND → DNS hint", () => {
      const r = enrichEngineError("getaddrinfo ENOTFOUND api.example.com", { nodeType: "http_request" });
      expect(r.category).toBe("http_unreachable");
      expect(r.fix_hint).toMatch(/DNS/i);
    });

    it("HTTP 401 → auth hint", () => {
      const r = enrichEngineError("HTTP 401 Unauthorized", { nodeType: "http_request" });
      expect(r.category).toBe("http_status_error");
      expect(r.fix_hint).toMatch(/Auth/i);
    });

    it("HTTP 429 → rate limit hint", () => {
      const r = enrichEngineError("status 429 Too Many Requests", { nodeType: "http_request" });
      expect(r.category).toBe("http_status_error");
      expect(r.fix_hint).toMatch(/Rate-limited/i);
    });

    it("HTTP patterns DON'T apply to other node types", () => {
      const r = enrichEngineError("ECONNREFUSED", { nodeType: "dypai_database" });
      expect(r.category).toBeUndefined();
    });
  });

  describe("Agent patterns", () => {
    it("tool not found", () => {
      const r = enrichEngineError("tool 'send_email' not found", { nodeType: "agent" });
      expect(r.category).toBe("agent_tool_missing");
      expect(r.fix_hint).toContain("'send_email'");
    });

    it("max iterations", () => {
      const r = enrichEngineError("Reached max_iterations limit", { nodeType: "agent" });
      expect(r.category).toBe("agent_loop");
    });
  });

  describe("Credential / auth patterns", () => {
    it("credential missing", () => {
      const r = enrichEngineError(`credential "stripe" not found`);
      expect(r.category).toBe("credential_missing");
    });

    it("invalid token", () => {
      const r = enrichEngineError("Invalid or expired token");
      expect(r.category).toBe("auth_failed");
    });
  });

  describe("Timeout — context-aware hints", () => {
    it("dypai_database timeout suggests indexes", () => {
      const r = enrichEngineError("query timed out", { nodeType: "dypai_database" });
      expect(r.category).toBe("timeout");
      expect(r.fix_hint).toMatch(/index/i);
    });

    it("agent timeout suggests faster model", () => {
      const r = enrichEngineError("operation timed out", { nodeType: "agent" });
      expect(r.fix_hint).toMatch(/faster model|max_iterations/i);
    });

    it("http_request timeout suggests longer timeout", () => {
      const r = enrichEngineError("connect ETIMEDOUT", { nodeType: "http_request" });
      // ETIMEDOUT matches http_unreachable first (priority order); both are valid hints.
      expect(["http_unreachable", "timeout"]).toContain(r.category!);
    });
  });

  describe("Zod validation", () => {
    it("invalid type with path → field-specific hint", () => {
      const zodErr = `[{"expected":"string","code":"invalid_type","path":["email"],"message":"Invalid input: expected string, received undefined"}]`;
      const r = enrichEngineError(zodErr);
      expect(r.category).toBe("zod_validation");
      expect(r.fix_hint).toContain("'email'");
    });
  });

  describe("Pass-through behavior", () => {
    it("unknown error → no enrichment but message preserved", () => {
      const r = enrichEngineError("Some weird error nobody has seen before");
      expect(r.message).toBe("Some weird error nobody has seen before");
      expect(r.category).toBeUndefined();
      expect(r.fix_hint).toBeUndefined();
    });

    it("empty/null/undefined → empty message, no crash", () => {
      expect(enrichEngineError(undefined).message).toBe("");
      expect(enrichEngineError(null).message).toBe("");
      expect(enrichEngineError("").message).toBe("");
    });

    it("a broken pattern shouldn't crash the whole enricher", () => {
      // Smoke test: a valid call after potentially bad inputs still works.
      enrichEngineError("\u0000\u0000\u0000");
      const r = enrichEngineError("relation \"x\" does not exist");
      expect(r.category).toBe("missing_table");
    });
  });

  describe("Pattern catalog meta", () => {
    it("listEnrichmentPatterns returns the registered IDs", () => {
      const ids = listEnrichmentPatterns();
      expect(ids).toContain("pg_text_uuid_mismatch");
      expect(ids).toContain("http_unreachable");
      expect(ids).toContain("agent_tool_not_found");
      expect(ids.length).toBeGreaterThan(10);
    });

    it("pattern IDs are unique", () => {
      const ids = listEnrichmentPatterns();
      expect(new Set(ids).size).toBe(ids.length);
    });
  });
});
