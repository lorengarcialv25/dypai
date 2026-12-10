import { defineNode } from "../types";
import type { NodeExecutionContext, NodeValidationIssue } from "../types";

// Route/job labels that are NOT the canonical system.endpoints.name and must
// never be used as Compute ownership: `webhooks/<name>` (webhook route) and
// `schedule:<id>` (synthetic label for a schedule with no linked endpoint).
const SYNTHETIC_ENDPOINT_LABEL = /^(?:webhooks\/|schedule:)/;
import { executeCodeBlock, CodeSandboxError } from "../../../core/sandbox";
import type { CodeBlockContext } from "../../../core/sandbox";
import { debugEventBus } from "../../../core/debugEventBus";
import { getEffectiveJavaScriptCodeRuntime, getJavaScriptCodeRuntime } from "./runtime";
import { isPoolMode } from "../../../core/pool-mode";
import { logger } from "../../../core/logger";
// NOTE: createSandboxHelpers, StorageClient, getSettings are imported lazily
// inside run() when ctx.sql is available. This avoids loading security.ts at
// module parse time, which throws without JWT env vars (breaks CI tests).

// ─── Node Definition ──────────────────────────────────────────────

export const JavaScriptCodeNode = defineNode({
  type: "javascript_code",
  displayName: "JavaScript Code",
  description:
    "Execute custom JavaScript code with full access to workflow context. Define a main(data, ctx) function.",
  icon: "lucide:code-2",
  logo_url: "https://static.dypai.es/icons/javascript.svg",
  color: "#F7DF1E",
  version: "1.0.0",
  category: "Core",
  callableByAgent: true,

  parameters: [
    {
      name: "code",
      displayName: "JavaScript Code",
      type: "string",
      required: true,
      description:
        "Write a main(data, ctx) or main(ctx) function. ctx provides: input (request), nodes (previous outputs), user (auth), env (custom vars). Supports async/await.",
      placeholder: `async function main(ctx) {
  // ctx.input = original HTTP request (always available)
  // ctx.nodes = outputs from all previous nodes (e.g. ctx.nodes.my_node)
  // data (legacy) = explicit input_data OR previous node output — NOT the request when nodes ran before
  // ctx.user = { id, email, role, metadata }
  // ctx.env  = custom variables defined below
  // ctx.db, ctx.http, ctx.dypai, ctx.storage — helpers when available
  // ctx.now  = ISO timestamp at execution start

  const date = ctx.input.date;
  const rooms = ctx.nodes.rooms ?? [];
  const bookings = ctx.nodes.bookings ?? [];

  return { date, rooms, bookings };
}`,
      typeOptions: { widget: "code_editor", language: "javascript", rows: 20 },
      renderMode: "raw",
      visibility: "both",
    },
    {
      name: "input_data",
      displayName: "Input Data",
      type: "json",
      default: {},
      description:
        "Data passed as first argument to main() (legacy). If empty, uses the previous node's output. Prefer ctx.input for the original request.",
      typeOptions: { widget: "json_editor" },
      visibility: "both",
    },
    {
      name: "timeout_ms",
      displayName: "Timeout (ms)",
      type: "number",
      default: 5000,
      description: "Maximum execution time. Range: 100ms — 30,000ms.",
      visibility: "both",
    },
    {
      name: "runtime",
      displayName: "Runtime",
      type: "options",
      default: "vm",
      description:
        "Internal execution runtime. Pool mode always uses Cloudflare isolation; dedicated engines may keep the legacy VM.",
      options: [
        { name: "VM (legacy)", value: "vm" },
        { name: "Cloudflare Functions", value: "cf" },
      ],
      visibility: "internal",
    },
    {
      name: "compute_artifact",
      displayName: "Compute Artifact",
      type: "json",
      description: "Internal immutable compute artifact reference generated at compile time.",
      visibility: "internal",
    },
    {
      name: "env_vars",
      displayName: "Environment Variables",
      type: "collection",
      default: [],
      description:
        "Custom key-value pairs available as ctx.env inside your code. These are NOT system env vars.",
      typeOptions: {
        multipleValues: true,
        properties: [
          { name: "key", displayName: "Key", type: "string", required: true },
          { name: "value", displayName: "Value", type: "string", required: true },
        ],
      },
      visibility: "user",
    },
  ],

  // ── Validation ──────────────────────────────────────────────────────

  validate: (params: Record<string, any>): NodeValidationIssue[] => {
    const issues: NodeValidationIssue[] = [];
    const { code, timeout_ms, runtime } = params;

    // Code must define main()
    if (code && typeof code === "string") {
      const hasMain = /\bfunction\s+main\s*\(|(?:const|let|var)\s+main\s*=/.test(code);
      if (!hasMain) {
        issues.push({
          error: "invalid_parameter",
          detail:
            "Code must define a 'main' function. Example: async function main(data, { nodes, user, env }) { return data; }",
        });
      }
    }

    // Timeout range
    if (timeout_ms !== undefined && timeout_ms !== null) {
      const isPlaceholder = typeof timeout_ms === "string" && timeout_ms.includes("${");
      if (!isPlaceholder && typeof timeout_ms === "number" && (timeout_ms < 100 || timeout_ms > 30000)) {
        issues.push({
          error: "invalid_parameter",
          detail: "Timeout must be between 100ms and 30,000ms.",
        });
      }
    }

    if (
      runtime !== undefined
      && runtime !== null
      && typeof runtime === "string"
      && !["vm", "cf", "legacy", "sandbox", "cloudflare", "edge"].includes(runtime.trim().toLowerCase())
    ) {
      issues.push({
        error: "invalid_parameter",
        detail: "Runtime must be 'vm' or 'cf'.",
      });
    }

    return issues;
  },

  // ── Safe log context (no code in logs) ──────────────────────────────

  getSafeLogContext: (params: Record<string, any>) => ({
    timeout_ms: params.timeout_ms,
    code_length: typeof params.code === "string" ? params.code.length : 0,
    has_input_data: Boolean(
      params.input_data && typeof params.input_data === "object" && Object.keys(params.input_data).length > 0,
    ),
    env_var_count: Array.isArray(params.env_vars) ? params.env_vars.length : 0,
    runtime: getJavaScriptCodeRuntime(params),
  }),

  // ── Execution ───────────────────────────────────────────────────────

  run: async (ctx: NodeExecutionContext) => {
    const code: string = ctx.input.code;
    if (!code || !code.trim()) throw new Error("JavaScript code is required.");

    // Resolve input: explicit > previous node > initialData
    let inputData = ctx.input.input_data;
    if (!inputData || (typeof inputData === "object" && Object.keys(inputData).length === 0)) {
      const nodeResults = ctx.context.nodesResults;
      const resultsSize = nodeResults instanceof Map ? nodeResults.size : Object.keys(nodeResults || {}).length;
      if (nodeResults && resultsSize > 0) {
        const values = nodeResults instanceof Map ? Array.from(nodeResults.values()) : Object.values(nodeResults);
        const lastResult = values.pop();
        inputData = lastResult ?? ctx.context.initialData ?? {};
      } else {
        inputData = ctx.context.initialData ?? {};
      }
    }

    // Build nodes map from context (frozen inside sandbox)
    // nodesResults can be a Map or plain object depending on execution mode
    const nodesMap: Record<string, unknown> = {};
    if (ctx.context.nodesResults) {
      const results = ctx.context.nodesResults;
      if (results instanceof Map) {
        for (const [key, value] of results.entries()) {
          nodesMap[key] = value;
        }
      } else if (typeof results === "object") {
        for (const [key, value] of Object.entries(results)) {
          nodesMap[key] = value;
        }
      }
    }
    // Also add variable-named nodes (same Map/object handling)
    if (ctx.context.nodesByVar) {
      const byVar = ctx.context.nodesByVar;
      if (byVar instanceof Map) {
        for (const [key, value] of byVar.entries()) {
          nodesMap[key] = value;
        }
      } else if (typeof byVar === "object") {
        for (const [key, value] of Object.entries(byVar)) {
          nodesMap[key] = value;
        }
      }
    }

    // Build env vars from collection parameter
    const envVars: Record<string, string> = {};
    if (Array.isArray(ctx.input.env_vars)) {
      for (const item of ctx.input.env_vars) {
        if (item?.key && typeof item.key === "string") {
          envVars[item.key] = String(item.value ?? "");
        }
      }
    }

    // Build user context (sanitized)
    const user = ctx.context.currentUser
      ? {
          id: ctx.context.currentUser.id,
          email: ctx.context.currentUser.email,
          role: ctx.context.currentUser.role,
          metadata: ctx.context.currentUser.metadata,
        }
      : null;

    // Artifact-gated bridge to the Kubernetes compute runtime. JIT is reserved
    // for explicit lab runs. No fallback is attempted after an invocation
    // starts because user code may already have produced effects.
    const { loadComputeRuntimeLabConfig } = await import("../../../core/compute-runtime/config");
    const computeConfig = loadComputeRuntimeLabConfig();
    // Why a node did NOT reach Compute. Filled in below and emitted only on the
    // Cloudflare branch, so the volume is the residual traffic we are trying to
    // explain (~300/day) and not the ~18k/day that already run on Compute.
    // Identity only — never user code, secrets or artifact contents.
    const computeDecision: Record<string, unknown> = { compute_enabled: computeConfig.enabled };
    if (computeConfig.enabled) {
      const { getSettings } = await import("../../../core/config");
      const { requestConfigStorage, requestProjectIdStorage } = await import("../../../core/db");
      const { isDraftMode } = await import("../../../core/current-project");
      const { executeComputeJavaScript } = await import("../../../core/compute-runtime/execution");
      const { derivePlanComputeLimits } = await import("../../../core/compute-runtime/plan-limits");
      const settings = getSettings();
      const planConfig = requestConfigStorage.getStore();
      const projectId = String(requestProjectIdStorage.getStore() || settings.PROJECT_ID || "local-dev");
      let artifactReference = ctx.input.compute_artifact;
      const { resolveArtifactEndpointId, ARTIFACT_ENDPOINT_IDENTITY_UNAVAILABLE } =
        await import("../../execution-identity");
      const artifactEndpointId = resolveArtifactEndpointId(ctx.context.currentUser);
      const endpointName = String(ctx.context.currentUser?.endpoint_name || "");
      // Local lab builds are keyed by the bare endpoint name. Prefer the
      // explicit Compute ownership id; fall back to endpoint_name only for
      // unprefixed HTTP/lab paths that predate artifact_endpoint_id.
      const localLookupName = artifactEndpointId || endpointName;
      if (!artifactReference && localLookupName) {
        const { loadLocalComputeArtifactReference } = await import("../../../core/compute-runtime/local-build-reference");
        artifactReference = await loadLocalComputeArtifactReference({
          projectId,
          endpointName: localLookupName,
          nodeId: String(ctx.step?.id || "javascript-code"),
        });
      }
      computeDecision.artifact_param = typeof ctx.input.compute_artifact;
      computeDecision.artifact_resolved = artifactReference
        ? (ctx.input.compute_artifact ? "param" : "local_build")
        : "none";
      computeDecision.has_artifact_endpoint_id = Boolean(artifactEndpointId);
      computeDecision.has_endpoint_name = Boolean(endpointName);
      computeDecision.jit_enabled = computeConfig.jitEnabled;
      computeDecision.draft = isDraftMode();
      computeDecision.project_id = projectId;
      // Production migration is artifact-gated: nodes without an immutable
      // reference keep using the existing VM/Cloudflare path. JIT is an
      // explicit lab-only escape hatch and is disabled by default.
      if (artifactReference || computeConfig.jitEnabled) {
        // Published artifacts bind manifest.endpointId to system.endpoints.name.
        // Never derive ownership from a route prefix (webhooks/<name>) or UUID —
        // that is the ARTIFACT_IDENTITY_MISMATCH class of bug. Fail closed here
        // with an explicit local error instead of waiting for a remote 403.
        let endpointId: string;
        if (artifactReference) {
          // Legacy/in-flight payloads carry no artifact_endpoint_id: BullMQ
          // repeatable jobs freeze their payload at registration time and pool
          // mode never re-syncs them at boot, so a cron enqueued before this
          // field existed keeps replaying the old identity. Those payloads did
          // put the canonical endpoint name in endpoint_name, so accept it —
          // but only when it is NOT a synthetic route label, which is the
          // ARTIFACT_IDENTITY_MISMATCH class of bug we are fixing.
          endpointId = artifactEndpointId
            || (endpointName && !SYNTHETIC_ENDPOINT_LABEL.test(endpointName) ? endpointName : "");
          if (!endpointId) {
            throw new CodeSandboxError(
              `DYPAI Compute ${ARTIFACT_ENDPOINT_IDENTITY_UNAVAILABLE}: ` +
                "trigger identity is missing artifact_endpoint_id (canonical endpoint name) " +
                `and endpoint_name (${endpointName || "empty"}) is not usable as Compute ownership. ` +
                "Webhook/schedule/HTTP triggers must set it before invoking Compute.",
            );
          }
        } else {
          // JIT lab path: no published artifact; identity is self-consistent.
          endpointId = String(ctx.context.currentUser?.workflow_id || "local-workflow");
        }
        const nodeId = String(ctx.step?.id || "javascript-code");
        const maxTimeout = planConfig?.js_code_max_timeout_ms ?? settings.JS_CODE_MAX_TIMEOUT_MS;
        const timeoutMs = Math.min(Math.max(ctx.input.timeout_ms || 5000, 100), maxTimeout);
        if (typeof ctx.input.timeout_ms === "number" && ctx.input.timeout_ms > maxTimeout) {
          logger.warn(`[javascript_code] timeout_ms=${ctx.input.timeout_ms} exceeds the project js_code_max_timeout_ms=${maxTimeout}; running with ${timeoutMs} ms (DYP-401)`);
        }
        const initialData = ctx.context.initialData ?? {};
        const { extractReferencedSecrets } = await import("./cf-detect");

        const execution = await executeComputeJavaScript({
          projectId,
          endpointId,
          nodeId,
          code,
          data: inputData,
          input: initialData,
          automation:
            initialData && typeof initialData === "object"
              ? (initialData as Record<string, any>).__automation__ ?? {}
              : {},
          nodes: nodesMap,
          env: envVars,
          secrets: ctx.secrets ?? {},
          referencedSecretNames: extractReferencedSecrets(code),
          user: {
            id: user?.id == null ? null : String(user.id),
            role: user?.role == null ? null : String(user.role),
            ...(user?.email == null ? {} : { email: String(user.email) }),
          },
          draft: isDraftMode(),
          timeoutMs,
          planLimits: derivePlanComputeLimits(planConfig),
          artifactReference,
          ...(artifactReference && computeConfig.rpcUrl && artifactReference.capabilities?.some((capability: string) => capability !== "secrets.read")
            ? {
                rpc: {
                  url: computeConfig.rpcUrl,
                  signingSecret: String(planConfig?.jwt_secret || ""),
                  budgets: {
                    db: planConfig?.js_code_max_db_calls ?? settings.JS_CODE_MAX_DB_CALLS,
                    http: planConfig?.js_code_max_http_calls ?? settings.JS_CODE_MAX_HTTP_CALLS,
                    storage: planConfig?.js_code_max_storage_calls ?? settings.JS_CODE_MAX_STORAGE_CALLS,
                    dypai: planConfig?.js_code_max_dypai_calls ?? settings.JS_CODE_MAX_DYPAI_CALLS,
                  },
                  depth: Number(ctx.context.currentUser?.agent_workflow_depth ?? 0),
                  requestId:
                    String(
                      ctx.context.currentUser?.request_id
                        || ctx.context.currentUser?.execution_id
                        || "",
                    ).trim() || null,
                },
              }
            : {}),
        });

        emitNodeConsoleLogs(execution.result.logs, ctx);
        if (!execution.result.ok) {
          const failure = execution.result.error;
          if (failure.cause) {
            // The user code let a child's expectation failure escape: the node
            // fails as user code, with the structured cause attached (DYP-266).
            throw Object.assign(
              new CodeSandboxError(`DYPAI Compute ${failure.code}: ${failure.message}`),
              { code: failure.code, cause: failure.cause, retryable: false },
            );
          }
          throw Object.assign(new CodeSandboxError(
            `DYPAI Compute ${failure.code}: ${failure.message}`,
          ), { code: failure.code });
        }
        return execution.result.output;
      }
      const { requiresComputeArtifact } = await import("./runtime");
      if (requiresComputeArtifact(ctx.input)) {
        const identity = [
          endpointName || String(ctx.context.currentUser?.workflow_id || "local-workflow"),
          String(ctx.step?.id || "javascript-code"),
        ].join("/");
        throw new CodeSandboxError(
          `DYPAI Compute artifact missing for ${identity}. Save the backend so its pinned npm dependencies and resource limits are materialized before testing.`,
        );
      }
    }

    // In pool mode JavaScript always runs in the per-project Cloudflare isolate.
    // The legacy VM remains available only to dedicated, single-tenant engines.
    //
    // `hasSqlContext` is a TEST convenience, not a security control: mockContext()
    // builds `sql: null`, and stepExecutor — the only caller that reaches a node in
    // production — always passes the real `sql` proxy, so this is unconditionally
    // true for tenant traffic. Do not lean on it as the thing that keeps user code
    // out of this process: that is `assertInProcessVmAllowed()` inside
    // executeCodeBlock, which keys on the process rather than on the request and so
    // still holds if a future trigger arrives without the context assumed here.
    const hasSqlContext = Boolean((ctx as { sql?: unknown }).sql);
    const runtimeSettings = hasSqlContext ? (await import("../../../core/config")).getSettings() : null;
    const forcePoolIsolation = isPoolMode() && hasSqlContext && runtimeSettings?.POOL_FORCE_CF_JS !== false;
    const effectiveRuntime = getEffectiveJavaScriptCodeRuntime(ctx.input, forcePoolIsolation);
    if (effectiveRuntime === "cf") {
      // Every Cloudflare invocation is a node the Compute migration has not
      // captured. Grep `js_runtime_fallback_to_cf` in the pool-engine logs to
      // see which gate let it through before changing any of them.
      logger.info("js_runtime_fallback_to_cf", JSON.stringify({
        ...computeDecision,
        endpoint: String(ctx.context.currentUser?.endpoint_name || ctx.context.currentUser?.workflow_id || ""),
        node_id: String(ctx.step?.id || ""),
        runtime_param: getJavaScriptCodeRuntime(ctx.input),
        forced_by_pool: forcePoolIsolation,
      }));
      const { getSettings } = await import("../../../core/config");
      const settings = getSettings();
      if (!settings.CF_FUNCTIONS_ENABLED || !settings.CF_FN_DISPATCHER_URL) {
        throw new CodeSandboxError(
          "JavaScript in pool mode requires the isolated Cloudflare Functions runtime, but it is not enabled for this environment.",
        );
      }
      const { cfScriptName, invokeCfFunction } = await import("../../../core/cf-functions/deploy");
      const { createCfRpcToken } = await import("../../../core/security");
      const { requestProjectIdStorage } = await import("../../../core/db");
      const { isDraftMode } = await import("../../../core/current-project");
      const projectId = requestProjectIdStorage.getStore() || "";
      const endpointId = String(ctx.context.currentUser?.workflow_id || "");
      const nodeId = String(ctx.step?.id || "");
      const cu = ctx.context.currentUser as Record<string, any> | undefined;
      const draftMode = isDraftMode();
      const scriptName = cfScriptName(projectId, endpointId, nodeId, draftMode);
      const cfTimeout = Math.min(Math.max(ctx.input.timeout_ms || 5000, 100), 30000);

      // Límite de invocaciones por plan (scope = organización). El preview (draft) no cuenta.
      let cfQuotaScope: string | null = null;
      if (!draftMode) {
        const { requestConfigStorage } = await import("../../../core/db");
        const { CfQuotaManager } = await import("../../../core/cfQuota");
        const planConfig = requestConfigStorage.getStore();
        const cfLimit = planConfig?.cf_max_invocations_per_month ?? 0;
        const scopeId = planConfig?.organization_id || projectId;
        if (cfLimit > 0 && scopeId) {
          const quota = await CfQuotaManager.getInstance().checkAndIncrement(scopeId, cfLimit);
          if (!quota.allowed) {
            throw new CodeSandboxError(
              `Límite mensual de invocaciones de funciones del plan alcanzado (${quota.limit}). Sube de plan para ampliarlo.`,
            );
          }
          cfQuotaScope = scopeId; // para devolver el slot si la invocación falla
        }
      }

      let cfResult;
      try {
        cfResult = await invokeCfFunction(
          scriptName,
          {
            data: inputData,
            input: ctx.context.initialData ?? {},
            automation:
              ctx.context.initialData && typeof ctx.context.initialData === "object"
                ? (ctx.context.initialData as Record<string, any>).__automation__ ?? {}
                : {},
            nodes: nodesMap,
            user,
            env: envVars,
            __rpc_token__: projectId
              ? createCfRpcToken(projectId, {
                  depth: Number(cu?.agent_workflow_depth ?? 0),
                  workflowStack: Array.isArray(cu?.agent_workflow_stack) ? cu.agent_workflow_stack : [],
                  userId: user?.id,
                  userRole: user?.role,
                  userEmail: user?.email,
                })
              : undefined,
          },
          { timeoutMs: cfTimeout },
        );
      } catch (err) {
        if (cfQuotaScope) {
          const { CfQuotaManager } = await import("../../../core/cfQuota");
          await CfQuotaManager.getInstance().release(cfQuotaScope);
        }
        throw err;
      }
      emitNodeConsoleLogs(cfResult.logs, ctx); // logs del edge → mismos canales que el vm
      return cfResult.output;
    }

    // Self-host: run the code out of process (no platform secrets there). See js-runner.ts.
    if (hasSqlContext) {
      const { getSettings } = await import("../../../core/config");
      const settings = getSettings();
      if (settings.JS_RUNNER_URL) {
        const { requestConfigStorage, requestProjectIdStorage } = await import("../../../core/db");
        const { createCfRpcToken } = await import("../../../core/security");
        const { runInJsRunner } = await import("./js-runner");
        const planConfig = requestConfigStorage.getStore();
        const projectId = requestProjectIdStorage.getStore() || "";
        if (!projectId) throw new CodeSandboxError("JavaScript runner: no project in context.");
        const maxRunnerTimeout = planConfig?.js_code_max_timeout_ms ?? settings.JS_CODE_MAX_TIMEOUT_MS;
        const runnerTimeout = Math.min(Math.max(ctx.input.timeout_ms || 5000, 100), maxRunnerTimeout);
        const cu = ctx.context.currentUser as Record<string, any> | undefined;
        const result = await runInJsRunner(settings, {
          projectId,
          code,
          data: inputData,
          input: ctx.context.initialData ?? {},
          nodes: nodesMap,
          user,
          env: envVars,
          secrets: ctx.secrets ?? {},
          timeoutMs: runnerTimeout,
          rpcToken: createCfRpcToken(projectId, {
            depth: Number(cu?.agent_workflow_depth ?? 0),
            workflowStack: Array.isArray(cu?.agent_workflow_stack) ? cu.agent_workflow_stack : [],
            userId: user?.id,
            userRole: user?.role,
            userEmail: user?.email,
            // Valid only while this execution can still be running.
            ttlSeconds: Math.ceil(runnerTimeout / 1000) + 60,
          }),
        });
        emitNodeConsoleLogs(result.logs, ctx);
        return result.output;
      }
    }

    // Load plan-based limits and helpers only when sql is available (real execution).
    // These imports are lazy to avoid loading security.ts at parse time (breaks CI without JWT env).
    let maxTimeout = 5000;
    let helpers: CodeBlockContext["helpers"];
    if (ctx.sql) {
      const { getSettings } = await import("../../../core/config");
      const { requestConfigStorage } = await import("../../../core/db");
      const { createSandboxHelpers } = await import("./helpers");
      const { StorageClient } = await import("../../../core/storage");

      const settings = getSettings();
      const planConfig = requestConfigStorage.getStore();
      maxTimeout = planConfig?.js_code_max_timeout_ms ?? settings.JS_CODE_MAX_TIMEOUT_MS;

      const currentUser = ctx.context.currentUser as Record<string, any> | undefined;
      const sandboxHelpers = createSandboxHelpers(
        {
          sql: ctx.sql,
          storageClient: new StorageClient(undefined, currentUser),
          currentUser: currentUser ?? undefined,
          abortSignal: ctx.abortSignal,
          depth: Number(currentUser?.agent_workflow_depth ?? 0),
          workflowStack: Array.isArray(currentUser?.agent_workflow_stack)
            ? currentUser.agent_workflow_stack
            : [],
        },
        {
          db: planConfig?.js_code_max_db_calls ?? settings.JS_CODE_MAX_DB_CALLS,
          http: planConfig?.js_code_max_http_calls ?? settings.JS_CODE_MAX_HTTP_CALLS,
          storage: planConfig?.js_code_max_storage_calls ?? settings.JS_CODE_MAX_STORAGE_CALLS,
          dypai: planConfig?.js_code_max_dypai_calls ?? settings.JS_CODE_MAX_DYPAI_CALLS,
        },
      );
      helpers = {
        db: sandboxHelpers.db as any,
        http: sandboxHelpers.http as any,
        dypai: sandboxHelpers.dypai as any,
        storage: sandboxHelpers.storage as any,
      };
    }

    const codeContext: CodeBlockContext = {
      data: inputData,
      input: ctx.context.initialData ?? {},
      nodes: nodesMap,
      user,
      env: envVars,
      // Secretos de proyecto (type='custom') resueltos por nombre → ctx.secrets.X
      secrets: ctx.secrets ?? {},
      helpers,
    };

    // Clamp timeout: user can request up to the plan max, never more
    const timeoutMs = Math.min(Math.max(ctx.input.timeout_ms || 5000, 100), maxTimeout);
    if (typeof ctx.input.timeout_ms === "number" && ctx.input.timeout_ms > maxTimeout) {
      logger.warn(`[javascript_code] timeout_ms=${ctx.input.timeout_ms} exceeds the project js_code_max_timeout_ms=${maxTimeout}; running with ${timeoutMs} ms (DYP-401)`);
    }

    const result = await executeCodeBlock(code, codeContext, {
      timeout: timeoutMs,
      maxConsoleLogs: 50,
    });

    // Emit captured console logs as user logs (mismo camino que el path CF).
    emitNodeConsoleLogs(result.logs, ctx);

    return result.output;
  },

  // ── Error normalization ─────────────────────────────────────────────

  normalizeError: (args) => {
    const err = args.error;
    if (err instanceof CodeSandboxError) return err.message;
    if (err.message?.includes("timed out")) return err.message;
    return `JavaScript execution error: ${err.message || err.toString?.() || "Unknown error"}`;
  },
});

/**
 * Reproduce los console.* capturados (del vm o del edge CF) como user-logs: por
 * debugEventBus (stream en vivo) + log estructurado. Mismo formato para ambos runtimes.
 */
function emitNodeConsoleLogs(
  logs: Array<{ level: string; args: unknown[] }>,
  ctx: any,
): void {
  if (!logs || logs.length === 0) return;
  const executionId = ctx.context.currentUser?.execution_id;
  const workflowId = ctx.context.currentUser?.workflow_id;
  const nodeId = ctx.step?.id;
  const nodeType = ctx.step?.node_type || "javascript_code";
  const nodeLabel = ctx.step?.label || "JavaScript Code";
  for (const log of logs) {
    const msg = log.args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");
    const fullMessage = `[console.${log.level}] ${msg}`;
    if (executionId) {
      void debugEventBus.emit({
        execution_id: executionId,
        type: "node_log",
        level: log.level === "error" ? "error" : log.level === "warn" ? "warn" : "info",
        cat: "console",
        node_id: nodeId,
        node_type: nodeType,
        node_label: nodeLabel,
        msg: fullMessage,
        payload: {
          workflow_id: workflowId,
          node_type: nodeType,
          node_label: nodeLabel,
          console_level: log.level,
        },
      });
    }
    const entry = {
      scope: "user",
      level: log.level === "error" ? "warn" : log.level === "warn" ? "warn" : "info",
      cat: "node",
      msg: fullMessage,
      ts: new Date().toISOString(),
      meta: {
        execution_id: executionId,
        workflow_id: workflowId,
        node_id: nodeId,
        node_type: nodeType,
        node_label: nodeLabel,
        console_level: log.level,
      },
    };
    console.error(JSON.stringify(entry));
  }
}
