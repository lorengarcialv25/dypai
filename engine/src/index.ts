import { databaseInfrastructureCause, databaseInfrastructureResponse } from "./core/database-infrastructure-error";
// Sentry MUST initialize before any other side-effecting import (Sentry.init
// runs on evaluation of ./sentry). Keep this import first.
import { captureException, scrubUrl } from "./sentry";
import { isAICreditFailureCode } from "./core/ai-credit-error";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger as honoLogger } from "hono/logger";
import { orchestrator } from "./workflow/orchestrator";
import { getSettings } from "./core/config";
import { AUTH_BASE_PATH } from "./core/auth-service";
import { filterSafeTriggerHeaders, isServiceRoleToken, validateToken } from "./core/security";
import { getExecutionContext } from "./core/execution";
import { getEndpointExecutableWorkflow, logExecutableResolution } from "./core/workflow-executable";
import { buildTriggerIdentity } from "./workflow/execution-identity";
import { sql } from "./core/db";
import { submitJob, submitJobAndWait, submitJobAndWaitDirect, getQueueStats } from "./workers/dispatcher";
import {
  isExpectationError,
  expectationHttpStatus,
  describeRunFailure,
  streamingConflictsWithExpectations,
} from "./workflow/expectations";
import { getEventLoopLag } from "./core/event-loop-lag";
import { isAllowedMetricsRequest } from "./core/metrics-auth";
import { syncAllActiveSchedules } from "./core/schedules";
import { reactivateAllWebhookTriggers } from "./core/triggers";
import { debugEventBus } from "./core/debugEventBus";


// Routers
import auth from "./routers/auth";
import credentials from "./routers/credentials";
import webhooks from "./routers/webhooks";
import admin from "./routers/admin";
import chats from "./routers/chats";
import platform from "./routers/platform";
import channelsRouter from "./routers/channels";
import jobs from "./routers/jobs";
import internalSchedules from "./routers/internal-schedules";
import internalConfig from "./routers/internal-config";
import internalTriggers from "./routers/internal-triggers";
import internalCfRpc from "./routers/internal-cf-rpc";
import internalComputeRpc from "./routers/internal-compute-rpc";
import internalFunctions from "./routers/internal-functions";
import hooks from "./routers/hooks";
import dbDirect from "./routers/db";
// storage router removed — storage-r2.ts is called internally by StorageClient, never exposed

import { logger } from "./core/logger";
import { userLogEndpoint } from "./core/userLog";
import { clearNodeCache } from "./workflow/nodes/registry";
import { invalidateEndpointCache, invalidateWorkflowCache, startEndpointCacheInvalidationSubscriber } from "./core/cache";
import { projectMiddleware, getProject, parseProjectFromHost } from "./middleware/project";
import { billingAccessMiddleware } from "./middleware/billing-access";
import { aiBillingOriginMiddleware } from "./middleware/ai-billing-origin";
import { runWithProjectContext } from "./core/project-context";
import { poolGateMiddleware, getGateStats } from "./middleware/pool-gate";
import { getProjectConfigStats, startProjectConfigInvalidationSubscriber } from "./core/project-config";
import { isPoolMode } from "./core/pool-mode";
import { createSqlMetricsRouter } from "./routers/sql-metrics";
import { getProjectDbMetrics, getProjectDbStats } from "./core/project-db";
import { getRealtimeListenerCount } from "./core/realtime";
import { currentProjectId, isDraftMode } from "./core/current-project";
import { checkJwtEndpointRoleAccess } from "./core/rbac";
import { normalizePublicResponse } from "./core/responseContract";
import {
  buildEnforcedEndpointInput,
  buildLegacyEndpointInput,
  decideInputValidationGate,
  isPlainObject,
  resolveInputValidationMode,
} from "./core/inputValidation";
import {
  countVerticalEndUsers,
  effectiveVerticalEndUserLimit,
  isActiveDytrainerClient,
  isClientCapacityMutation,
  verticalEndUserCapEnforced,
  verticalEndUserSource,
} from "./core/vertical-end-users";

type Variables = {
  user_data: any;
  // Set by projectMiddleware (middleware/project.ts). Read here for Sentry
  // tenant tagging; reading it off the Hono context (not ALS) is reliable
  // inside app.onError, which runs outside the request's AsyncLocalStorage scope.
  project?: { projectId: string };
}

const app = new Hono<{ Variables: Variables }>();
const settings = getSettings();

// Central Sentry safety net: captures any error that bubbles out of a route or
// middleware (routers without their own try/catch). Known database capacity
// errors return a bounded 503; other errors keep the generic JSON 500.
app.onError((err, c) => {
  const infrastructure = databaseInfrastructureResponse(err, "query", "");
  if (infrastructure) return c.json(infrastructure, 503);
  captureException(err, {
    project_id: c.get("project")?.projectId,
    path: scrubUrl(c.req.path),
    method: c.req.method,
  });
  logger.error(`Unhandled error ${c.req.method} ${c.req.path}:`, err);
  return c.json({ error: "Internal Server Error" }, 500);
});

// Estado para idle refresh (declarado aquí para que el middleware pueda accederlo)
let lastRequestAt = Date.now();
let idleRefreshDone = false;

// CORS — in production nginx handles this; in pool mode the engine needs it directly
app.use("*", cors({
  origin: (origin) => origin || "*", // Reflect origin
  allowHeaders: ["Content-Type", "Authorization", "X-API-KEY", "X-Project-ID"],
  exposeHeaders: ["X-DYPAI-Execution-ID"],
  allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  credentials: true,
}));

// Middleware de logs para ver peticiones entrantes
// app.use("*", honoLogger());

// Track de actividad para idle refresh (lightweight, solo actualiza un timestamp)
app.use("*", async (c, next) => {
  lastRequestAt = Date.now();
  idleRefreshDone = false;
  await next();
});

// Project resolution middleware (pool mode: resolves from subdomain, dedicated: from env)
app.use("/api/*", projectMiddleware);
app.use("/internal/*", projectMiddleware);
app.use("/api/*", aiBillingOriginMiddleware);
app.use("/internal/*", aiBillingOriginMiddleware);

// Expired vertical trials keep auth + the owner paywall online, but no business
// endpoint may run. This server-side gate is authoritative; the widget overlay
// is only the user-facing explanation.
app.use("/api/*", billingAccessMiddleware);

// Pool gate: combined rate limiter + concurrency check in 1 Redis round trip
app.use("/api/*", poolGateMiddleware);

// Montar Routers
app.route(AUTH_BASE_PATH, auth);
app.route("/api/v0/credentials", credentials);
app.route("/api/v0/webhooks", webhooks);
app.route("/api/v0/admin", admin);
app.route("/api/v0/admin/db", dbDirect);
app.route("/api/v0/chats", chats);
app.route("/api/v0/channels", channelsRouter);
app.route("/api/v0/_platform", platform);
// Storage: internal only — not exposed as HTTP routes.
// StorageClient calls storage-r2.ts directly in pool mode.
// In dedicated mode, nginx proxies /storage/v1 to the Rust sidecar.
app.route("/internal/schedules", internalSchedules);
app.route("/internal/triggers", internalTriggers);
app.route("/internal/config", internalConfig);
app.route("/internal/cf", internalCfRpc);
app.route("/internal/compute", internalComputeRpc);
app.route("/internal/functions", internalFunctions);
app.route("/_hooks", hooks);
app.route("/", jobs);

app.get("/", (c) => {
  return c.text("DYPAI Bun Engine is running! 🚀");
});

app.get("/health", (c) => {
  return c.json({
    status: "healthy",
    mode: isPoolMode() ? "pool" : "dedicated",
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    version: process.env.ENGINE_VERSION || "unknown",
    ...(isPoolMode() ? {
      pool: {
        ...getProjectConfigStats(),
        ...getProjectDbStats(),
        realtimeListeners: getRealtimeListenerCount(),
        gate: getGateStats(),
      }
    } : {}),
  });
});

app.get("/api/health", (c) => {
  return c.json({
    status: "healthy",
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    version: process.env.ENGINE_VERSION || "unknown"
  });
});

/**
 * Scaling metrics for KEDA / alerting. Aggregate counts only (no secrets, no
 * project IDs), mounted top-level so a plain in-cluster GET works without the
 * project middleware. When METRICS_AUTH_TOKEN is set, scrapers must authenticate
 * via Bearer or X-DYPAI-Metrics-Token (Host-only bypass is disabled).
 * the most useful triggers:
 *   - workers:  queue.waiting        (BullMQ backlog — or use KEDA's native
 *               Redis list scaler against the wait list directly)
 *   - engine:   pool.connectionUtilizationPct (near the DB cliff),
 *               gate.totalConcurrency, process.event_loop_lag_ms (saturation)
 */
app.route("/metrics", createSqlMetricsRouter(settings.METRICS_AUTH_TOKEN, getProjectDbMetrics));

app.get("/metrics", async (c) => {
  if (!isAllowedMetricsRequest({
    host: c.req.header("host"),
    forwardedHost: c.req.header("x-forwarded-host"),
    authorization: c.req.header("authorization"),
    metricsToken: c.req.header("x-dypai-metrics-token"),
    configuredToken: settings.METRICS_AUTH_TOKEN,
  })) {
    return c.json({ error: "not_found" }, 404);
  }

  const mem = process.memoryUsage();
  const lag = getEventLoopLag();

  // Queue depth is best-effort: in distributed mode it issues a few Redis
  // counts, fine at scrape cadence; never let it break the endpoint.
  let queue: Record<string, unknown> = { mode: settings.WORKER_MODE };
  try {
    queue = await getQueueStats();
  } catch (error: any) {
    queue = { mode: settings.WORKER_MODE, error: error?.message || "unavailable" };
  }

  const dbStats = getProjectDbStats();
  const backendMax = settings.DB_BACKEND_MAX_CONNECTIONS;
  const connectionUtilizationPct =
    backendMax > 0 ? Math.round((dbStats.maxConnectionsCeiling / backendMax) * 100) : null;

  return c.json({
    ts: Date.now(),
    uptime_s: Math.round(process.uptime()),
    mode: isPoolMode() ? "pool" : "dedicated",
    process: {
      rss_mb: Math.round(mem.rss / 1024 / 1024),
      heap_used_mb: Math.round(mem.heapUsed / 1024 / 1024),
      event_loop_lag_ms: lag.lastMs,
      event_loop_lag_max_ms: lag.maxMs,
    },
    queue,
    pool: {
      ...dbStats,
      backendMaxConnections: backendMax || null,
      connectionUtilizationPct,
    },
    gate: getGateStats(),
    realtime: { listeners: getRealtimeListenerCount() },
    config: getProjectConfigStats(),
  });
});

/**
 * Endpoint dinámico RESTful (Legacy/Compatibilidad).
 * Mapea /api/v0/{endpoint} -> ejecución de workflow
 */
app.all("/api/v0/:endpoint_name", async (c) => {
  const endpointName = c.req.param("endpoint_name");
  const requestId = crypto.randomUUID();
  // Stable correlation handle for synthetic clients and support tooling. The
  // same UUID is persisted as request_id/execution_id in metrics-db, including
  // failed and timed-out executions. It contains no topology or tenant data.
  c.header("X-DYPAI-Execution-ID", requestId);
  const startTime = Date.now();
  const authHeader = c.req.header("authorization") || "";
  logger.debug(`[${requestId}] ▶️ Request /api/v0/${endpointName}`, {
    method: c.req.method,
    hasAuth: Boolean(authHeader),
    contentType: c.req.header("content-type"),
  });
  
  // Evitar colisiones con rutas estáticas si las hubiera
  if (["auth", "credentials", "webhooks", "admin"].includes(endpointName)) {
    return c.notFound();
  }

    try {
      // 1. Resolver contexto de ejecución (Auth, Endpoint, Identity)
      const ctx = await getExecutionContext(c, endpointName);
      const { endpoint, identity, trigger_type, auth_method } = ctx;
      logExecutableResolution(endpoint, { endpointName, requestId });
      userLogEndpoint.invoked(c.req.method, endpointName, auth_method, identity?.id);

      // Adjuntar información del trigger al contexto de Hono para telemetría.
      // HTTP API path: endpointName === system.endpoints.name === Compute ownership.
      c.set('user_data', buildTriggerIdentity({
        base: identity as Record<string, unknown>,
        artifactEndpointId: endpointName,
        triggerSource: trigger_type,
        requestId,
        executionId: requestId,
      }));

    // 2. Extraer datos de entrada
    const queryParams = c.req.query();
    let body: unknown = {};
    let rawBodyText: string | null = null;
    let bodyParseError: string | null = null;
    const contentType = c.req.header("content-type") || "";
    const headers = c.req.header();
    const safeTriggerHeaders = filterSafeTriggerHeaders(headers);

    // 3. Verificación de Roles (RBAC) — before reading/parsing user input so
    // unauthorized callers cannot consume body-processing resources.
    if (auth_method === "jwt") {
      const rbac = checkJwtEndpointRoleAccess(endpoint.allowed_roles, identity);
      if (!rbac.allowed) {
        userLogEndpoint.accessDenied(endpointName, rbac.userRole);
        return c.json({ error: "Acceso denegado" }, 403);
      }
      const appRole = String(identity.app_role || identity.role || "").toLowerCase();
      const project = getProject(c);
      if (
        appRole === "client"
        && verticalEndUserSource(project.config.vertical_slug) === "dytrainer_active_clients"
        && !(await isActiveDytrainerClient(String(identity.id || "")))
      ) {
        return c.json(
          {
            error: "Este cliente está archivado y no tiene acceso activo.",
            code: "CLIENT_ARCHIVED",
          },
          403,
        );
      }
    } else if (auth_method === "api_key") {
      // API Key no tiene RBAC de usuario, pero ya ha sido validada en getExecutionContext
      // para asegurar que el endpoint permite este modo.
    } else if (auth_method === "public") {
      // Public endpoints: no auth required, no RBAC.
      // ${current_user_id} will resolve to "anonymous" in workflows.
    } else if (auth_method !== "service_role") {
      // Cualquier otro método (manual, etc) requiere auth
      userLogEndpoint.authRequired(endpointName);
      return c.json({ error: "Autenticación requerida" }, 401);
    }

    // 4. Read and parse input only after auth/RBAC has succeeded.
    if (c.req.method !== "GET") {
      try {
        // Leemos desde un clon para no consumir el stream original accidentalmente.
        rawBodyText = await c.req.raw.clone().text();
      } catch (e: any) {
        bodyParseError = `No se pudo leer body crudo: ${e?.message || String(e)}`;
      }

      if (rawBodyText && rawBodyText.trim().length > 0) {
        try {
          body = JSON.parse(rawBodyText);
        } catch (e: any) {
          bodyParseError = `JSON inválido: ${e?.message || String(e)}`;
          body = {};
        }
      }
    }

    const bodyObject = isPlainObject(body) ? body : {};
    logger.debug(`[${requestId}] 📨 Request summary`, {
      endpoint: endpointName,
      method: c.req.method,
      path: c.req.path,
      contentType,
      queryKeys: Object.keys(queryParams || {}),
      bodyKeys: Object.keys(bodyObject),
      bodySize: rawBodyText?.length || 0,
      bodyParseError,
      hasAuthorization: Boolean(headers.authorization),
      hasApiKey: Boolean(headers["x-api-key"]),
    });

    await debugEventBus.emit({
      execution_id: requestId,
      type: "trigger_received",
      msg: `API trigger received for /${endpointName}`,
      payload: {
        trigger: "api",
        endpoint_name: endpointName,
        method: c.req.method,
        content_type: contentType,
        query_keys: Object.keys(queryParams || {}),
        body_keys: Object.keys(bodyObject),
        body_parse_error: bodyParseError,
        has_authorization: Boolean(headers.authorization),
        has_api_key: Boolean(headers["x-api-key"]),
      }
    });

    // 5. Input schema validation (opt-in via dual live/draft flags; default off).
    // Auth/RBAC already ran so 401/403 still win. On enforce failure the workflow
    // must not run. On success, execute the normalized (coerced) payload.
    const inputValidationMode = resolveInputValidationMode(isDraftMode());
    const validationGate = decideInputValidationGate({
      mode: inputValidationMode,
      schema: endpoint.input,
      queryParams,
      body,
      bodyParseError,
      rawBodyPresent: Boolean(rawBodyText && rawBodyText.trim().length > 0),
      requestId,
      endpoint: endpointName,
    });
    if (validationGate.action === "reject") {
      return c.json(validationGate.body, validationGate.status);
    }
    const normalizedUserPayload = validationGate.normalized;

    // 6. Construir objeto 'input' para el orquestador. Off and shadow are
    // behavior-preserving; only enforce may execute normalized/coerced values.
    const triggerInput = {
      source: trigger_type,
      auth_method: auth_method,
      headers: safeTriggerHeaders,
      method: c.req.method,
      url: c.req.url,
    };
    const data: Record<string, any> = normalizedUserPayload
      ? buildEnforcedEndpointInput(
          queryParams,
          normalizedUserPayload,
          endpoint.input,
          triggerInput,
        )
      : buildLegacyEndpointInput(queryParams, body, triggerInput);
    logger.debug(`[${requestId}] 📦 Input keys`, {
      queryKeys: Object.keys(queryParams || {}),
      bodyKeys: Object.keys(bodyObject),
      normalized: Boolean(normalizedUserPayload),
    });

    // 7. Project context (rate limit already checked by poolGateMiddleware)
    const projectCtx = getProject(c);
    const projectId = currentProjectId();

    if (
      isClientCapacityMutation(
        projectCtx.config.vertical_slug,
        endpointName,
        data,
      )
    ) {
      const effectiveLimit = effectiveVerticalEndUserLimit(projectCtx.config);
      if (effectiveLimit != null) {
        const count = await countVerticalEndUsers(projectCtx.config.vertical_slug);
        if (count >= effectiveLimit) {
          logger.info("[vertical-cap] client capacity reached", {
            projectId,
            endpointName,
            count,
            limit: effectiveLimit,
            enforce: verticalEndUserCapEnforced(),
          });
          if (verticalEndUserCapEnforced()) {
            return c.json(
              {
                error:
                  `Has alcanzado el límite de ${effectiveLimit} clientes activos. `
                  + "Archiva un cliente o amplía tu plan.",
                code: "CLIENT_LIMIT_REACHED",
                active_end_users: count,
                effective_limit: effectiveLimit,
              },
              409,
            );
          }
        }
      }
    }

    // 5a. Streaming SSE — only if the agent is the final/return node
    const acceptsStream = c.req.header("accept")?.includes("text/event-stream");
    if (acceptsStream) {
      const executableWorkflow = getEndpointExecutableWorkflow(endpoint);
      const nodes = executableWorkflow.nodes ?? [];
      const edges = executableWorkflow.edges ?? [];

      // Find an agent node that is either is_return or has no outgoing edges (terminal node)
      const nodeIdsWithOutgoing = new Set(edges.map((e: any) => e.source));
      const agentNode = nodes.find((n) =>
        n.node_type === "agent" && (n.is_return || !nodeIdsWithOutgoing.has(String(n.id)))
      ) as Record<string, any> | undefined;

      if (agentNode) {
        // A streamed response has no final value the flow's `.expect(...)`
        // could judge (DYP-266): refuse the combination before any provider
        // call or SSE header, instead of streaming a run nobody evaluates.
        if (streamingConflictsWithExpectations(executableWorkflow)) {
          userLogEndpoint.completed(c.req.method, endpointName, 409, Date.now() - startTime);
          return c.json(
            {
              error: "Streaming responses cannot be combined with .expect(...): call the endpoint without Accept: text/event-stream, or remove the expectations.",
              code: "EXPECT_STREAMING_UNSUPPORTED",
            },
            409,
          );
        }
        try {
          const { createAgentStream } = await import("./workflow/nodes/ai/stream");
          const { decryptData } = await import("./core/encryption");

          const userData = c.get('user_data') || {};

          // Resolve placeholders in agent node parameters.
          // Supports ${input.x}, ${current_user_id}, ${user.x} patterns.
          const rawParams = agentNode.parameters || {};
          const resolvedParams: Record<string, any> = {};
          const currentUserId = userData?.id || "anonymous";
          for (const [key, value] of Object.entries(rawParams)) {
            if (typeof value === "string" && value.includes("${")) {
              let resolved = value;
              // ${input.x} → data[x]
              resolved = resolved.replace(/\$\{input\.(\w+)\}/g, (_: string, k: string) => data[k] ?? "");
              // ${current_user_id} → user id from JWT
              resolved = resolved.replace(/\$\{current_user_id\}/g, currentUserId);
              // ${user.x} → user metadata
              resolved = resolved.replace(/\$\{user\.(\w+)\}/g, (_: string, k: string) => userData?.[k] ?? "");
              resolvedParams[key] = resolved;
            } else {
              resolvedParams[key] = value;
            }
          }

          // Resolve credentials (after placeholder resolution so credential_id works with ${input.x})
          let resolvedCredentials: Record<string, any> = {};
          const credId = resolvedParams.credential_id;
          if (credId && !credId.includes("${")) {
            try {
              const [cred] = await sql`SELECT data_encrypted, type FROM system.credentials WHERE id = ${credId}::uuid`;
              if (cred) {
                const decrypted = decryptData(cred.data_encrypted);
                resolvedCredentials = typeof decrypted === "string" ? { apiKey: decrypted } : (decrypted || {});
              }
            } catch { /* credential not found — will error in stream.ts */ }
          }

          const abortController = new AbortController();
          c.req.raw.signal?.addEventListener("abort", () => {
            if (!abortController.signal.aborted) {
              abortController.abort(new Error("Client disconnected from stream."));
            }
          }, { once: true });

          const streamResponse = await createAgentStream({
            agentParams: resolvedParams,
            credentials: resolvedCredentials,
            sql,
            currentUser: { ...userData, workflow_id: endpoint.id, endpoint_name: endpointName },
            data,
            ctx: {
              input: { ...resolvedParams, ...data },
              credentials: resolvedCredentials,
              abortSignal: abortController.signal,
              sql,
              step: { id: agentNode.id, label: agentNode.label, node_type: agentNode.node_type },
              context: {
                initialData: data,
                currentUser: { ...userData, workflow_id: endpoint.id, endpoint_name: endpointName },
                nodesResults: new Map(),
                nodesInputs: new Map(),
                nodesByVar: {},
                resolvePlaceholders: (s: string) => s,
                addStepResult: () => {},
                getExecutionSnapshot: () => ({}),
              } as any,
            },
          });

          const headers = new Headers(streamResponse.headers);
          headers.set("Cache-Control", "no-cache");
          headers.set("Connection", "keep-alive");
          headers.set("X-Accel-Buffering", "no");
          headers.set(
            "Access-Control-Expose-Headers",
            [
              "x-vercel-ai-ui-message-stream",
              "x-vercel-ai-data-stream",
              "content-type",
            ].join(", "),
          );

          return new Response(streamResponse.body, {
            status: streamResponse.status,
            statusText: streamResponse.statusText,
            headers,
          });
        } catch (error: any) {
          logger.error(`Streaming error for /${endpointName}:`, error);
          captureException(error, {
            project_id: c.get("project")?.projectId,
            endpoint: endpointName,
            stage: "stream",
          });
          return c.json({ error: error.message }, 500);
        }
      }
    }

    // 8. Ejecutar Workflow (non-streaming)
    const planPriority = projectCtx.config.plan_priority;
    // Service role gets max priority, otherwise use plan priority
    const priority = identity?.role === "service_role" ? 99 : planPriority;

    if (settings.ASYNC_EXECUTION_ENABLED) {
        const userData = c.get('user_data');
        // Pass config to worker to avoid Redis re-fetch in worker threads
        const poolPayload = isPoolMode() ? {
          projectConfig: projectCtx.config,
          projectDatabaseUrl: projectCtx.config.database_url,
        } : {};

        if (settings.SYNC_RESPONSE_WITH_WORKERS) {
          const result = await submitJobAndWaitDirect({
            endpointName,
            workflow: getEndpointExecutableWorkflow(endpoint),
            workflowId: endpoint.id,
            data,
            identity: userData,
            projectId,
            draftMode: projectCtx.draftMode,
            priority,
            ...poolPayload,
          });
          userLogEndpoint.completed(c.req.method, endpointName, 200, Date.now() - startTime);
          return c.json(normalizePublicResponse(result, endpoint));
        }

        const jobId = await submitJob({
          endpointName,
          workflow: getEndpointExecutableWorkflow(endpoint),
          workflowId: endpoint.id,
          data,
          identity: userData,
          projectId,
          draftMode: projectCtx.draftMode,
          priority,
          ...poolPayload,
        });
        logger.info(`[${requestId}] Job enqueued`, { jobId });
        return c.json(
          {
            job_id: jobId,
          },
          202
        );
      }

      const result = await orchestrator.executeWorkflow(
        getEndpointExecutableWorkflow(endpoint),
        data,
        c.get('user_data'),
        projectId,
        endpoint.id
      );

      userLogEndpoint.completed(c.req.method, endpointName, 200, Date.now() - startTime);
      return c.json(normalizePublicResponse(result, endpoint));

  } catch (error: any) {
    if (isExpectationError(error)) {
      // Typed preflight/postcondition failures take precedence over legacy
      // message heuristics: a rule's custom message cannot change its status.
      logger.warn(`Expectation error for /${endpointName}: ${error.message}`);
      const status = expectationHttpStatus(error);
      if (status === 503) c.header("Retry-After", "30");
      userLogEndpoint.completed(c.req.method, endpointName, status, Date.now() - startTime);
      return c.json(
        {
          error: error.message,
          code: error.code,
          reason_code: error.reason_code,
          expect_result: error.expect_result,
        },
        status,
      );
    }
    if (String(error?.message || "").includes("CLIENT_LIMIT_REACHED")) {
      return c.json(
        {
          error: "Has alcanzado el límite de clientes activos.",
          code: "CLIENT_LIMIT_REACHED",
        },
        409,
      );
    }
    if (error.message === "Recurso de ejecución no encontrado") {
      userLogEndpoint.notFound(endpointName);
      return c.json({ error: error.message }, 404);
    }
    if (error.message.includes("Autenticación requerida")) {
      userLogEndpoint.authRequired(endpointName);
      return c.json({ error: error.message }, 401);
    }
    logger.error(`❌ Error en endpoint /${endpointName}:`, error);
    captureException(error, {
      project_id: c.get("project")?.projectId,
      endpoint: endpointName,
      method: c.req.method,
    });
    const failureCode = typeof error?.code === "string" ? error.code
      : typeof error?.cause?.code === "string" ? error.cause.code : undefined;
    // Wallet rejections are payment failures (402). The v2 SQL contract failures
    // are client-fixable (PostgREST answers 406/400 for the
    // same situations); the containment mode is a temporary unavailability. Everything
    // else keeps its historical 500.
    const status = isAICreditFailureCode(failureCode) ? 402
      : databaseInfrastructureCause(error?.cause) ? 503
      : failureCode === "DB_RESULT_CONTRACT_REJECTED" ? 503
      : failureCode === "DB_STATEMENT_TIMEOUT" ? 504
      : failureCode && /^DB_(CARDINALITY_MISMATCH|RESULT_LIMIT_EXCEEDED|RESULT_CONTRACT_(INVALID|UNSUPPORTED|REQUIRES_COMPILED_WORKFLOW))$/.test(failureCode) ? 422
      : 500;
    userLogEndpoint.completed(c.req.method, endpointName, status, Date.now() - startTime);
    return c.json({ error: error.message, ...(failureCode ? { code: failureCode } : {}), ...describeRunFailure(error).error_detail }, status);
  }
});

logger.info(`🚀 Bun Engine listening on port ${settings.PORT}`);

if (isPoolMode()) {
  startProjectConfigInvalidationSubscriber().catch((error) => {
    logger.warn("[project-config] Invalidation subscriber startup failed", error);
  });
  startEndpointCacheInvalidationSubscriber().catch((error) => {
    logger.warn("[endpoint-cache] Could not start invalidation subscriber", error);
  });
}

// Reconciliación inicial de cron schedules al arrancar.
// Pool mode: skip — schedules are synced on-demand via /internal/schedules/sync
// Dedicated mode: sync all schedules at startup
if (settings.WORKER_MODE === "distributed" && !isPoolMode()) {
  syncAllActiveSchedules()
    .then((result) => {
      logger.info("[Schedules] Startup sync completed", {
        total: result.total,
      });
    })
    .catch((error: any) => {
      logger.warn("[Schedules] Startup sync skipped/failed", {
        error: error?.message || String(error),
      });
    });
}

// BullMQ worker for scheduled jobs (cron) — runs in both dedicated and pool mode
// In pool mode: HTTP requests are inline, but cron jobs need BullMQ to fire on schedule
// The worker picks up jobs from Redis and executes them with the correct project context
if (settings.REDIS_URL) {
  import("./workers/queue").then(({ createWorkerProcessor }) => {
    createWorkerProcessor(async (job) => {
      const startTime = Date.now();
      try {
        const { executeWorkerPayload } = await import("./workers/runtime");
        const result = await executeWorkerPayload(job.data, { jobId: job.id ? String(job.id) : null });
        return { success: true, result, durationMs: Date.now() - startTime };
      } catch (error: any) {
        captureException(error, {
          project_id: job.data?.projectId,
          job_id: job.id ? String(job.id) : undefined,
          source: "cron",
        });
        return { success: false, error: error.message, durationMs: Date.now() - startTime };
      }
    }, 2);
    logger.info("[BullMQ Worker] Started for scheduled jobs (cron)");
  }).catch((err) => {
    logger.warn("[BullMQ Worker] Could not start:", err);
  });
}

// Reconciliación inicial de webhook triggers (telegram, etc.) al arrancar.
// Pool mode: skip — triggers are synced on-demand via /internal/triggers/sync
if (!isPoolMode()) reactivateAllWebhookTriggers()
  .then((result) => {
    logger.info("[Triggers] Startup sync completed", {
      total: result.total,
      results: result.results,
    });
  })
  .catch((error: any) => {
    logger.warn("[Triggers] Startup sync failed", {
      error: error?.message || String(error),
    });
  });

// Supervisor de Memoria y Reinicio Controlado
const checkMemory = () => {
  const memory = process.memoryUsage();
  const rssMB = memory.rss / 1024 / 1024;
  
  if (rssMB > settings.MAX_MEMORY_RSS_MB) {
    logger.warn(`⚠️ Memoria RSS (${rssMB.toFixed(2)}MB) excede el límite (${settings.MAX_MEMORY_RSS_MB}MB). Reiniciando suavemente...`);
    process.exit(0); // El orquestador (Docker/PM2) debería reiniciarlo
  }
};

if (!settings.ASYNC_EXECUTION_ENABLED && settings.MAX_MEMORY_RSS_MB > 0) {
  setInterval(checkMemory, 30000); // Revisar cada 30 segundos
}

if (!settings.ASYNC_EXECUTION_ENABLED && settings.AUTO_RESTART_INTERVAL_MS > 0) {
  setTimeout(() => {
    logger.info("🔄 Reinicio programado alcanzado. Reiniciando suavemente...");
    process.exit(0);
  }, settings.AUTO_RESTART_INTERVAL_MS);
}

// Idle Memory Refresh — libera RAM acumulada por nodos pesados tras inactividad
// Solo activo en modo inline (ASYNC_EXECUTION_ENABLED=false) donde el proceso principal ejecuta workflows
if (!settings.ASYNC_EXECUTION_ENABLED && settings.IDLE_REFRESH_SECONDS > 0) {
  const IDLE_MS = settings.IDLE_REFRESH_SECONDS * 1000;
  const CHECK_INTERVAL_MS = Math.min(IDLE_MS, 10_000); // Check al menos cada 10s

  setInterval(() => {
    const idleMs = Date.now() - lastRequestAt;

    if (idleMs >= IDLE_MS && !idleRefreshDone) {
      idleRefreshDone = true;

      const memBefore = process.memoryUsage().rss / 1024 / 1024;

      // Limpiar caches en memoria
      clearNodeCache();
      invalidateEndpointCache();
      invalidateWorkflowCache();

      // Forzar GC si está disponible (Bun expone Bun.gc)
      if (typeof Bun !== "undefined" && typeof Bun.gc === "function") {
        Bun.gc(true);
      }

      const memAfter = process.memoryUsage().rss / 1024 / 1024;
      const freed = memBefore - memAfter;

      if (freed > 5) {
        logger.info(`[IdleRefresh] Memory cleaned after ${(idleMs / 1000).toFixed(0)}s idle: ${memBefore.toFixed(0)}MB → ${memAfter.toFixed(0)}MB (freed ${freed.toFixed(0)}MB)`);
      }
    }
  }, CHECK_INTERVAL_MS);
}

// ─── WebSocket Realtime ──────────────────────────────────────────

import { websocketHandlers, startRealtimeListener } from "./core/realtime";

// Start PostgreSQL LISTEN for realtime notifications
startRealtimeListener().catch((err) => {
  logger.warn("[Realtime] Could not start listener:", err);
});

export default {
  port: settings.PORT,
  async fetch(req: Request, server: any) {
    // Store server reference for WebSocket upgrades
    (globalThis as any).__dypai_server = server;

    // Handle WebSocket upgrade for /realtime
    const url = new URL(req.url);
    if (url.pathname === "/realtime") {
      const token = url.searchParams.get("token")
        || url.searchParams.get("apikey")
        || req.headers.get("authorization")?.replace("Bearer ", "");

      if (!token) {
        return new Response("Authentication required", { status: 401 });
      }

      // Resolve the project from the subdomain FIRST, then validate the token
      // INSIDE that project's context so currentJwtSecret() returns the project's
      // OWN key (pool mode). A token minted for another project fails to validate
      // here → 401: this is the cross-tenant guard at the WebSocket boundary.
      // parseProjectFromHost also strips the optional dev- preview prefix.
      let wsProjectId = settings.PROJECT_ID;
      if (isPoolMode()) {
        const parsed = parseProjectFromHost(req.headers.get("host") || "");
        if (parsed) wsProjectId = parsed.projectId;
      }

      try {
        const payload = await runWithProjectContext(wsProjectId, () =>
          validateToken(`Bearer ${token}`),
        );

        const upgraded = server.upgrade(req, {
          data: {
            userId: payload.sub,
            role: payload.role || "authenticated",
            email: payload.email,
            projectId: wsProjectId,
            // Carry the token expiry so the WS layer can force-close on expiry (RT-11).
            exp: typeof (payload as any).exp === "number" ? (payload as any).exp : undefined,
          },
        });
        if (upgraded) return; // Bun handles it
        return new Response("WebSocket upgrade failed", { status: 500 });
      } catch {
        return new Response("Invalid token", { status: 401 });
      }
    }

    // Normal HTTP request → Hono
    return app.fetch(req, server);
  },
  websocket: websocketHandlers,
};
