/**
 * userLog — Emits structured JSON logs with scope:"user" to stderr.
 * The API filters by this scope to show only user-relevant logs.
 * All messages in English.
 *
 * Output format (one JSON line per log):
 * {"scope":"user","level":"info","cat":"endpoint","msg":"...","ts":"2026-02-13T..."}
 *
 * Persistence:
 * - `info` logs: stdout only (kept in pod logs while alive). Too noisy to DB.
 * - `warn` / `error` logs: ALSO buffered to `metrics-db.engine_logs` so the
 *   MCP / dashboard can query historical errors. Project context is read
 *   from AsyncLocalStorage (set by the project middleware on every request).
 */

import { requestProjectIdStorage, requestDraftModeStorage } from "./db";
import { engineLogPersister } from "./engineLogPersister";
import { databaseInfrastructureCause } from "./database-infrastructure-error";

export type UserLogLevel = "info" | "warn" | "error";
export type UserLogCategory =
  | "endpoint"
  | "workflow"
  | "node"
  | "credential"
  | "ai"
  | "database"
  | "storage"
  | "email"
  | "rate_limit"
  | "auth"
  | "http";

interface UserLogOptions {
  level: UserLogLevel;
  cat: UserLogCategory;
  msg: string;
  meta?: Record<string, any>;
}

function userLog(opts: UserLogOptions): void {
  const ts = new Date();
  const entry = {
    scope: "user",
    level: opts.level,
    cat: opts.cat,
    msg: opts.msg,
    ts: ts.toISOString(),
    ...(opts.meta && { meta: opts.meta }),
  };
  console.error(JSON.stringify(entry));

  // Persist warn/error to metrics-db for historical debugging.
  // info stays in stdout only.
  if (opts.level === "info") return;

  const projectId = typeof requestProjectIdStorage?.getStore === "function"
    ? requestProjectIdStorage.getStore()
    : null;
  if (!projectId) return; // log not bound to any request → skip persistence

  const meta = opts.meta || {};
  // Workers (cron / webhook scheduled / telegram) don't set the draftMode
  // store — they always run against live, so undefined → "live".
  const environment: "live" | "draft" =
    typeof requestDraftModeStorage?.getStore === "function" && requestDraftModeStorage.getStore() === true
      ? "draft"
      : "live";

  engineLogPersister.enqueue({
    time: ts,
    project_id: projectId,
    execution_id: typeof meta.execution_id === "string" ? meta.execution_id : null,
    request_id: typeof meta.request_id === "string" ? meta.request_id : null,
    endpoint_name: typeof meta.endpoint === "string" ? meta.endpoint : null,
    level: opts.level,
    cat: opts.cat,
    msg: opts.msg,
    meta: opts.meta || null,
    environment,
  });
}

function databaseFailureMeta(error: unknown) {
  const nested = error && typeof error === "object" ? (error as { cause?: unknown }).cause : undefined;
  const cause = databaseInfrastructureCause(error) || databaseInfrastructureCause(nested);
  if (!cause || (cause.code !== "DB_CONNECTION_LIMIT" && cause.code !== "DB_POOL_TIMEOUT")) return {};
  const { code, origin, helper, operation } = cause;
  return { code, cause: { code, origin, helper, operation } };
}

function getNodeDisplayName(meta: Record<string, any>): string {
  return meta.node_label || meta.node_id || meta.node_type || "unknown";
}

function filterNodeMeta(meta: Record<string, any>): Record<string, any> {
  const allowedKeys = [
    "execution_id",
    "workflow_id",
    "node_id",
    "node_type",
    "node_label",
    "duration_ms",
    "category",
    "operation",
    "table",
    "schema",
    "provider",
    "model",
    "method",
    "url",
    "status_code",
    "status_text",
    "bucket",
    "path",
    "filename",
    "recipients",
    "usage",
    "limit",
    "result_count",
    "retry_count",
    "error_type",
    "query_preview",
  ];

  return Object.fromEntries(
    Object.entries(meta).filter(([key, value]) => allowedKeys.includes(key) && value !== undefined && value !== null)
  );
}

// ─── Endpoint ────────────────────────────────────────────────

export const userLogEndpoint = {
  invoked(method: string, endpointName: string, authMethod: string, userId?: string) {
    userLog({
      level: "info",
      cat: "endpoint",
      msg: `▶ ${method} /${endpointName} invoked (auth: ${authMethod}${userId && userId !== "anonymous" ? `, user: ${userId.slice(0, 8)}...` : ""})`,
      meta: { method, endpoint: endpointName, auth_method: authMethod, user_id: userId },
    });
  },

  completed(method: string, endpointName: string, status: number, durationMs: number) {
    const level: UserLogLevel = status >= 500 ? "error" : status >= 400 ? "warn" : "info";
    userLog({
      level,
      cat: "endpoint",
      msg: `${status >= 400 ? "✗" : "✓"} ${method} /${endpointName} → ${status} (${durationMs}ms)`,
      meta: { method, endpoint: endpointName, status, duration_ms: durationMs },
    });
  },

  notFound(endpointName: string) {
    userLog({
      level: "warn",
      cat: "endpoint",
      msg: `✗ Endpoint '/${endpointName}' not found. Ensure the endpoint is published.`,
    });
  },

  authRequired(endpointName: string) {
    userLog({
      level: "warn",
      cat: "auth",
      msg: `✗ Authentication required for /${endpointName}. Send a valid JWT or API Key.`,
    });
  },

  accessDenied(endpointName: string, role: string) {
    userLog({
      level: "warn",
      cat: "auth",
      msg: `✗ Access denied to /${endpointName}. Role '${role}' has no permission. Check the endpoint role configuration.`,
    });
  },
};

// ─── Workflow ─────────────────────────────────────────────────

export const userLogWorkflow = {
  started(workflowId: string, endpointName?: string) {
    const via = endpointName ? ` (via /${endpointName})` : "";
    userLog({
      level: "info",
      cat: "workflow",
      msg: `▶ Workflow started${via}`,
      meta: { workflow_id: workflowId, endpoint: endpointName },
    });
  },

  completed(workflowId: string, durationMs: number, nodeCount?: number) {
    userLog({
      level: "info",
      cat: "workflow",
      msg: `✓ Workflow completed in ${durationMs}ms${nodeCount ? ` (${nodeCount} nodes)` : ""}`,
      meta: { workflow_id: workflowId, duration_ms: durationMs, nodes: nodeCount },
    });
  },

  failed(workflowId: string, errorMessage: string, durationMs: number, error?: unknown) {
    userLog({
      level: "error",
      cat: "workflow",
      msg: `✗ Workflow failed after ${durationMs}ms: ${errorMessage}`,
      meta: { workflow_id: workflowId, duration_ms: durationMs, ...databaseFailureMeta(error) },
    });
  },

  timeout(workflowId: string, timeoutSeconds: number) {
    userLog({
      level: "error",
      cat: "workflow",
      msg: `✗ Workflow exceeded time limit of ${timeoutSeconds}s. Consider optimizing steps or increasing the timeout.`,
      meta: { workflow_id: workflowId, timeout_s: timeoutSeconds },
    });
  },

  stepLimitExceeded(maxSteps: number) {
    userLog({
      level: "error",
      cat: "workflow",
      msg: `✗ Workflow exceeded limit of ${maxSteps} steps. Check for infinite loops.`,
    });
  },
};

// ─── Node Activity ────────────────────────────────────────────

export const userLogNode = {
  started(meta: Record<string, any>) {
    const safeMeta = filterNodeMeta(meta);
    userLog({
      level: "info",
      cat: "node",
      msg: `▶ Node '${getNodeDisplayName(safeMeta)}' started`,
      meta: safeMeta,
    });
  },

  completed(meta: Record<string, any>) {
    const safeMeta = filterNodeMeta(meta);
    const duration = safeMeta.duration_ms ? ` in ${safeMeta.duration_ms}ms` : "";
    userLog({
      level: "info",
      cat: "node",
      msg: `✓ Node '${getNodeDisplayName(safeMeta)}' completed${duration}`,
      meta: safeMeta,
    });
  },

  failed(meta: Record<string, any>, errorMessage: string, error?: unknown) {
    const safeMeta = filterNodeMeta(meta);
    userLog({
      level: "error",
      cat: "node",
      msg: `✗ Node '${getNodeDisplayName(safeMeta)}' failed: ${errorMessage}`,
      meta: { ...safeMeta, ...databaseFailureMeta(error) },
    });
  },

  /** Aviso de un nodo que NO falló. `warn` persiste en engine_logs igual que `error`. */
  warned(meta: Record<string, any>, message: string) {
    const safeMeta = filterNodeMeta(meta);
    userLog({
      level: "warn",
      cat: "node",
      msg: `⚠ Node '${getNodeDisplayName(safeMeta)}': ${message}`,
      meta: safeMeta,
    });
  },
};

// ─── Credenciales ─────────────────────────────────────────────

const PROVIDER_NAMES: Record<string, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  gemini: "Google Gemini",
  stripe: "Stripe",
  telegram: "Telegram",
};

export const userLogCredential = {
  notFound(credentialId: string, credType: string) {
    const displayName = PROVIDER_NAMES[credType] || credType;
    // A flow may reference a credential by name instead of id; truncating a name
    // to 8 chars ("stripe...") reads like a broken id, so only abbreviate UUIDs.
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      .test(credentialId);
    const reference = isUuid ? `id: ${credentialId.slice(0, 8)}...` : `name: ${credentialId}`;
    userLog({
      level: "error",
      cat: "credential",
      msg: `✗ ${displayName} credential not found (${reference}). Go to Settings > Credentials to add it.`,
      meta: { credential_id: credentialId, type: credType },
    });
  },

  missingApiKey(provider: string) {
    const displayName = PROVIDER_NAMES[provider] || provider;
    userLog({
      level: "error",
      cat: "credential",
      msg: `✗ API Key empty for ${displayName}. Edit the credential and ensure it has a value.`,
    });
  },
};

// ─── AI Providers ─────────────────────────────────────────────

export const userLogAI = {
  providerError(provider: string, model: string, errorMessage: string) {
    const displayName = PROVIDER_NAMES[provider] || provider;
    let friendlyMsg = errorMessage;

    if (errorMessage.includes("401") || errorMessage.includes("Unauthorized") || errorMessage.includes("invalid_api_key")) {
      friendlyMsg = `Invalid or expired API Key. Verify your ${displayName} credential.`;
    } else if (errorMessage.includes("429") || errorMessage.includes("rate_limit") || errorMessage.includes("Rate limit")) {
      friendlyMsg = `Rate limit reached on ${displayName}. Wait a moment or upgrade your plan.`;
    } else if (errorMessage.includes("insufficient_quota") || errorMessage.includes("billing")) {
      friendlyMsg = `No credit available on ${displayName}. Check your billing in the ${displayName} console.`;
    } else if (errorMessage.includes("model_not_found") || errorMessage.includes("does not exist")) {
      friendlyMsg = `Model '${model}' is not available on ${displayName}. Select a valid model.`;
    }

    userLog({
      level: "error",
      cat: "ai",
      msg: `✗ ${displayName} error (model: ${model}): ${friendlyMsg}`,
      meta: { provider, model, raw_error: errorMessage },
    });
  },
};

// ─── Database ─────────────────────────────────────────────────

export const userLogDatabase = {
  queryError(operation: string, table: string, errorMessage: string) {
    let friendlyMsg = errorMessage;

    if (errorMessage.includes("does not exist")) {
      friendlyMsg = `Table '${table}' does not exist. Verify the name in the Database section.`;
    } else if (errorMessage.includes("permission denied")) {
      friendlyMsg = `No permission for table '${table}'. Check your database permissions.`;
    } else if (errorMessage.includes("violates unique constraint")) {
      friendlyMsg = `Duplicate record in '${table}'. A record with that unique key already exists.`;
    } else if (errorMessage.includes("violates not-null constraint")) {
      friendlyMsg = `Required field empty when inserting into '${table}'. Ensure all required fields have a value.`;
    } else if (errorMessage.includes("violates foreign key constraint")) {
      friendlyMsg = `Invalid reference in '${table}'. The referenced record does not exist.`;
    }

    userLog({
      level: "error",
      cat: "database",
      msg: `✗ Error in ${operation} on '${table}': ${friendlyMsg}`,
      meta: { operation, table, raw_error: errorMessage },
    });
  },

  securityBlock(operation: string) {
    userLog({
      level: "warn",
      cat: "database",
      msg: `✗ ${operation} without filters blocked for security. Add WHERE conditions to your operation.`,
    });
  },
};

// ─── Storage ──────────────────────────────────────────────────

export const userLogStorage = {
  bucketNotFound(bucket: string) {
    userLog({
      level: "error",
      cat: "storage",
      msg: `✗ Bucket '${bucket}' not found. Create it from your project's Storage section.`,
    });
  },

  uploadFailed(filename: string, errorMessage: string) {
    userLog({
      level: "error",
      cat: "storage",
      msg: `✗ Error uploading '${filename}': ${errorMessage}`,
    });
  },
};

// ─── Email (DYPAI Mail) ───────────────────────────────────────

export const userLogEmail = {
  sent(recipients: number, usage: number, limit: number) {
    const quota = limit > 0 ? ` (${usage}/${limit} this month)` : "";
    userLog({
      level: "info",
      cat: "email",
      msg: `✓ Email sent to ${recipients} recipient${recipients === 1 ? "" : "s"}${quota}`,
      meta: { recipients, usage, limit },
    });
  },

  quotaExceeded(limit: number) {
    userLog({
      level: "warn",
      cat: "email",
      msg: `✗ Monthly email limit reached (${limit} this plan). Upgrade your plan or connect your own Resend credential to keep sending.`,
      meta: { limit },
    });
  },

  sendFailed(errorMessage: string) {
    userLog({
      level: "error",
      cat: "email",
      msg: `✗ Could not send email: ${errorMessage}`,
    });
  },
};
