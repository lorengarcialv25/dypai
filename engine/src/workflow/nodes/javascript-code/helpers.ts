/**
 * Phase 2 Helpers — Infrastructure functions injected into the JS Code Node sandbox.
 *
 * These functions run OUTSIDE the VM (in the engine process) but are callable
 * from user code inside the sandbox. They provide controlled access to:
 *   - db: Project database (parameterized queries only)
 *   - http: External HTTP requests (internal IPs blocked)
 *   - dypai: Call other endpoints/workflows
 *   - storage: Read/write project files
 */

import type { Sql } from "postgres";
import { isBlockedHost, assertSafeUrlTarget } from "../../../core/net-guard";
import { StorageClient } from "../../../core/storage";
import { typeBindValuesAuto, detectCastedBindIndices, detectCastedBindTypes } from "../../sql/typed-binds";
import { assertUserSqlAllowed, runUserSql } from "../../sql/sql-guard";
import { noteTenantSqlError, resolveClientSql } from "../../../core/project-sql-role";
// Orchestrator, config, and logger are imported LAZILY inside dypai.run()
// to avoid loading security.ts at module parse time (breaks tests without JWT env vars).

// ─── Types ───────────────────────────────────────────────────────────

export interface HelpersConfig {
  sql: Sql;
  /**
   * Where ctx.db SQL comes from, for the SQL-role logs: "code_node.db" (in
   * process), "compute_rpc.db", "cf_rpc.db". Every surface runs on the
   * project's SQL role when PROJECT_SQL_ROLE_MODE=enforce.
   */
  dbSurface?: string;
  storageClient: StorageClient;
  /** Current user context — needed for dypai.run() auth propagation */
  currentUser?: Record<string, any>;
  /** Shared workflow abort signal */
  abortSignal?: AbortSignal;
  /** Current depth for anti-recursion tracking */
  depth?: number;
  /** Current workflow stack for circular dependency detection */
  workflowStack?: string[];
}

export interface SandboxHelpers {
  db: SandboxDbHelper;
  http: SandboxHttpHelper;
  dypai: SandboxDypaiHelper;
  storage: SandboxStorageHelper;
}

function getAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  return new Error("Workflow execution was aborted.");
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw getAbortError(signal);
}

function bindAbortSignal(controller: AbortController, signal?: AbortSignal): () => void {
  if (!signal) return () => {};

  const onAbort = () => controller.abort(getAbortError(signal));
  if (signal.aborted) {
    onAbort();
    return () => {};
  }

  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

// ═══════════════════════════════════════════════════════════════════════
// DB Helper
// ═══════════════════════════════════════════════════════════════════════

/** Schemas that user code can NEVER access (not even read) */
const FULLY_BLOCKED_SCHEMAS = new Set([
  "auth", "extensions", "pg_catalog", "information_schema", "pg_toast",
]);

/** Schemas that user code can READ but not WRITE */
const READ_ONLY_SCHEMAS = new Set([
  "system", "storage",
]);

/**
 * Tables inside otherwise-readable schemas that user code can NEVER access —
 * not even via SELECT. `system.credentials` holds the encrypted credential
 * blobs for the project's integrations (Slack, DB connections, OAuth, …);
 * exposing them from user JS code lets a workflow harvest every secret even
 * though the values are ciphertext.
 */
const BLOCKED_TABLE_RE = /\bsystem\s*\.\s*credentials\b/i;

/** SQL statements that modify data */
const WRITE_PATTERNS = /^\s*(insert|update|delete|drop|alter|truncate|create|grant|revoke)\b/i;

/**
 * Normalize SQL for *detection only* (never for execution). Strips constructs an
 * attacker uses to hide a schema/table reference from a naive substring match:
 *   - line (`-- …`) and block (`/* … *​/`) comments → `system./**​/credentials`
 *   - single-quoted string literals → avoids false positives on literals
 *   - double-quoted identifier quoting → `"system"."credentials"` becomes bare
 *   - collapses whitespace and lowercases → `system . credentials`
 * After this, `system.credentials` / `auth.users` / etc. cannot be obfuscated
 * with quotes/comments/whitespace and still slip past the checks below.
 */
function normalizeForDetection(query: string): string {
  return query
    .replace(/\/\*[\s\S]*?\*\//g, " ")   // block comments
    .replace(/--[^\n]*/g, " ")            // line comments
    .replace(/'(?:[^']|'')*'/g, "''")     // single-quoted string literals
    .replace(/"/g, "")                     // double-quote identifier quoting
    .replace(/\s+/g, " ")
    .toLowerCase()
    .trim();
}

function assertSafeQuery(query: string): void {
  const normalized = normalizeForDetection(query);

  // Block SET search_path
  if (/\bset\b.*\bsearch_path\b/i.test(normalized)) {
    throw new Error("SET search_path is not allowed.");
  }

  // Block DDL statements outright
  if (/^\s*(create|drop|alter|truncate|grant|revoke)\b/i.test(normalized)) {
    throw new Error("DDL statements (CREATE, DROP, ALTER, TRUNCATE, GRANT, REVOKE) are not allowed.");
  }

  // Sensitive tables: no access at all, even SELECT (credential blobs).
  if (BLOCKED_TABLE_RE.test(normalized)) {
    throw new Error("Access to 'system.credentials' is not allowed.");
  }

  // Check all schema references in the query
  const allBlocked = new Set([...FULLY_BLOCKED_SCHEMAS, ...READ_ONLY_SCHEMAS]);
  for (const schema of allBlocked) {
    const schemaPattern = new RegExp(`\\b${schema}\\s*\\.`, "i");
    if (!schemaPattern.test(normalized)) continue;

    // Fully blocked schemas: no access at all
    if (FULLY_BLOCKED_SCHEMAS.has(schema)) {
      throw new Error(`Access to schema '${schema}' is not allowed.`);
    }

    // Read-only schemas: allow SELECT, block writes
    if (READ_ONLY_SCHEMAS.has(schema) && WRITE_PATTERNS.test(normalized)) {
      throw new Error(`Write access to schema '${schema}' is not allowed. Only SELECT is permitted.`);
    }
  }
}

interface SelectOptions {
  columns?: string[];
  where?: Record<string, unknown>;
  limit?: number;
  offset?: number;
  order_by?: string;
  order?: "ASC" | "DESC";
}

export interface SandboxDbHelper {
  query: (sql: string, params?: unknown[]) => Promise<unknown[]>;
  select: (table: string, options?: SelectOptions) => Promise<unknown[]>;
  insert: (table: string, data: Record<string, unknown> | Record<string, unknown>[]) => Promise<unknown[]>;
  update: (table: string, data: Record<string, unknown>, where: Record<string, unknown>) => Promise<unknown[]>;
  delete: (table: string, where: Record<string, unknown>) => Promise<unknown[]>;
}

/**
 * Safe identifier quoting for use with sql.unsafe().
 * Only allows alphanumeric + underscore identifiers (same validation as getTableRef in dypai-database).
 * Returns a double-quoted identifier string safe for interpolation into SQL.
 */
const SAFE_IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function quoteIdentifier(name: string): string {
  if (!name || typeof name !== "string") throw new Error("Invalid identifier: empty or not a string.");
  if (!SAFE_IDENTIFIER.test(name)) {
    throw new Error(`Invalid identifier "${name}". Only letters, numbers, and underscores are allowed.`);
  }
  // Double-quote to handle reserved words safely
  return `"${name}"`;
}

function createDbHelper(platformSql: Sql, surface = "code_node.db"): SandboxDbHelper {
  const QUERY_TIMEOUT = 10_000; // 10 seconds
  const runUnsafeQuery = async (queryStr: string, params: unknown[] = []): Promise<unknown[]> => {
    // Customer-written SQL: on the project's SQL role in enforce mode (fails
    // closed when that role is unavailable), on `platformSql` otherwise.
    const route = await resolveClientSql(platformSql, surface).catch((error) => {
      noteTenantSqlError({ sql: platformSql, role: "tenant" }, surface, error, queryStr);
      throw error;
    });
    const sql = route.sql;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Database query exceeded ${QUERY_TIMEOUT}ms.`));
      }, QUERY_TIMEOUT);
    });

    // Type binds with `typeBindValuesAuto` (Layer 2): DESCRIBE protocol as
    // primary source of truth, shape detection as fallback. We honor any
    // user-written `$N::cast` in the raw SQL (the JS sandbox doesn't go
    // through `processRuntimePlaceholders`, so we detect casts here).
    const skipIndices = detectCastedBindIndices(queryStr);
    const castTypes = detectCastedBindTypes(queryStr);
    const typedParams = await typeBindValuesAuto(sql, queryStr, params, skipIndices, castTypes);
    // One statement per call: without binds this would otherwise use the simple
    // protocol, where `SELECT 1; <anything>` runs both.
    const queryPromise = runUserSql(sql, queryStr, typedParams as any[]).then((result: any) => {
      route.shadow?.statement(queryStr, typedParams);
      return Array.from(result);
    });

    try {
      return await Promise.race([queryPromise, timeoutPromise]);
    } catch (error) {
      noteTenantSqlError(route, surface, error, queryStr);
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  return {
    async query(queryStr: string, params: unknown[] = []): Promise<unknown[]> {
      if (!queryStr || typeof queryStr !== "string") throw new Error("db.query() requires a SQL string.");
      assertSafeQuery(queryStr);
      // The connection is a cluster superuser in pool mode: reject what only a
      // superuser can do (COPY PROGRAM, DO, extensions, roles, server files…).
      assertUserSqlAllowed(queryStr, { surface: "code_node.db.query", profile: "tenant" });

      // JSON.stringify turns an omitted array slot into null. Compute/CF
      // harnesses therefore send [query, null] for ctx.db.query(query).
      // Preserve the public optional-params contract at this RPC boundary.
      if (params == null) params = [];
      if (!Array.isArray(params)) throw new Error("db.query() params must be an array.");

      return runUnsafeQuery(queryStr, params);
    },

    async select(table: string, options: SelectOptions = {}): Promise<unknown[]> {
      if (!table || typeof table !== "string") throw new Error("db.select() requires a table name.");
      assertSafeQuery(`SELECT FROM ${table}`);

      const quotedTable = quoteIdentifier(table);
      const cols = options.columns?.length
        ? options.columns.map(c => quoteIdentifier(c)).join(", ")
        : "*";

      let queryStr = `SELECT ${cols} FROM ${quotedTable}`;
      const params: unknown[] = [];

      if (options.where && Object.keys(options.where).length > 0) {
        const conditions = Object.entries(options.where).map(([key, value], i) => {
          params.push(value);
          return `${quoteIdentifier(key)} = $${i + 1}`;
        });
        queryStr += ` WHERE ${conditions.join(" AND ")}`;
      }

      if (options.order_by) {
        const dir = options.order === "DESC" ? "DESC" : "ASC";
        queryStr += ` ORDER BY ${quoteIdentifier(options.order_by)} ${dir}`;
      }

      const limit = Math.min(Math.max(options.limit ?? 100, 1), 10000);
      const offset = Math.max(options.offset ?? 0, 0);
      queryStr += ` LIMIT ${limit} OFFSET ${offset}`;

      return runUnsafeQuery(queryStr, params);
    },

    async insert(table: string, data: Record<string, unknown> | Record<string, unknown>[]): Promise<unknown[]> {
      if (!table || typeof table !== "string") throw new Error("db.insert() requires a table name.");
      assertSafeQuery(`INSERT INTO ${table}`);

      const rows = Array.isArray(data) ? data : [data];
      if (rows.length === 0) throw new Error("db.insert() requires at least one row.");

      const columns = Object.keys(rows[0]);
      if (columns.length === 0) throw new Error("db.insert() requires at least one column.");

      const quotedTable = quoteIdentifier(table);
      const quotedCols = columns.map(c => quoteIdentifier(c)).join(", ");

      const placeholders = rows.map((_, rowIdx) => {
        const rowPlaceholders = columns.map((_, colIdx) => `$${rowIdx * columns.length + colIdx + 1}`);
        return `(${rowPlaceholders.join(", ")})`;
      });

      const values = rows.flatMap((row) => columns.map((col) => row[col]));
      const queryStr = `INSERT INTO ${quotedTable} (${quotedCols}) VALUES ${placeholders.join(", ")} RETURNING *`;

      return runUnsafeQuery(queryStr, values);
    },

    async update(table: string, data: Record<string, unknown>, where: Record<string, unknown>): Promise<unknown[]> {
      if (!table || typeof table !== "string") throw new Error("db.update() requires a table name.");
      assertSafeQuery(`UPDATE ${table}`);
      if (!where || Object.keys(where).length === 0) throw new Error("db.update() requires a WHERE clause to prevent accidental full-table updates.");
      if (!data || Object.keys(data).length === 0) throw new Error("db.update() requires data to update.");

      const params: unknown[] = [];
      let paramIdx = 1;

      const setClauses = Object.entries(data).map(([key, value]) => {
        params.push(value);
        return `${quoteIdentifier(key)} = $${paramIdx++}`;
      });

      const whereClauses = Object.entries(where).map(([key, value]) => {
        params.push(value);
        return `${quoteIdentifier(key)} = $${paramIdx++}`;
      });

      const queryStr = `UPDATE ${quoteIdentifier(table)} SET ${setClauses.join(", ")} WHERE ${whereClauses.join(" AND ")} RETURNING *`;
      return runUnsafeQuery(queryStr, params);
    },

    async delete(table: string, where: Record<string, unknown>): Promise<unknown[]> {
      if (!table || typeof table !== "string") throw new Error("db.delete() requires a table name.");
      assertSafeQuery(`DELETE FROM ${table}`);
      if (!where || Object.keys(where).length === 0) throw new Error("db.delete() requires a WHERE clause to prevent accidental full-table deletes.");

      const params: unknown[] = [];
      const whereClauses = Object.entries(where).map(([key, value], i) => {
        params.push(value);
        return `${quoteIdentifier(key)} = $${i + 1}`;
      });

      const queryStr = `DELETE FROM ${quoteIdentifier(table)} WHERE ${whereClauses.join(" AND ")} RETURNING *`;
      return runUnsafeQuery(queryStr, params);
    },
  };
}

// ═══════════════════════════════════════════════════════════════════════
// HTTP Helper
// ═══════════════════════════════════════════════════════════════════════

// The SSRF rules (blocked ranges, cluster names, DNS check) live in
// core/net-guard.ts so every node that opens a connection shares them.

const HTTP_TIMEOUT = 30_000;
const MAX_RESPONSE_SIZE = 5 * 1024 * 1024; // 5MB

export interface SandboxHttpHelper {
  get: (url: string, options?: HttpOptions) => Promise<unknown>;
  post: (url: string, body?: unknown, options?: HttpOptions) => Promise<unknown>;
  put: (url: string, body?: unknown, options?: HttpOptions) => Promise<unknown>;
  patch: (url: string, body?: unknown, options?: HttpOptions) => Promise<unknown>;
  delete: (url: string, options?: HttpOptions) => Promise<unknown>;
}

interface HttpOptions {
  headers?: Record<string, string>;
  query?: Record<string, string>;
  timeout?: number;
  /**
   * `auto` (por defecto) decodifica el cuerpo como texto e intenta JSON.
   * `bytes` NO decodifica: devuelve el cuerpo en base64.
   *
   * Sin esto, un cuerpo binario pasa por `response.text()` y los bytes
   * inválidos en UTF-8 se sustituyen — se corrompe sin aviso y sin vuelta
   * atrás. Es lo que rompe descargar un PDF o un informe comprimido. DYP-277.
   */
  responseType?: "auto" | "bytes";
}

function createHttpHelper(abortSignal?: AbortSignal): SandboxHttpHelper {
  async function doRequest(method: string, url: string, body?: unknown, options?: HttpOptions): Promise<unknown> {
    throwIfAborted(abortSignal);
    if (!url || typeof url !== "string") throw new Error(`http.${method.toLowerCase()}() requires a URL.`);

    // Normalize URL
    let fullUrl = url;
    if (!fullUrl.startsWith("http://") && !fullUrl.startsWith("https://")) {
      fullUrl = `https://${fullUrl}`;
    }

    const parsed = new URL(fullUrl);

    await assertSafeUrlTarget(parsed);

    // Append query params
    if (options?.query) {
      for (const [key, value] of Object.entries(options.query)) {
        parsed.searchParams.append(key, value);
      }
    }

    const timeout = Math.min(options?.timeout ?? HTTP_TIMEOUT, HTTP_TIMEOUT);
    const controller = new AbortController();
    const cleanupAbortBinding = bindAbortSignal(controller, abortSignal);
    const timer = setTimeout(() => controller.abort(), timeout);

    try {
      const fetchOptions: RequestInit = {
        method,
        headers: {
          "Accept": "application/json",
          ...(options?.headers || {}),
        },
        redirect: "manual",
        signal: controller.signal,
      };

      if (body !== undefined && method !== "GET" && method !== "HEAD") {
        if (typeof body === "string") {
          fetchOptions.body = body;
        } else {
          fetchOptions.body = JSON.stringify(body);
          (fetchOptions.headers as Record<string, string>)["Content-Type"] = "application/json";
        }
      }

      const response = await fetch(parsed.toString(), fetchOptions);

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (location) {
          const redirectUrl = new URL(location, parsed);
          await assertSafeUrlTarget(redirectUrl);
        }
        throw new Error("HTTP redirects are not allowed from sandboxed code.");
      }

      // Check response size via Content-Length header
      const contentLength = parseInt(response.headers.get("content-length") || "0", 10);
      if (contentLength > MAX_RESPONSE_SIZE) {
        throw new Error(`Response too large (${(contentLength / 1024 / 1024).toFixed(1)}MB). Maximum is 5MB.`);
      }

      const commonFields = {
        status: response.status,
        ok: response.ok,
        headers: Object.fromEntries(response.headers.entries()),
      };

      if (options?.responseType === "bytes") {
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.byteLength > MAX_RESPONSE_SIZE) {
          throw new Error(
            `Response too large (${(buffer.byteLength / 1024 / 1024).toFixed(1)}MB). Maximum is 5MB.`,
          );
        }
        return {
          ...commonFields,
          // base64 porque el resultado viaja como JSON hasta el isolate. El
          // consumidor natural es ctx.compress.gunzip(), que acepta esta misma
          // cadena sin conversiones por medio.
          body: buffer.toString("base64"),
          encoding: "base64",
          bytes: buffer.byteLength,
        };
      }

      const text = await response.text();
      if (text.length > MAX_RESPONSE_SIZE) {
        throw new Error(`Response too large (${(text.length / 1024 / 1024).toFixed(1)}MB). Maximum is 5MB.`);
      }

      // Try to parse as JSON
      let responseBody: unknown;
      try {
        responseBody = JSON.parse(text);
      } catch {
        responseBody = text;
      }

      return { ...commonFields, body: responseBody };
    } catch (err: any) {
      if (abortSignal?.aborted) {
        throw getAbortError(abortSignal);
      }
      if (err.name === "AbortError") {
        throw new Error(`HTTP request timed out after ${timeout}ms.`);
      }
      throw new Error(`HTTP request failed: ${err.message}`);
    } finally {
      clearTimeout(timer);
      cleanupAbortBinding();
    }
  }

  return {
    get: (url, options) => doRequest("GET", url, undefined, options),
    post: (url, body, options) => doRequest("POST", url, body, options),
    put: (url, body, options) => doRequest("PUT", url, body, options),
    patch: (url, body, options) => doRequest("PATCH", url, body, options),
    delete: (url, options) => doRequest("DELETE", url, undefined, options),
  };
}

// ═══════════════════════════════════════════════════════════════════════
// DYPAI Helper (call other endpoints)
// ═══════════════════════════════════════════════════════════════════════

const MAX_DYPAI_DEPTH = 3;

export interface SandboxDypaiHelper {
  run: (endpointName: string, data?: unknown) => Promise<unknown>;
}

function createDypaiHelper(
  sql: Sql,
  currentUser?: Record<string, any>,
  depth: number = 0,
  workflowStack: string[] = [],
  abortSignal?: AbortSignal,
): SandboxDypaiHelper {
  return {
    async run(endpointName: string, data?: unknown): Promise<unknown> {
      throwIfAborted(abortSignal);
      if (!endpointName || typeof endpointName !== "string") {
        throw new Error("dypai.run() requires an endpoint name.");
      }

      // Anti-recursion: depth limit
      if (depth >= MAX_DYPAI_DEPTH) {
        throw new Error(
          `dypai.run() depth limit reached (max ${MAX_DYPAI_DEPTH}). ` +
          `This prevents infinite recursion between endpoints.`,
        );
      }

      // Lookup endpoint by name
      const [endpoint] = await sql`
        SELECT id, name, workflow, workflow_source, workflow_registry_versions, workflow_code, is_active
        FROM system.endpoints
        WHERE name = ${endpointName} AND is_active = true
      `;

      if (!endpoint) {
        throw new Error(`Endpoint '${endpointName}' not found or is inactive.`);
      }

      // Anti-recursion: circular dependency detection
      if (workflowStack.includes(endpoint.id)) {
        throw new Error(
          `Circular dependency detected: '${endpointName}' is already in the execution chain ` +
          `(${workflowStack.join(" → ")} → ${endpoint.id}).`,
        );
      }

      // Lazy imports to avoid loading security.ts at module parse time
      const { getSettings } = await import("../../../core/config");
      const { Orchestrator } = await import("../../orchestrator");
      const { logger } = await import("../../../core/logger");

      const settings = getSettings();
      const orchestrator = Orchestrator.getInstance();

      // Build child user context (same pattern as AI agent tools).
      // Compute ownership must follow the CHILD endpoint: a plain spread would
      // inherit the caller's artifact_endpoint_id and every artifact-bound node
      // in the callee would 403 against its own manifest.
      const { buildTriggerIdentity } = await import("../../execution-identity");
      const childUser: Record<string, any> = buildTriggerIdentity({
        base: {
          ...(currentUser || {}),
          agent_workflow_depth: depth + 1,
          agent_workflow_stack: [...workflowStack, currentUser?.workflow_id].filter(Boolean),
        },
        artifactEndpointId: endpoint.name,
        endpointName: endpoint.name,
        triggerSource: "js_code_node",
        workflowId: endpoint.id,
      }) as Record<string, any>;

      logger.info(
        `[JSCode dypai.run] Executing '${endpointName}' (depth=${depth + 1}), ` +
        `user_id: ${childUser.id || "anonymous"}`,
      );

      // Security: strip user identity fields from input data.
      // The real user identity comes from childUser (JWT), not from input.
      const sanitizedData = { ...(data as any ?? {}) };
      delete sanitizedData.user_id;
      delete sanitizedData.current_user_id;
      delete sanitizedData.current_user;

      const result = await orchestrator.executeWorkflow(
        (await import("../../../core/workflow-executable")).getEndpointExecutableWorkflow(endpoint),
        sanitizedData,
        childUser,
        (await import("../../../core/current-project")).currentProjectId(),
        endpoint.id,
        { abortSignal }
      );

      logger.info(
        `[JSCode dypai.run] '${endpointName}' completed. ` +
        `Result type: ${Array.isArray(result) ? `array[${result.length}]` : typeof result}`,
      );

      return result;
    },
  };
}

// ═══════════════════════════════════════════════════════════════════════
// Storage Helper
// ═══════════════════════════════════════════════════════════════════════

export interface SandboxStorageHelper {
  read: (bucket: string, path: string, options?: { responseType?: "auto" | "bytes" }) => Promise<string>;
  list: (bucket: string, prefix?: string, limit?: number) => Promise<unknown>;
  getUrl: (bucket: string, path: string, expiresMinutes?: number) => Promise<string>;
  delete: (bucket: string, path: string) => Promise<void>;
  upload: (bucket: string, filename: string, content: string, contentType?: string) => Promise<unknown>;
}

function createStorageHelper(storageClient: StorageClient): SandboxStorageHelper {
  return {
    async read(
      bucket: string,
      path: string,
      options?: { responseType?: "auto" | "bytes" },
    ): Promise<string> {
      if (!bucket || !path) throw new Error("storage.read() requires bucket and path.");
      const signData = await storageClient.signDownload(bucket, path, 5, false) as any;
      const response = await fetch(signData.signed_url);
      if (!response.ok) throw new Error(`Failed to read file: ${response.status}`);
      // Mismo motivo que en ctx.http: `text()` sobre bytes binarios los sustituye
      // sin aviso. Un fichero leído así no se puede recuperar. DYP-277.
      if (options?.responseType === "bytes") {
        return Buffer.from(await response.arrayBuffer()).toString("base64");
      }
      return response.text();
    },

    async list(bucket: string, prefix?: string, limit: number = 100): Promise<unknown> {
      if (!bucket) throw new Error("storage.list() requires a bucket name.");
      return storageClient.listObjects(bucket, prefix, Math.min(limit, 1000));
    },

    async getUrl(bucket: string, path: string, expiresMinutes: number = 15): Promise<string> {
      if (!bucket || !path) throw new Error("storage.getUrl() requires bucket and path.");
      const result = await storageClient.signDownload(bucket, path, expiresMinutes, true) as any;
      return result.signed_url;
    },

    async delete(bucket: string, path: string): Promise<void> {
      if (!bucket || !path) throw new Error("storage.delete() requires bucket and path.");
      await storageClient.deleteObject(bucket, path);
    },

    async upload(bucket: string, filename: string, content: string, contentType: string = "text/plain"): Promise<unknown> {
      if (!bucket || !filename || content === undefined) {
        throw new Error("storage.upload() requires bucket, filename, and content.");
      }
      return storageClient.uploadFile(bucket, filename, content, contentType);
    },
  };
}

// ═══════════════════════════════════════════════════════════════════════
// Rate Limiter — prevents abuse within a single execution
// ═══════════════════════════════════════════════════════════════════════

const DEFAULT_LIMITS = {
  db: 100,
  http: 20,
  storage: 50,
  dypai: 10,
};

export type HelperLimits = typeof DEFAULT_LIMITS;

/**
 * Stable error contract for a helper ceiling. Callers can distinguish this
 * from a provider timeout/DNS failure without parsing a localized message.
 */
export class HelperBudgetExhaustedError extends Error {
  readonly code = "BUDGET_EXHAUSTED" as const;

  constructor(
    readonly helper: string,
    readonly limit: number,
    readonly used: number,
  ) {
    super(
      `Rate limit exceeded: ${helper} helper allows max ${limit} calls per execution (called ${used} times). ` +
      "Break your logic into multiple workflow steps if you need more.",
    );
    this.name = "HelperBudgetExhaustedError";
  }
}

function withRateLimit<T extends object>(
  helper: T,
  name: string,
  maxCalls: number,
  abortSignal?: AbortSignal,
): T {
  let callCount = 0;
  const proxy: Record<string, (...args: unknown[]) => unknown> = {};

  for (const [method, fn] of Object.entries(helper as Record<string, (...args: unknown[]) => unknown>)) {
    proxy[method] = (...args: unknown[]) => {
      throwIfAborted(abortSignal);
      callCount++;
      if (callCount > maxCalls) {
        throw new HelperBudgetExhaustedError(name, maxCalls, callCount);
      }
      return fn(...args);
    };
  }

  return proxy as T;
}

// ═══════════════════════════════════════════════════════════════════════
// Factory — creates all helpers from engine context
// ═══════════════════════════════════════════════════════════════════════

export function createSandboxHelpers(
  config: HelpersConfig,
  limits: Partial<HelperLimits> = {},
): SandboxHelpers {
  const l = { ...DEFAULT_LIMITS, ...limits };
  return {
    db: withRateLimit(createDbHelper(config.sql, config.dbSurface), "db", l.db, config.abortSignal),
    http: withRateLimit(createHttpHelper(config.abortSignal), "http", l.http, config.abortSignal),
    dypai: withRateLimit(
      createDypaiHelper(
        config.sql,
        config.currentUser,
        config.depth ?? 0,
        config.workflowStack ?? [],
        config.abortSignal
      ),
      "dypai",
      l.dypai,
      config.abortSignal,
    ),
    storage: withRateLimit(createStorageHelper(config.storageClient), "storage", l.storage, config.abortSignal),
  };
}

/** Exported for testing */
export { isBlockedHost, assertSafeUrlTarget, assertSafeQuery, quoteIdentifier, FULLY_BLOCKED_SCHEMAS, READ_ONLY_SCHEMAS };
