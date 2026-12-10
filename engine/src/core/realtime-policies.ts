/**
 * Realtime Policies — Declarative access control for realtime subscriptions.
 *
 * Replaces the legacy hardcoded `user_id = state.userId` filter with a
 * declarative table-driven model inspired by Supabase/Insforge RLS but
 * expressed as plain rows in `system.realtime_policies` (populated by a
 * git-first YAML pushed from the client).
 *
 * Each policy row describes:
 *   - target_type: 'table' | 'channel'
 *   - target_name: exact name for table, LIKE-pattern (with %) for channel
 *   - subscribe_filter: SQL expression evaluated per row with placeholders
 *   - events: array of TG_OP names this policy applies to (NULL = all)
 *   - required_role: NULL = any authenticated, or specific role name
 *   - auth_required: false allows anonymous subscribers
 *
 * Placeholders supported in subscribe_filter:
 *   - ${current_user_id}    → JWT sub
 *   - ${current_user_role}  → JWT role
 *   - ${channel_param}      → wildcard capture from channel pattern
 *
 * The filter is evaluated lazily against each NOTIFY payload using
 * row-level JSON evaluation via jsonb_path_exists or by substituting
 * the record fields (see `recordMatchesFilter`). For channel patterns
 * the first match wins.
 *
 * Safety: on a project that hasn't received this migration yet (table
 * missing), the caller falls back to the legacy hardcoded user_id filter.
 */

import { logger } from "./logger";
import { currentProjectId } from "./current-project";

// ─── Types ──────────────────────────────────────────────────────────

export interface RealtimePolicy {
  id: string;
  target_type: "table" | "channel";
  target_name: string;
  subscribe_filter: string | null;
  events: string[] | null;
  required_role: string | null;
  auth_required: boolean;
}

export interface PolicyContext {
  userId: string;
  role: string;
  channelParam?: string;
}

export interface PolicyCheckOK {
  allowed: true;
  policy: RealtimePolicy;
  resolvedFilter: string | null;
  channelParam?: string;
}
export interface PolicyCheckDenied {
  allowed: false;
  reason: string;
}
export type PolicyCheckResult = PolicyCheckOK | PolicyCheckDenied;

// ─── Migration SQL ──────────────────────────────────────────────────

/**
 * Idempotent migration: creates the policies table, the change-notify
 * trigger, and an event trigger that auto-inserts a deny-safe default
 * policy for every new `public.*` table created by the user.
 */
export const POLICIES_MIGRATION_SQL = `
  CREATE SCHEMA IF NOT EXISTS system;

  CREATE TABLE IF NOT EXISTS system.realtime_policies (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    target_type text NOT NULL CHECK (target_type IN ('table','channel')),
    target_name text NOT NULL,
    subscribe_filter text,
    events text[],
    required_role text,
    auth_required boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (target_type, target_name)
  );

  -- NOTIFY on any change so other engine pods invalidate their cache
  CREATE OR REPLACE FUNCTION system._dypai_notify_policy_change()
  RETURNS trigger AS $$
  BEGIN
    PERFORM pg_notify('realtime_policies_changed', COALESCE(
      (NEW.target_type || ':' || NEW.target_name),
      (OLD.target_type || ':' || OLD.target_name),
      ''
    ));
    RETURN COALESCE(NEW, OLD);
  END;
  $$ LANGUAGE plpgsql;

  DROP TRIGGER IF EXISTS _dypai_policy_change ON system.realtime_policies;
  CREATE TRIGGER _dypai_policy_change
  AFTER INSERT OR UPDATE OR DELETE ON system.realtime_policies
  FOR EACH ROW EXECUTE FUNCTION system._dypai_notify_policy_change();

  -- Event trigger: deny-safe default policy for every new public.* table
  CREATE OR REPLACE FUNCTION system._dypai_realtime_default_policy()
  RETURNS event_trigger AS $$
  DECLARE
    obj record;
  BEGIN
    FOR obj IN
      SELECT * FROM pg_event_trigger_ddl_commands()
      WHERE command_tag = 'CREATE TABLE'
    LOOP
      IF obj.schema_name = 'public' THEN
        INSERT INTO system.realtime_policies
          (target_type, target_name, required_role, auth_required, subscribe_filter)
        VALUES
          ('table',
           split_part(obj.object_identity, '.', 2),
           'admin',
           true,
           NULL)
        ON CONFLICT (target_type, target_name) DO NOTHING;
      END IF;
    END LOOP;
  END;
  $$ LANGUAGE plpgsql;

  DROP EVENT TRIGGER IF EXISTS _dypai_realtime_default_policy_trigger;
  CREATE EVENT TRIGGER _dypai_realtime_default_policy_trigger
  ON ddl_command_end
  WHEN TAG IN ('CREATE TABLE')
  EXECUTE FUNCTION system._dypai_realtime_default_policy();
`;

// ─── Provisioning (lazy, per-sql-connection) ─────────────────────────

// RT-2: keyed by PROJECT id (string), NOT by the sql object. In pool mode the
// `sql` proxy is a single shared object across all tenants, so a WeakSet keyed by
// it leaked one project's "policies table exists / missing" verdict to every
// other project. Keying by currentProjectId() matches the per-project row cache.
const ensured = new Set<string>();
const missingTable = new Set<string>();

/** Existence-cache key: explicit projectKey, else the ALS project, else default. */
function existenceKey(projectKey?: string): string {
  return projectKey || currentProjectId() || DEFAULT_PROJECT_KEY;
}

/**
 * Ensure the policies schema exists on a given connection.
 * Caller may choose to swallow errors (backwards-compat fallback).
 */
export async function ensurePoliciesSchema(sql: any, projectKey?: string): Promise<boolean> {
  const key = existenceKey(projectKey);
  if (ensured.has(key)) return true;
  try {
    await sql.unsafe(POLICIES_MIGRATION_SQL);
    ensured.add(key);
    missingTable.delete(key);
    return true;
  } catch (err: any) {
    // Event trigger creation requires superuser — on managed DBs it can fail.
    // We still want the policies table to be usable; retry a softer migration.
    const msg = String(err?.message || err);
    if (/event trigger|must be superuser|permission denied/i.test(msg)) {
      try {
        await sql.unsafe(POLICIES_MIGRATION_SQL_SOFT);
        ensured.add(key);
        missingTable.delete(key);
        logger.warn("[RealtimePolicies] Event trigger not installed (no superuser). Defaults must be inserted manually.");
        return true;
      } catch (err2: any) {
        logger.warn("[RealtimePolicies] Failed to install soft migration:", err2?.message || err2);
        return false;
      }
    }
    logger.warn("[RealtimePolicies] Failed to install migration:", msg);
    return false;
  }
}

/** Soft migration without the event trigger (for DBs without superuser). */
export const POLICIES_MIGRATION_SQL_SOFT = `
  CREATE SCHEMA IF NOT EXISTS system;

  CREATE TABLE IF NOT EXISTS system.realtime_policies (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    target_type text NOT NULL CHECK (target_type IN ('table','channel')),
    target_name text NOT NULL,
    subscribe_filter text,
    events text[],
    required_role text,
    auth_required boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (target_type, target_name)
  );

  CREATE OR REPLACE FUNCTION system._dypai_notify_policy_change()
  RETURNS trigger AS $$
  BEGIN
    PERFORM pg_notify('realtime_policies_changed', COALESCE(
      (NEW.target_type || ':' || NEW.target_name),
      (OLD.target_type || ':' || OLD.target_name),
      ''
    ));
    RETURN COALESCE(NEW, OLD);
  END;
  $$ LANGUAGE plpgsql;

  DROP TRIGGER IF EXISTS _dypai_policy_change ON system.realtime_policies;
  CREATE TRIGGER _dypai_policy_change
  AFTER INSERT OR UPDATE OR DELETE ON system.realtime_policies
  FOR EACH ROW EXECUTE FUNCTION system._dypai_notify_policy_change();
`;

// ─── In-memory cache (per project) ──────────────────────────────────

interface ProjectCache {
  tables: Map<string, RealtimePolicy>;   // target_name → policy
  channels: RealtimePolicy[];             // patterns, evaluated in order
  loadedAt: number;
}

const cache = new Map<string, ProjectCache>();
const DEFAULT_PROJECT_KEY = "__default__";

/**
 * Explicitly invalidate the cache for a project (called on NOTIFY
 * `realtime_policies_changed` and on tests).
 */
export function invalidatePolicyCache(projectKey?: string): void {
  if (projectKey) {
    cache.delete(projectKey);
    // A policy-change NOTIFY implies the table exists — clear a stale "missing"
    // verdict so the project recovers without a restart.
    missingTable.delete(projectKey);
  } else {
    cache.clear();
    ensured.clear();
    missingTable.clear();
  }
}

/**
 * Check whether the policies table currently exists on a connection.
 * Cached on the sql object to avoid repeated catalog lookups.
 */
export async function policiesTableExists(sql: any, projectKey?: string): Promise<boolean> {
  const key = existenceKey(projectKey);
  if (ensured.has(key)) return true;
  if (missingTable.has(key)) return false;
  try {
    const res = await sql.unsafe(
      `SELECT 1 FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'system' AND c.relname = 'realtime_policies' LIMIT 1`
    );
    if (Array.isArray(res) && res.length > 0) {
      ensured.add(key);
      return true;
    }
    missingTable.add(key);
    return false;
  } catch {
    missingTable.add(key);
    return false;
  }
}

/** Load all policies for a project into cache. */
export async function loadPolicies(
  sql: any,
  projectKey: string = DEFAULT_PROJECT_KEY,
): Promise<ProjectCache | null> {
  const existing = cache.get(projectKey);
  if (existing) return existing;

  const exists = await policiesTableExists(sql);
  if (!exists) return null;

  const rows = (await sql.unsafe(
    `SELECT id, target_type, target_name, subscribe_filter, events, required_role, auth_required
       FROM system.realtime_policies`,
  )) as RealtimePolicy[];

  const tables = new Map<string, RealtimePolicy>();
  const channels: RealtimePolicy[] = [];
  for (const row of rows) {
    if (row.target_type === "table") tables.set(row.target_name, row);
    else if (row.target_type === "channel") channels.push(row);
  }

  const entry: ProjectCache = { tables, channels, loadedAt: Date.now() };
  cache.set(projectKey, entry);
  return entry;
}

// ─── Channel pattern matching (LIKE semantics) ───────────────────────

/**
 * Match a channel name against a LIKE pattern (`%` = zero or more chars,
 * `_` = single char) — Postgres LIKE semantics. Returns the first
 * wildcard capture or `null` if no wildcard was present.
 *
 * We only capture the segment matching the FIRST `%` — good enough for the
 * common `chat:%` pattern. If more captures are needed later, extend.
 */
export function matchChannelPattern(channel: string, pattern: string): {
  matched: boolean;
  param?: string;
} {
  if (!pattern.includes("%") && !pattern.includes("_")) {
    return { matched: channel === pattern };
  }

  // Find first '%' → everything before is the prefix, we capture the rest
  const firstPercent = pattern.indexOf("%");
  let capture: string | undefined;
  if (firstPercent >= 0) {
    const prefix = pattern.slice(0, firstPercent).replace(/_/g, ".");
    const suffix = pattern.slice(firstPercent + 1);
    // Translate remaining suffix: % → .*, _ → .
    const suffixRegex = suffix
      .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
      .replace(/%/g, ".*")
      .replace(/_/g, ".");
    const prefixRegex = prefix.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp("^" + prefixRegex + "(.*?)" + suffixRegex + "$");
    const m = channel.match(re);
    if (!m) return { matched: false };
    capture = m[1];
    return { matched: true, param: capture };
  }

  // Only `_` in pattern
  const re = new RegExp(
    "^" + pattern.replace(/[.+?^${}()|[\]\\%]/g, "\\$&").replace(/_/g, ".") + "$",
  );
  return { matched: re.test(channel) };
}

// ─── Subscription check (the core of the new access control) ─────────

/**
 * Check whether a client is allowed to subscribe to `table`.
 * Returns the resolved filter (with placeholders substituted) for use
 * in row-level visibility checks.
 */
export async function checkTableSubscribe(
  sql: any,
  table: string,
  ctx: PolicyContext,
  projectKey: string = DEFAULT_PROJECT_KEY,
): Promise<PolicyCheckResult> {
  const snap = await loadPolicies(sql, projectKey);
  if (!snap) {
    return { allowed: false, reason: "POLICIES_TABLE_MISSING" };
  }

  const policy = snap.tables.get(table);
  if (!policy) {
    return {
      allowed: false,
      reason: `No realtime policy defined for table '${table}'. Declare it in dypai/realtime.yaml.`,
    };
  }

  if (policy.auth_required && (!ctx.userId || ctx.userId === "anonymous")) {
    return { allowed: false, reason: `Authentication required to subscribe to '${table}'.` };
  }

  if (policy.required_role && ctx.role !== policy.required_role && ctx.role !== "service_role") {
    return {
      allowed: false,
      reason: `Role '${policy.required_role}' required to subscribe to '${table}'.`,
    };
  }

  return {
    allowed: true,
    policy,
    resolvedFilter: resolvePlaceholders(policy.subscribe_filter, ctx),
  };
}

/**
 * Check whether a client is allowed to subscribe to `channel`.
 * First-match-wins across registered channel patterns; extracts and
 * returns the wildcard capture for use in filter placeholders.
 */
export async function checkChannelSubscribe(
  sql: any,
  channel: string,
  ctx: PolicyContext,
  projectKey: string = DEFAULT_PROJECT_KEY,
): Promise<PolicyCheckResult> {
  const snap = await loadPolicies(sql, projectKey);
  if (!snap) return { allowed: false, reason: "POLICIES_TABLE_MISSING" };

  for (const policy of snap.channels) {
    const m = matchChannelPattern(channel, policy.target_name);
    if (!m.matched) continue;

    if (policy.auth_required && (!ctx.userId || ctx.userId === "anonymous")) {
      return { allowed: false, reason: `Authentication required for channel '${channel}'.` };
    }
    if (policy.required_role && ctx.role !== policy.required_role && ctx.role !== "service_role") {
      return { allowed: false, reason: `Role '${policy.required_role}' required for channel '${channel}'.` };
    }

    const ctxWithCap = { ...ctx, channelParam: m.param };
    return {
      allowed: true,
      policy,
      resolvedFilter: resolvePlaceholders(policy.subscribe_filter, ctxWithCap),
      channelParam: m.param,
    };
  }

  return { allowed: false, reason: `No realtime policy matches channel '${channel}'.` };
}

// ─── Placeholder resolution ──────────────────────────────────────────

/**
 * Substitute ${current_user_id}, ${current_user_role}, ${channel_param}.
 * Values are shell-escaped for safe inclusion as string literals in SQL.
 * (Filter evaluation happens via set_config below, so most placeholders
 * remain textual — this is here so cache keys can include the resolved
 * form and debug-logs are readable.)
 */
export function resolvePlaceholders(
  filter: string | null,
  ctx: PolicyContext,
): string | null {
  if (!filter) return null;
  return filter
    .replace(/\$\{current_user_id\}/g, escapeSqlLiteral(ctx.userId || ""))
    .replace(/\$\{current_user_role\}/g, escapeSqlLiteral(ctx.role || ""))
    .replace(/\$\{channel_param\}/g, escapeSqlLiteral(ctx.channelParam || ""));
}

function escapeSqlLiteral(v: string): string {
  return "'" + String(v).replace(/'/g, "''") + "'";
}

// ─── Row-level filter evaluation ─────────────────────────────────────

/**
 * Evaluate a policy's subscribe_filter against a NEW-row payload.
 *
 * For simple equality filters (`column = ${current_user_id}`) we resolve
 * in-memory to avoid a DB round trip per notification. For complex
 * expressions we fall back to a transaction with `set_config` + a
 * `SELECT <filter>` evaluation — same pattern as Insforge.
 */
export async function recordMatchesFilter(
  sql: any,
  rawFilter: string | null,
  ctx: PolicyContext,
  record: Record<string, any> | null,
): Promise<boolean> {
  if (!rawFilter) return true;
  if (!record) return true;

  // Fast-path: `col = ${placeholder}` / `col = 'literal'` — a very common shape.
  const simple = tryEvaluateSimple(rawFilter, ctx, record);
  if (simple !== null) return simple;

  // Complex path: delegate to Postgres with SET LOCAL realtime.* vars.
  try {
    const result = await sql.begin(async (tx: any) => {
      await tx.unsafe(`SELECT set_config('realtime.user_id', $1, true)`, [ctx.userId || ""]);
      await tx.unsafe(`SELECT set_config('realtime.user_role', $1, true)`, [ctx.role || ""]);
      await tx.unsafe(`SELECT set_config('realtime.channel_param', $1, true)`, [ctx.channelParam || ""]);
      // Resolve placeholders so the filter text references session vars
      const sqlExpr = rawFilter
        .replace(/\$\{current_user_id\}/g, "current_setting('realtime.user_id', true)")
        .replace(/\$\{current_user_role\}/g, "current_setting('realtime.user_role', true)")
        .replace(/\$\{channel_param\}/g, "current_setting('realtime.channel_param', true)");
      // Evaluate against a row(jsonb) projection
      const rows = await tx.unsafe(
        `SELECT (${sqlExpr}) AS pass FROM jsonb_to_record($1::jsonb) AS record(${
          Object.keys(record)
            .map((k) => `"${k.replace(/"/g, '""')}" text`)
            .join(", ") || "dummy text"
        })`,
        [JSON.stringify(record)],
      );
      return rows?.[0]?.pass === true;
    });
    return !!result;
  } catch (err) {
    logger.debug("[RealtimePolicies] Filter eval failed, denying row:", err);
    return false;
  }
}

/**
 * Evaluate simple `col = X` or `col = Y AND col2 = Z` filters in memory.
 * Returns null if the filter is too complex to parse.
 */
function tryEvaluateSimple(
  filter: string,
  ctx: PolicyContext,
  record: Record<string, any>,
): boolean | null {
  // Only accept AND-joined equality clauses; anything else → bail.
  const normalized = filter.trim();
  if (/\bor\b|\blike\b|\bnot\b|\bin\b|\(|\)|>|<|!=/i.test(normalized)) {
    return null;
  }
  const parts = normalized.split(/\s+and\s+/i);
  for (const part of parts) {
    const m = part.match(/^\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*(.+?)\s*$/);
    if (!m) return null;
    const [, column, rhsRaw] = m;
    let rhs: string;
    if (/^\$\{current_user_id\}$/.test(rhsRaw)) rhs = ctx.userId || "";
    else if (/^\$\{current_user_role\}$/.test(rhsRaw)) rhs = ctx.role || "";
    else if (/^\$\{channel_param\}$/.test(rhsRaw)) rhs = ctx.channelParam || "";
    else if (/^'(.*)'$/.test(rhsRaw)) rhs = rhsRaw.slice(1, -1).replace(/''/g, "'");
    else return null; // unsupported RHS (number, bool, function) → defer to SQL
    if (String(record[column]) !== rhs) return false;
  }
  return true;
}

// ─── NOTIFY listener for cross-pod cache invalidation ────────────────

let listenerInstalled = false;

export async function startPolicyChangeListener(sql: any): Promise<void> {
  if (listenerInstalled) return;
  try {
    await sql.listen("realtime_policies_changed", (_payload: string) => {
      // Invalidate everything — simpler and correct
      invalidatePolicyCache();
    });
    listenerInstalled = true;
    logger.info("[RealtimePolicies] LISTEN realtime_policies_changed active");
  } catch (err: any) {
    logger.debug("[RealtimePolicies] Could not start LISTEN on policies:", err?.message || err);
  }
}

// Exported for tests
export const _internals = {
  tryEvaluateSimple,
  cache,
  ensured,
  missingTable,
};
