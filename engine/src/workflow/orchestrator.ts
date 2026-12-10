import { WorkflowContext } from "./context";
import { validateWorkflowQueryContracts } from "./nodes/dypai-database/query-result-contract";
import { GraphScheduler, GraphConfig } from "./graphScheduler";
import { telemetry } from "../core/telemetry";
import { getSettings } from "../core/config";
import { logger } from "../core/logger";
import { buildGateTelemetry } from "../core/gate-telemetry";
import { userLogWorkflow } from "../core/userLog";
import { debugEventBus } from "../core/debugEventBus";
import { requestConfigStorage, requestProjectIdStorage, requestDraftModeStorage } from "../core/db";
import { acquireGate, releaseGate, acquireLiveGate, releaseLiveGate } from "../middleware/pool-gate";
import { redactSecrets } from "../core/redact-secrets";
import { gateWorkMode, operationGateStorage, type OperationGateState } from "../core/work-slot";
import { isGateOwned, markGateOwned } from "../core/gate-context";
import { bindWorkflowExecutionIdentity } from "./execution-identity";
import {
  assertExpectations,
  describeRunFailure,
  prepareExpectations,
  type ExpectResult,
  type PreparedExpectations,
} from "./expectations";

export interface WorkflowDefinition {
  id?: string;
  name?: string;
  nodes?: any[];
  edges?: any[];
  on_error?: "stop" | "continue";
  timeout_seconds?: number;
  /** Conditions the final response must satisfy (DYP-266); see ./expectations. */
  expectations?: unknown;
  /** Compiler metadata; `response_cardinality` shapes what the expectations see. */
  metadata?: Record<string, unknown>;
}

export interface ExecutionOptions {
  debug?: boolean;
  stop_at_node?: string;
  abortSignal?: AbortSignal;
  /** Every database node runs in a READ ONLY transaction. */
  read_only_database?: boolean;
  /** Core passed a learned capability: only nodes within this effect may run. */
  learned_effect?: "read" | "write";
  learned_binding?: string;
  learned_endpoint_id?: string;
}

class WorkflowTimeoutError extends Error {
  constructor(timeoutSeconds: number) {
    super(`Workflow excedió el tiempo máximo de ejecución (${timeoutSeconds}s).`);
    this.name = "WorkflowTimeoutError";
  }
}

const getAbortReason = (signal?: AbortSignal): Error => {
  if (signal?.reason instanceof Error) return signal.reason;
  return new Error("Workflow execution was aborted.");
};

const withTimeout = async <T>(
  promise: Promise<T>,
  timeoutSeconds: number | undefined,
  abortController: AbortController,
  externalAbortSignal?: AbortSignal
): Promise<T> => {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let cleanupExternalAbort: (() => void) | undefined;
  const races: Promise<T>[] = [promise];

  if (timeoutSeconds && timeoutSeconds > 0) {
    races.push(new Promise<T>((_, reject) => {
      timeoutId = setTimeout(() => {
        const timeoutError = new WorkflowTimeoutError(timeoutSeconds);
        if (!abortController.signal.aborted) {
          abortController.abort(timeoutError);
        }
        reject(timeoutError);
      }, timeoutSeconds * 1000);
    }));
  }

  if (externalAbortSignal) {
    races.push(new Promise<T>((_, reject) => {
      const onAbort = () => {
        const reason = getAbortReason(externalAbortSignal);
        if (!abortController.signal.aborted) {
          abortController.abort(reason);
        }
        reject(reason);
      };

      if (externalAbortSignal.aborted) {
        onAbort();
        return;
      }

      externalAbortSignal.addEventListener("abort", onAbort, { once: true });
      cleanupExternalAbort = () => externalAbortSignal.removeEventListener("abort", onAbort);
    }));
  }

  try {
    return await Promise.race(races);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    cleanupExternalAbort?.();
  }
};

export class Orchestrator {
  private static instance: Orchestrator;

  private constructor() {}

  public static getInstance(): Orchestrator {
    if (!Orchestrator.instance) {
      Orchestrator.instance = new Orchestrator();
    }
    return Orchestrator.instance;
  }

  /**
   * Ejecuta un workflow completo (Secuencial v1 o Grafo v2)
   */
  public async executeWorkflow(
    definition: WorkflowDefinition,
    initialData: any,
    currentUser: any,
    appId: string,
    providedWorkflowId?: string,
    options?: ExecutionOptions
  ): Promise<any> {
    const startTime = Date.now();
    const workflowId = providedWorkflowId || definition.id || "dynamic";
    const executionId = currentUser?.execution_id || crypto.randomUUID();
    const executionIdentity = bindWorkflowExecutionIdentity(currentUser, workflowId, executionId);
    const userId = currentUser?.id || "anonymous";
    const endpointName = currentUser?.endpoint_name;
    const triggerSource = currentUser?.trigger_source || "api";
    const requestId = currentUser?.request_id;
    
    void debugEventBus.emit({
      execution_id: executionId,
      type: "execution_started",
      msg: `Workflow started${endpointName ? ` via /${endpointName}` : ""}`,
      payload: {
        workflow_id: workflowId,
        endpoint_name: endpointName,
        trigger_source: triggerSource,
      },
    }, { debug: options?.debug === true });

    userLogWorkflow.started(workflowId, endpointName);
    
    const settings = getSettings();
    // Priority: workflow-level override > plan config > global setting > fallback
    const projectConfig = requestConfigStorage.getStore();
    const planTimeout = projectConfig?.workflow_timeout_seconds;
    const abortController = new AbortController();
    const externalAbortSignal = options?.abortSignal;
    let gateAcquired = false;
    let gateInherited = false;
    let gateWaitMs = 0;
    let gateAdmitLatencyMs = 0;
    let gateQueued = false;
    let deferredGateRelease = false;
    let releaseGateOwnership: (() => void) | null = null;
    // Capacidad Fase 2: en enforce la admisión es por VIVAS; en off/shadow, la
    // clave histórica ("conc"). Recordar cuál se tomó para soltar la misma.
    const workMode = gateWorkMode();
    let gateKind: "conc" | "live" = "conc";
    let opGateState: OperationGateState | null = null;
    let runWorkflowPromise: Promise<{ lastResult: any; context: WorkflowContext }> | null = null;
    // Para redactar mensajes y stacks del fallo con los secretos de ESTA
    // ejecución (DYP-348); el contexto nace dentro de runWorkflow.
    let workflowContext: WorkflowContext | null = null;
    // Expectativas del flow (DYP-266): la definición se valida ANTES de
    // ejecutar un solo nodo (y EXPECTATIONS_MODE=reject las rechaza ahí), la
    // respuesta se juzga DESPUÉS del nodo de retorno.
    let preparedExpectations: PreparedExpectations | undefined;
    let expectResult: ExpectResult | undefined;
    // TEMPORAL: suelo mínimo de timeout para todos los planes (WORKFLOW_MIN_TIMEOUT_SECONDS),
    // para que workflows lentos (p.ej. generación de imagen) no se corten en planes con
    // timeout bajo (Free=10s, Lite=20s). Retirar cuando exista el budget por-organización.
    const resolvedTimeoutSeconds = Number(
      definition.timeout_seconds ?? planTimeout ?? settings.WORKFLOW_GLOBAL_TIMEOUT_SECONDS ?? 120
    );
    const timeoutSeconds = Math.max(resolvedTimeoutSeconds, settings.WORKFLOW_MIN_TIMEOUT_SECONDS || 0);
    // Captured once: which engine surface is serving this run. Workers
    // (cron / webhook / telegram) don't run inside the draft overlay, so
    // when the store is undefined we default to "live".
    const environment: "live" | "draft" =
      requestDraftModeStorage.getStore() === true ? "draft" : "live";

    try {
      // 0. Expectativas: una definición que no se puede interpretar no llega a
      // producir efectos; falla aquí, con telemetría y evento, sin plaza.
      preparedExpectations = prepareExpectations(definition, settings.EXPECTATIONS_MODE);
      validateWorkflowQueryContracts(definition, settings.QUERY_RESULT_V2_MODE);

      // 1. Concurrency control — waits in priority queue if slots are full.
      // Sub-executions (dypai.run, agent tools) INHERIT the slot their parent
      // already holds for this project instead of re-acquiring it: otherwise a
      // chained workflow deadlocks against its own max_concurrency (capacity
      // Fase 1; flagged in AUDITORIA_ENGINE_2026-05-29).
      gateInherited = Boolean(projectConfig && isGateOwned(appId));
      if (projectConfig && !gateInherited) {
        // La espera en cola se acota por el reloj de ESTA operación y se
        // cancela si el llamante muere (DYP-345 / DYP-346): un hijo lanzado
        // con dypai.run no espera 90 s una plaza que ya no va a usar, ni deja
        // al padre reteniendo la suya hasta que él venza.
        const gateOptions = {
          maxWaitMs: timeoutSeconds * 1000,
          signal: externalAbortSignal,
          onMetrics: (metrics: { admitLatencyMs: number; queued: boolean }) => {
            gateAdmitLatencyMs = metrics.admitLatencyMs;
            gateQueued = metrics.queued;
          },
        };
        const gateWaitStartedAt = Date.now();
        try {
          if (workMode === "enforce") {
            gateKind = "live";
            gateAcquired = await acquireLiveGate(
              appId,
              projectConfig,
              settings.GATE_LIVE_MULTIPLIER || 5,
              gateOptions,
            );
          } else {
            gateAcquired = await acquireGate(appId, projectConfig, gateOptions);
          }
        } finally {
          gateWaitMs = Date.now() - gateWaitStartedAt;
        }
        if (gateAcquired) releaseGateOwnership = markGateOwned(appId);
      }

      const runWorkflow = async (): Promise<{ lastResult: any; context: WorkflowContext }> => {
        // 2. Crear contexto
        const safeInitialData = initialData && typeof initialData === "object"
          ? { ...initialData }
          : initialData;
        if (safeInitialData && typeof safeInitialData === "object") {
          delete (safeInitialData as any).current_user;
        }
        const context = new WorkflowContext(safeInitialData, executionIdentity, {
          readOnlyDatabase: options?.read_only_database === true,
          learnedEffect: options?.learned_effect === "read" || options?.learned_effect === "write" ? options.learned_effect : undefined,
          learnedBinding: options?.learned_binding,
          learnedEndpointId: options?.learned_endpoint_id,
          abortSignal: abortController.signal,
          debug: options?.debug === true,
        });
        workflowContext = context;
        let lastResult: any = null;

    // 3. Ejecución por Grafo (v2)
    if (definition.nodes && Array.isArray(definition.nodes)) {
      // Extraer edges de la raíz o de canvas.edges (compatibilidad frontend)
      const edges = definition.edges || (definition as any).canvas?.edges || [];
      
      // Si no hay nodos, pero estamos en debug, devolver éxito vacío
      if (definition.nodes.length === 0 && options?.debug) {
        return {
          lastResult: { message: "Workflow vacío ejecutado en modo debug" },
          context,
        };
      }

      const scheduler = new GraphScheduler({
            nodes: definition.nodes,
            edges: edges,
            on_error: definition.on_error || "stop"
          }, context);
          lastResult = await scheduler.run(options?.stop_at_node);

          // DYP-266: la respuesta ya existe; ahora se comprueba lo que el flow
          // prometió sobre ella. Corre dentro del plazo y de la plaza de ESTA
          // ejecución, después de cualquier retorno (normal, rama, anticipado)
          // y fuera del alcance de `on_error: continue`, que solo absorbe
          // nodos. Una ejecución parcial (stop_at_node) no tiene respuesta
          // final que juzgar.
          if (preparedExpectations && !options?.stop_at_node) {
            expectResult = assertExpectations(definition, lastResult, context.secretSources(), preparedExpectations);
          }
        }

        return { lastResult, context };
      };

      // Capacidad Fase 2: presupuesto y métricas de la operación, visibles para
      // los nodos vía ALS (huecos de trabajo, soltar-al-esperar).
      opGateState = projectConfig && workMode !== "off"
        ? {
            projectId: appId,
            config: projectConfig,
            mode: workMode,
            deadlineAt: startTime + timeoutSeconds * 1000,
            metrics: { yields: 0, workWaitMs: 0, shadowOverLimit: 0 },
          }
        : null;
      const workflowExecution = opGateState
        ? operationGateStorage.run(opGateState, () => runWorkflow())
        : runWorkflow();
      runWorkflowPromise = workflowExecution;
      const { lastResult, context } = await withTimeout(
        workflowExecution,
        timeoutSeconds,
        abortController,
        externalAbortSignal
      );

      // 5. Registrar telemetría (Éxito)
      const duration = Date.now() - startTime;

      void debugEventBus.emit({
        execution_id: executionId,
        type: "execution_completed",
        msg: `Workflow completed in ${duration}ms`,
        payload: {
          workflow_id: workflowId,
          endpoint_name: endpointName,
          trigger_source: triggerSource,
          duration_ms: duration,
          node_count: definition.nodes?.length,
        },
      }, { debug: options?.debug === true });

      userLogWorkflow.completed(workflowId, duration, definition.nodes?.length);
      telemetry.trackExecution({
        project_id: appId,
        user_id: userId,
        workflow_id: workflowId,
        status: "success",
        duration_ms: duration,
        endpoint_name: endpointName,
        trigger_source: triggerSource,
        request_id: requestId,
        execution_id: executionId,
        environment,
        metadata: {
          nodes: definition.nodes?.length,
          ...(expectResult ? { expect_result: { passed: true, evaluated: expectResult.evaluated } } : {}),
          ...(projectConfig
            ? {
                gate: buildGateTelemetry({
                  mode: workMode,
                  kind: gateKind,
                  inherited: gateInherited,
                  acquired: gateAcquired,
                  waitMs: gateWaitMs,
                  admitLatencyMs: gateAdmitLatencyMs,
                  queued: gateQueued,
                  operationMetrics: opGateState?.metrics,
                }),
              }
            : {}),
        }
      }).catch(err => logger.error("Failed to track execution", err));

      // En modo debug, devolver snapshot completo con inputs/outputs por nodo
      if (options?.debug) {
        return {
          result: lastResult,
          execution: context?.getExecutionSnapshot?.() ?? { nodes_results: {}, nodes_inputs: {} },
        };
      }

      return lastResult;

    } catch (error: any) {
      if (abortController.signal.aborted && gateAcquired && runWorkflowPromise) {
        deferredGateRelease = true;
        const pid = requestProjectIdStorage.getStore() || appId;
        void runWorkflowPromise
          .finally(() => {
            releaseGateOwnership?.();
            return gateKind === "live" ? releaseLiveGate(pid) : releaseGate(pid);
          })
          .catch((deferredError) => {
            if (!abortController.signal.aborted) {
              logger.warn("Deferred workflow cleanup failed", deferredError);
            }
          });
      }

      // Registrar telemetría (Error)
      const duration = Date.now() - startTime;
      const status = error instanceof WorkflowTimeoutError ? "timeout" : "error";
      // Ni el mensaje ni el stack salen con un secreto del proyecto o una
      // credencial dentro (DYP-348): una URL con token en un error de
      // proveedor llegaba entera al panel, a search_logs y al llamante.
      // (anotación explícita: TS estrecha a `never` una variable asignada dentro del closure de runWorkflow)
      const secrets = (workflowContext as WorkflowContext | null)?.secretSources() ?? [];
      const failure = redactSecrets(describeRunFailure(error), secrets);
      const safeMessage = redactSecrets(String(error?.message ?? "Unknown error"), secrets);
      const safeStack = typeof error?.stack === "string" ? redactSecrets(error.stack, secrets) : undefined;
      if (error && typeof error === "object") {
        if (error.message !== safeMessage) error.message = safeMessage;
        if (safeStack !== undefined && error.stack !== safeStack) error.stack = safeStack;
        if (failure.error_detail?.cause) error.cause = failure.error_detail.cause;
        if (failure.error_detail?.expect_result) error.expect_result = failure.error_detail.expect_result;
      }

      void debugEventBus.emit({
        execution_id: executionId,
        type: "execution_failed",
        error: safeMessage,
        error_type: error?.name || "Error",
        msg: `Workflow failed after ${duration}ms: ${safeMessage}`,
        payload: {
          workflow_id: workflowId,
          endpoint_name: endpointName,
          trigger_source: triggerSource,
          status,
          duration_ms: duration,
          ...(failure.reason_code ? { reason_code: failure.reason_code } : {}),
          ...failure.error_detail,
        },
      }, { debug: options?.debug === true, secrets });

      if (error instanceof WorkflowTimeoutError) {
        userLogWorkflow.timeout(workflowId, timeoutSeconds);
      } else {
        userLogWorkflow.failed(workflowId, safeMessage, duration, error);
      }
      telemetry.trackExecution({
        project_id: appId,
        user_id: userId,
        workflow_id: workflowId,
        status,
        duration_ms: duration,
        endpoint_name: endpointName,
        trigger_source: triggerSource,
        request_id: requestId,
        execution_id: executionId,
        environment,
        error_message: safeMessage,
        metadata: {
          stack: safeStack,
          type: error.name,
          ...(failure.reason_code ? { reason_code: failure.reason_code } : {}),
          ...failure.error_detail,
          ...(projectConfig
            ? {
                gate: buildGateTelemetry({
                  mode: workMode,
                  kind: gateKind,
                  inherited: gateInherited,
                  acquired: gateAcquired,
                  waitMs: gateWaitMs,
                  admitLatencyMs: gateAdmitLatencyMs,
                  queued: gateQueued,
                  operationMetrics: opGateState?.metrics,
                }),
              }
            : {}),
        }
      }).catch(err => logger.error("Failed to track execution", err));

      throw error;
    } finally {
      if (gateAcquired && !deferredGateRelease) {
        const pid = requestProjectIdStorage.getStore() || appId;
        releaseGateOwnership?.();
        void (gateKind === "live" ? releaseLiveGate(pid) : releaseGate(pid));
      }
    }
  }

}

export const orchestrator = Orchestrator.getInstance();
export default orchestrator;
