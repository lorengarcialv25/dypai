import { databaseInfrastructureResponse } from "../core/database-infrastructure-error";
/**
 * Capability-bound bridge from DYPAI Compute workers back to engine helpers.
 *
 * The untrusted worker can only reach this single URL. Project ownership,
 * invocation identity, helper permissions and per-invocation budgets are all
 * carried in a short-lived token signed with that project's JWT secret.
 */
import { Hono } from "hono";
import { z } from "zod";
import {
  InMemoryComputeBudgetLedger,
  RedisComputeBudgetLedger,
  authorizeComputeRpcCall,
  loadComputeRuntimeLabConfig,
  peekComputeCapabilityProjectId,
  verifyComputeCapabilityToken,
  type ComputeBudgetLedger,
} from "../core/compute-runtime";
import { getSettings } from "../core/config";
import {
  requestConfigStorage,
  requestDraftModeStorage,
  requestProjectIdStorage,
  requestSqlStorage,
  sql,
} from "../core/db";
import { gateOwnershipStorage } from "../core/gate-context";
import { aiBillingOriginStorage, parseAIBillingOrigin } from "../core/ai-billing-origin";
import { logger } from "../core/logger";
import { getProjectConfig } from "../core/project-config";
import { getProjectDb } from "../core/project-db";
import { redisClient } from "../core/redis";
import { StorageClient } from "../core/storage";
import { createSandboxHelpers } from "../workflow/nodes/javascript-code/helpers";
import { describeRunFailure, isExpectationError, expectationHttpStatus } from "../workflow/expectations";

const router = new Hono();
export const MAX_RPC_BODY_BYTES = 2 * 1024 * 1024;
const inMemoryLedger = new InMemoryComputeBudgetLedger();

type ComputeRpcIdentityClaims = {
  userId: string | null;
  userRole: string | null;
  requestId: string | null;
  depth: number;
};

/**
 * Rebuild only identity asserted by the engine-signed Compute grant. Anonymous
 * public executions still need request_id so their dypai.run children remain
 * correlated with the root while receiving a fresh execution_id of their own.
 */
export function buildComputeRpcIdentity(
  claims: ComputeRpcIdentityClaims,
): Record<string, unknown> | undefined {
  const requestId = claims.requestId?.trim() || null;
  if (!claims.userId && !requestId) return undefined;

  return {
    ...(claims.userId
      ? { id: claims.userId, role: claims.userRole || "authenticated" }
      : {}),
    ...(requestId ? { request_id: requestId } : {}),
    agent_workflow_depth: claims.depth,
    agent_workflow_stack: [] as string[],
  };
}

const rpcSchema = z.object({
  helper: z.enum(["db", "http", "storage", "dypai"]),
  op: z.string().min(1).max(64),
  args: z.array(z.unknown()).max(32).default([]),
}).strict();

function bearerToken(header: string | undefined): string | null {
  if (!header?.startsWith("Bearer ")) return null;
  const token = header.slice(7).trim();
  return token || null;
}

function budgetLedger(): ComputeBudgetLedger | null {
  const redis = redisClient.getClient();
  if (redis) return new RedisComputeBudgetLedger(redis);
  return process.env.DYPAI_COMPUTE_RPC_ALLOW_IN_MEMORY_BUDGETS === "true"
    ? inMemoryLedger
    : null;
}

export type LimitedRpcBody =
  | { ok: true; bytes: number; text: string }
  | { ok: false; bytes: number };

/**
 * Read the request incrementally so chunked requests cannot bypass the RPC
 * body limit by omitting Content-Length. The reader is cancelled as soon as
 * the limit is crossed instead of buffering an unbounded body in the engine.
 */
export async function readRpcBodyWithLimit(
  request: Request,
  maxBytes = MAX_RPC_BODY_BYTES,
): Promise<LimitedRpcBody> {
  const body = request.body;
  if (!body) return { ok: true, bytes: 0, text: "" };

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel("RPC request too large").catch(() => undefined);
        return { ok: false, bytes };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes, text: new TextDecoder("utf-8", { fatal: true }).decode(merged) };
}

export function budgetExhaustedBody(helper: string, budget: { limit: number; used: number }) {
  return {
    error: `Compute RPC ${helper} budget exhausted`,
    code: "BUDGET_EXHAUSTED" as const,
    helper,
    limit: budget.limit,
    used: budget.used,
  };
}

function requestTooLarge(bytes?: number) {
  return {
    error: "RPC request too large",
    code: "RPC_REQUEST_TOO_LARGE",
    maxBytes: MAX_RPC_BODY_BYTES,
    ...(bytes !== undefined ? { bytes } : {}),
  };
}

router.post("/rpc", async (c) => {
  if (!loadComputeRuntimeLabConfig().enabled) {
    return c.json({ error: "Compute runtime disabled" }, 404);
  }
  const declaredLength = Number(c.req.header("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RPC_BODY_BYTES) {
    return c.json(requestTooLarge(declaredLength), 413);
  }
  const contentEncoding = c.req.header("content-encoding")?.trim().toLowerCase();
  if (contentEncoding && contentEncoding !== "identity") {
    return c.json({ error: "Compressed Compute RPC requests are not supported" }, 415);
  }
  const token = bearerToken(c.req.header("authorization"));
  if (!token) return c.json({ error: "Missing capability token" }, 401);

  const projectId = peekComputeCapabilityProjectId(token);
  if (!projectId) return c.json({ error: "Malformed capability token" }, 401);
  const config = await getProjectConfig(projectId);
  if (!config?.jwt_secret) return c.json({ error: "Project not found" }, 404);

  let claims;
  try {
    claims = verifyComputeCapabilityToken(config.jwt_secret, token);
  } catch {
    return c.json({ error: "Invalid or expired capability token" }, 401);
  }
  if (c.req.header("x-dypai-invocation-id") !== claims.invocationId) {
    return c.json({ error: "Invocation identity mismatch" }, 403);
  }

  let rawBody: LimitedRpcBody;
  try {
    rawBody = await readRpcBodyWithLimit(c.req.raw);
  } catch (error) {
    return c.json({ error: "Invalid RPC request body", detail: String((error as Error).message).slice(0, 300) }, 400);
  }
  if (!rawBody.ok) {
    return c.json(requestTooLarge(rawBody.bytes), 413);
  }

  let input: z.infer<typeof rpcSchema>;
  try {
    input = rpcSchema.parse(JSON.parse(rawBody.text));
  } catch (error) {
    return c.json({ error: "Invalid RPC request", detail: String((error as Error).message).slice(0, 300) }, 400);
  }

  let authorization;
  try {
    authorization = authorizeComputeRpcCall(claims, input.helper, input.op);
    // Arbitrary SQL cannot be safely rewritten into a per-user scope. Existing
    // project SQL remains available only through the explicit db.project grant.
    if (input.helper === "db" && authorization.scope === "user") {
      throw new Error("db.user is not supported for arbitrary SQL");
    }
    if (input.helper === "http") {
      const rawUrl = input.args[0];
      if (typeof rawUrl !== "string" || !rawUrl) throw new Error("Compute RPC HTTP URL is required");
      const parsed = new URL(/^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`);
      const hostname = parsed.hostname.toLowerCase();
      if (!authorization.allowedHosts?.includes(hostname)) {
        throw new Error(`Compute RPC HTTP host denied: ${hostname}`);
      }
    }
  } catch (error) {
    return c.json({ error: String((error as Error).message).slice(0, 300) }, 403);
  }

  const ledger = budgetLedger();
  if (!ledger) return c.json({ error: "Compute RPC budget ledger unavailable" }, 503);
  try {
    const budget = await ledger.consume(claims, input.helper);
    if (!budget.allowed) {
      logger.warn(
        `[compute-rpc] ${input.helper} budget exhausted for project ${projectId} ` +
        `(limit ${budget.limit}, used ${budget.used}, invocation ${claims.invocationId})`,
      );
      return c.json(budgetExhaustedBody(input.helper, budget), 429);
    }
  } catch (error) {
    logger.error(`[compute-rpc] budget failure for ${projectId}: ${String((error as Error).message || error)}`);
    return c.json({ error: "Compute RPC budget ledger unavailable" }, 503);
  }

  const settings = getSettings();
  const projectSql = getProjectDb(projectId, config.database_url, config.organization_id);
  const identity = buildComputeRpcIdentity(claims);

  try {
    // La invocación de Compute que llama aquí corre DENTRO de una ejecución
    // que ya tiene plaza en el gate de este proyecto. Sin este sembrado, un
    // dypai.run vía RPC pedía plaza propia mientras el padre retenía la suya:
    // con 4 plazas y 4 despachadores, los 4 hijos se encolaban y nadie
    // avanzaba hasta el timeout de 90 s (DYP-345). Es la misma herencia que
    // ya tenía el camino en proceso (core/gate-context.ts), que nunca cruzó
    // el puente. El abort del request (el pod de Compute cortó la conexión)
    // cancela los helpers y la espera en cola del hijo.
    return await aiBillingOriginStorage.run(parseAIBillingOrigin(claims.aiBillingOrigin), () =>
      gateOwnershipStorage.run(new Set<string>([projectId]), () =>
      requestProjectIdStorage.run(projectId, () =>
      requestConfigStorage.run(config, () =>
        requestDraftModeStorage.run(false, () =>
          requestSqlStorage.run(projectSql, async () => {
            const helpers = createSandboxHelpers(
              {
                sql,
                dbSurface: "compute_rpc.db",
                storageClient: new StorageClient(undefined, identity),
                currentUser: identity,
                depth: claims.depth,
                workflowStack: [],
                abortSignal: c.req.raw.signal,
              },
              {
                db: config.js_code_max_db_calls ?? settings.JS_CODE_MAX_DB_CALLS,
                http: config.js_code_max_http_calls ?? settings.JS_CODE_MAX_HTTP_CALLS,
                storage: config.js_code_max_storage_calls ?? settings.JS_CODE_MAX_STORAGE_CALLS,
                dypai: config.js_code_max_dypai_calls ?? settings.JS_CODE_MAX_DYPAI_CALLS,
              },
            );
            const helper = helpers[input.helper] as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
            const result = await helper[input.op](...input.args);
            return c.json({ ok: true, result });
          }),
        ),
      ),
      ),
      ),
    );
  } catch (error) {
    const message = String((error as Error).message || error).slice(0, 1000);
    logger.error(`[compute-rpc] ${input.helper}.${input.op} failed for ${projectId}: ${message}`);
    const infrastructure = input.helper === "db"
      ? databaseInfrastructureResponse(error, input.op, claims.invocationId) : undefined;
    if (infrastructure) return c.json(infrastructure, 503);
    if ((error as { code?: unknown })?.code === "PROJECT_SQL_ROLE_UNAVAILABLE") {
      return c.json({ error: message, code: "PROJECT_SQL_ROLE_UNAVAILABLE" }, 503);
    }
    const status = isExpectationError(error) ? expectationHttpStatus(error) : /Invalid identifier|not allowed|requires a|Rate limit|must include|WHERE|denied/i.test(message)
      ? 400
      : 500;
    // A child run whose `.expect(...)` did not hold (DYP-266) crosses the
    // bridge with its code, so user code in Compute can catch it explicitly.
    const failure = describeRunFailure(error);
    return c.json(
      {
        error: message,
        ...(isExpectationError(error) ? { code: error.code, reason_code: error.reason_code } : {}),
        ...failure.error_detail,
      },
      status,
    );
  }
});

export default router;
