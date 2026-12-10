/**
 * Engine error enrichment.
 *
 * When a node fails, the raw error message is often opaque (e.g. Postgres'
 * "operator does not exist: text = uuid", an HTTP ECONNREFUSED, a Zod
 * validation error). This module classifies the error by pattern and emits
 * an actionable `fix_hint` the agent can read directly.
 *
 * Goals:
 *   - Pure function, zero side effects: easy to test and reason about.
 *   - Pattern-based, not exhaustive: 70-80% of common errors covered with
 *     ~15 patterns. Unknown errors pass through unchanged.
 *   - Cheap to extend: adding a new pattern is one entry in one array.
 *   - Safe by default: pattern matchers must NOT throw on unexpected input.
 *
 * Wired into stepExecutor.ts at the point where node errors are normalized,
 * and surfaced to the agent via the debug trace (`fix_hint` field).
 */

export interface EnrichedError {
  /** The original (already normalized) error message. */
  message: string;
  /** Optional category for analytics / UI grouping. */
  category?: string;
  /** Actionable advice for an agent reading this error. Always English. */
  fix_hint?: string;
}

interface EnrichmentContext {
  nodeType?: string;
  nodeId?: string;
  /** Raw input to the node — be cautious, may contain secrets. Don't log. */
  nodeInput?: Record<string, any>;
}

interface Pattern {
  /** Stable identifier so we can suppress / re-rank patterns over time. */
  id: string;
  /** Optional: only consider this pattern when the failing node type matches. */
  appliesToNodeTypes?: string[];
  /** Decides whether the pattern applies to this error+context. */
  test: (msg: string, ctx: EnrichmentContext) => boolean;
  /** Builds the enriched response. May reference the matched message + context. */
  enrich: (msg: string, ctx: EnrichmentContext) => Omit<EnrichedError, "message">;
}

// ─── Pattern catalogue ──────────────────────────────────────────────────────

const PATTERNS: Pattern[] = [
  // ── Postgres errors ───────────────────────────────────────────────────────
  {
    id: "pg_text_uuid_mismatch",
    test: (msg) => /operator does not exist:\s*text\s*=\s*uuid/i.test(msg)
      || /operator does not exist:\s*uuid\s*=\s*text/i.test(msg),
    enrich: () => ({
      category: "type_mismatch",
      fix_hint:
        "Postgres won't auto-cast text to uuid. Two common causes: (1) the engine should have auto-cast a UUID-shaped value but didn't — file a bug with the failing query; (2) you're comparing against a column that's actually TEXT (e.g. auth.user.id is text in better-auth) — remove the ::uuid cast on that side.",
    }),
  },

  {
    id: "pg_relation_not_exist",
    test: (msg) => /relation .* does not exist/i.test(msg),
    enrich: (msg) => {
      const m = msg.match(/relation "([^"]+)" does not exist/i);
      const table = m?.[1] ?? "<unknown>";
      return {
        category: "missing_table",
        fix_hint:
          `Table '${table}' doesn't exist. Create it first via execute_sql with a CREATE TABLE statement, then retry. The local schema.sql will auto-refresh after DDL.`,
      };
    },
  },

  {
    id: "pg_column_not_exist",
    test: (msg) => /column .* does not exist/i.test(msg),
    enrich: (msg) => {
      const m = msg.match(/column ["']?([^"' ]+)["']? does not exist/i);
      const col = m?.[1] ?? "<unknown>";
      return {
        category: "missing_column",
        fix_hint:
          `Column '${col}' is missing from the target table. Either: (1) you typed the wrong column name (compare against dypai/schema.sql), or (2) the column needs to be added via execute_sql with ALTER TABLE.`,
      };
    },
  },

  {
    // Placeholders reach Postgres untyped. A bare `${x}` compared against a
    // column inherits that column's type, but INSIDE a function call Postgres
    // can no longer infer it and falls back to text — so the whole expression
    // becomes text and the INSERT/UPDATE is rejected. This bit EntrenaFlow's
    // client onboarding 338 times over five days with nothing actionable in
    // the message.
    id: "pg_untyped_param_in_function",
    test: (msg) => /column "[^"]+" is of type \w+ but expression is of type/i.test(msg),
    enrich: (msg) => {
      const m = msg.match(/column "([^"]+)" is of type (\w+) but expression is of type (\w+)/i);
      const col = m?.[1] ?? "<unknown>";
      const colType = m?.[2] ?? "the column type";
      const exprType = m?.[3] ?? "text";
      return {
        category: "param_type_inference",
        fix_hint:
          `The expression written into '${col}' resolved to ${exprType}, but the column is ${colType}. ` +
          `The usual cause: a placeholder used inside a function — COALESCE, GREATEST, LEAST, NULLIF, CASE — ` +
          `where Postgres cannot infer the type from the target column and defaults to text. ` +
          `Cast every placeholder inside the function explicitly, e.g. ` +
          `COALESCE($\{a\}::${colType}, $\{b\}::${colType}) instead of COALESCE($\{a\}, $\{b\}).`,
      };
    },
  },

  {
    id: "pg_not_null_violation",
    test: (msg) => /null value in column .* violates not-null constraint/i.test(msg),
    enrich: (msg) => {
      const m = msg.match(/null value in column "([^"]+)"/i);
      const col = m?.[1] ?? "<unknown>";
      return {
        category: "not_null_violation",
        fix_hint:
          `Column '${col}' is NOT NULL but you're inserting/updating without a value. Either provide the value in your insert/update payload, change the column to allow NULL, or set a default with ALTER TABLE ... SET DEFAULT.`,
      };
    },
  },

  {
    id: "pg_unique_violation",
    test: (msg) => /duplicate key value violates unique constraint/i.test(msg),
    enrich: (msg) => {
      const m = msg.match(/unique constraint "([^"]+)"/i);
      const constraint = m?.[1] ?? "<unknown>";
      return {
        category: "unique_violation",
        fix_hint:
          `A unique constraint ('${constraint}') blocked the insert/update — a row with these values already exists. If you want upsert behavior, use 'operation: query' with INSERT...ON CONFLICT, or check existence first.`,
      };
    },
  },

  {
    id: "pg_fk_violation",
    test: (msg) => /violates foreign key constraint/i.test(msg),
    enrich: (msg) => {
      const m = msg.match(/foreign key constraint "([^"]+)"/i);
      const constraint = m?.[1] ?? "<unknown>";
      return {
        category: "fk_violation",
        fix_hint:
          `Foreign key constraint '${constraint}' failed — the referenced parent row doesn't exist. Verify the parent record was created first, that the ID is correct, and that you're not pointing at a deleted/soft-deleted row.`,
      };
    },
  },

  {
    id: "pg_invalid_input_uuid",
    test: (msg) => /invalid input syntax for type uuid/i.test(msg),
    enrich: () => ({
      category: "invalid_uuid",
      fix_hint:
        "A value being bound as UUID isn't a valid UUID format. Common causes: empty string instead of NULL, partial UUID from frontend, or wrong field referenced. Check the placeholder source.",
    }),
  },

  {
    id: "pg_invalid_input_timestamp",
    test: (msg) => /invalid input syntax for type (timestamp|date|time)/i.test(msg),
    enrich: (msg) => {
      const m = msg.match(/invalid input syntax for type (\w+)/i);
      const type = m?.[1] ?? "timestamp";
      return {
        category: "invalid_datetime",
        fix_hint:
          `A value isn't a valid ${type}. Use ISO 8601 strings (e.g. "2026-04-16" for date, "2026-04-16T10:30:00Z" for timestamp). Empty strings should be NULL.`,
      };
    },
  },

  {
    id: "pg_invalid_input_json",
    test: (msg) => /invalid input syntax for type (json|jsonb)/i.test(msg),
    enrich: () => ({
      category: "invalid_json",
      fix_hint:
        "A value couldn't be parsed as JSON. If you're inserting an object/array, the engine auto-serializes — pass it raw, don't pre-stringify. If it's already a string, make sure it's valid JSON (double quotes, no trailing commas).",
    }),
  },

  {
    id: "pg_permission_denied",
    test: (msg) => /permission denied for (schema|table|relation)/i.test(msg),
    enrich: (msg) => {
      const m = msg.match(/permission denied for (?:schema|table|relation) "?([^"\s]+)"?/i);
      const target = m?.[1] ?? "<resource>";
      return {
        category: "permission_denied",
        fix_hint:
          `No permission on '${target}'. Platform schemas (auth, system, storage) are read-only via execute_sql. If you need to read these, do it through dedicated tools (manage_users, etc.). Writes always go to public.*.`,
      };
    },
  },

  // ── HTTP request node errors ──────────────────────────────────────────────
  {
    id: "http_unreachable",
    appliesToNodeTypes: ["http_request"],
    test: (msg) => /ECONNREFUSED|ENOTFOUND|getaddrinfo|connect ETIMEDOUT/i.test(msg),
    enrich: (msg) => ({
      category: "http_unreachable",
      fix_hint:
        msg.includes("ECONNREFUSED")
          ? "The host refused the connection. Check the URL, port, and that the target service is up."
          : msg.includes("ENOTFOUND") || msg.includes("getaddrinfo")
            ? "DNS lookup failed for the host. Verify the URL is correct and the domain resolves. localhost URLs don't work from the engine — use a public hostname."
            : "Connection timed out reaching the host. The service may be slow or behind a firewall blocking the engine's IP.",
    }),
  },

  {
    id: "http_4xx_5xx",
    appliesToNodeTypes: ["http_request"],
    test: (msg) => /HTTP (4\d\d|5\d\d)|status (4\d\d|5\d\d)/i.test(msg),
    enrich: (msg) => {
      const m = msg.match(/(?:HTTP|status)\s+(\d{3})/i);
      const code = m?.[1] ?? "?";
      const cat = code.startsWith("4") ? "client error" : "server error";
      return {
        category: "http_status_error",
        fix_hint:
          `The remote returned ${code} (${cat}). ${
            code === "401" ? "Auth failed — check your credentials/headers."
            : code === "403" ? "Forbidden — credentials valid but missing scope/permission."
            : code === "404" ? "Endpoint not found — check the URL path."
            : code === "429" ? "Rate-limited — back off and retry, or reduce frequency."
            : code.startsWith("5") ? "Server-side error — usually transient, retry once. If persistent, contact the API provider."
            : "Inspect the response body in the trace for details from the API."
          }`,
      };
    },
  },

  // ── Agent node errors ────────────────────────────────────────────────────
  {
    id: "agent_tool_not_found",
    appliesToNodeTypes: ["agent"],
    test: (msg) => /tool .* (not found|does not exist|unknown)/i.test(msg)
      || /unknown tool/i.test(msg),
    enrich: (msg) => {
      const m = msg.match(/tool ["']?([^"'\s]+)["']?/i);
      const tool = m?.[1] ?? "<unknown>";
      return {
        category: "agent_tool_missing",
        fix_hint:
          `Agent tried to call tool '${tool}' but it's not registered. Either: (1) the slug is wrong (run dypai_pull and check the endpoint name), (2) the target endpoint exists but isn't marked is_tool: true (set it and dypai_push), or (3) the agent was hallucinating a tool name — check the agent's tools[] config.`,
      };
    },
  },

  {
    id: "agent_max_iterations",
    appliesToNodeTypes: ["agent"],
    test: (msg) => /max(_| )iterations|iteration limit/i.test(msg),
    enrich: () => ({
      category: "agent_loop",
      fix_hint:
        "The agent hit its max_iterations cap, usually meaning it's looping or the task is too complex. Either: (1) raise max_iterations (currently default 10), (2) simplify the prompt so the agent reaches an answer faster, or (3) check tool descriptions — vague descriptions cause repeated retries.",
    }),
  },

  // ── Credential / auth ────────────────────────────────────────────────────
  {
    id: "credential_not_found",
    test: (msg) => /credential .* (not found|does not exist|missing|required)/i.test(msg),
    enrich: (msg) => {
      const m = msg.match(/credential[_\s]?(?:id)?\s*["']?([^"'\s,]+)["']?/i);
      const cred = m?.[1] ?? "<unknown>";
      return {
        category: "credential_missing",
        fix_hint:
          `Credential '${cred}' isn't configured for this project. Tell the user to create it in the dashboard (Credentials → Add) with that exact name. Then verify with manage_users / list_credentials.`,
      };
    },
  },

  {
    id: "auth_invalid_token",
    test: (msg) => /invalid (or expired )?token|jwt (malformed|expired|invalid)|unauthorized/i.test(msg),
    enrich: () => ({
      category: "auth_failed",
      fix_hint:
        "Authentication failed. Check the JWT/api_key on the request, and that it's signed with the project's current jwt_secret. If using SDK, ensure the user is signed in (dypai.auth.getSession()).",
    }),
  },

  // ── Timeout ──────────────────────────────────────────────────────────────
  {
    id: "node_timeout",
    test: (msg) => /timeout|timed out/i.test(msg),
    enrich: (msg, ctx) => ({
      category: "timeout",
      fix_hint:
        ctx.nodeType === "http_request"
          ? "The remote API didn't respond in time. Add a longer timeout in the node config, or check if the API is slow / down."
          : ctx.nodeType === "dypai_database"
            ? "SQL query timed out. Likely missing an index — check the WHERE clause and add an index on the filter column. For aggregations on big tables consider materialized views."
            : ctx.nodeType === "agent"
              ? "Agent timed out. The LLM call took too long — consider a faster model, fewer max_iterations, or a smaller prompt."
              : "Node timed out. Check what external resource it's waiting on and either speed it up or raise the timeout.",
    }),
  },

  // ── Validation (Zod) ─────────────────────────────────────────────────────
  {
    id: "zod_invalid_type",
    test: (msg) => /invalid_type|expected (string|number|boolean|object|array)/i.test(msg)
      && /received/i.test(msg),
    enrich: (msg) => {
      // Zod errors include "path" — surface it if present.
      const path = msg.match(/"path":\s*\[\s*"([^"]+)"/)?.[1];
      const expected = msg.match(/"expected":\s*"([^"]+)"/)?.[1];
      const received = msg.match(/"received":\s*"([^"]+)"/)?.[1];
      const detail = path
        ? `Field '${path}' expected ${expected ?? "<type>"} but received ${received ?? "<type>"}.`
        : `Type mismatch in node parameters: expected ${expected ?? "<type>"}, received ${received ?? "<type>"}.`;
      return {
        category: "zod_validation",
        fix_hint:
          `${detail} Check the node parameters against the schema in dypai/node-catalog.json. If you're using a placeholder, ensure the input field has the right type.`,
      };
    },
  },
];

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Enrich an error message with category + actionable fix_hint based on
 * pattern matching. Returns the original message untouched + extra fields
 * if any pattern matched.
 *
 * Pattern matchers must NEVER throw — wrapped in a try/catch as a safety net.
 */
export function enrichEngineError(message: string | undefined | null, ctx: EnrichmentContext = {}): EnrichedError {
  const msg = String(message || "").trim();
  if (!msg) return { message: "" };

  for (const pattern of PATTERNS) {
    if (pattern.appliesToNodeTypes && ctx.nodeType && !pattern.appliesToNodeTypes.includes(ctx.nodeType)) {
      continue;
    }
    try {
      if (pattern.test(msg, ctx)) {
        const extra = pattern.enrich(msg, ctx);
        return { message: msg, ...extra };
      }
    } catch {
      // Defensive: a broken matcher must not break error reporting.
      continue;
    }
  }

  return { message: msg };
}

/** Useful for tests / introspection — list of pattern IDs in priority order. */
export function listEnrichmentPatterns(): string[] {
  return PATTERNS.map(p => p.id);
}
