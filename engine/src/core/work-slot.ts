import { AsyncLocalStorage } from "node:async_hooks";
import { getSettings } from "./config";
import { logger } from "./logger";
import { requestConfigStorage, requestProjectIdStorage } from "./db";
import { isPoolMode, type ProjectConfig } from "./project-config";
import {
  acquireWorkSlot,
  releaseWorkSlot,
  shadowWorkDelta,
} from "../middleware/pool-gate";

/**
 * Capacidad Fase 2 — el contador de TRABAJO ("cocineros").
 *
 * Un nodo retiene un hueco de trabajo mientras ejecuta de verdad y lo SUELTA
 * durante las esperas externas (HTTP a terceros, proveedor de IA, sub-workflow,
 * delay), retomándolo al despertar. Patrón Trigger.dev: «solo los runs
 * ejecutándose activamente cuentan». La admisión (¿cabe una operación más?) la
 * lleva el contador de VIVAS en el orquestador.
 *
 * Modos (GATE_WORK_MODE):
 *   off     → todo aquí es no-op: Fase 1 intacta.
 *   shadow  → mide (contador sombra en Redis) y registra divergencias; jamás
 *             bloquea. Es lo que se observa 72 h antes de enforce.
 *   enforce → toma/suelta huecos reales sobre la clave histórica del gate.
 */

export type GateWorkMode = "off" | "shadow" | "enforce";

export function gateWorkMode(): GateWorkMode {
  if (!isPoolMode()) return "off";
  return (getSettings().GATE_WORK_MODE as GateWorkMode) || "off";
}

/** Estado por OPERACIÓN (sembrado por el orquestador alrededor de runWorkflow). */
export interface OperationGateState {
  projectId: string;
  config: ProjectConfig;
  mode: GateWorkMode;
  /** Fin del presupuesto de la operación: retomar jamás espera más allá. */
  deadlineAt: number;
  metrics: {
    yields: number;
    workWaitMs: number;
    shadowOverLimit: number;
  };
}

export const operationGateStorage = new AsyncLocalStorage<OperationGateState>();

/** Estado por EJECUCIÓN DE NODO (sembrado por stepExecutor alrededor de run()). */
interface NodeWorkState {
  held: boolean;
}

export const nodeWorkStorage = new AsyncLocalStorage<NodeWorkState>();

function remainingBudgetMs(op: OperationGateState): number {
  return Math.max(250, op.deadlineAt - Date.now());
}

/** Toma el hueco de trabajo para el nodo que empieza. Llamado por stepExecutor. */
export async function enterNodeWork(): Promise<NodeWorkState | null> {
  const op = operationGateStorage.getStore();
  if (!op || op.mode === "off") return null;

  if (op.mode === "shadow") {
    const value = await shadowWorkDelta(op.projectId, 1);
    if (value > op.config.max_concurrency) {
      op.metrics.shadowOverLimit += 1;
      logger.warn(
        `[gate-shadow] work concurrency ${value} > limit ${op.config.max_concurrency} project=${op.projectId}`,
      );
    }
    return { held: true };
  }

  const started = Date.now();
  await acquireWorkSlot(op.projectId, op.config, remainingBudgetMs(op));
  op.metrics.workWaitMs += Date.now() - started;
  return { held: true };
}

/** Suelta el hueco al terminar el nodo. Idempotente vía `held`. */
export async function leaveNodeWork(node: NodeWorkState | null): Promise<void> {
  const op = operationGateStorage.getStore();
  if (!op || op.mode === "off" || !node || !node.held) return;
  node.held = false;
  if (op.mode === "shadow") {
    await shadowWorkDelta(op.projectId, -1);
    return;
  }
  await releaseWorkSlot(op.projectId);
}

/**
 * «Soltar al esperar»: envuelve una espera externa. Suelta el hueco del nodo
 * actual, ejecuta la espera, y lo retoma (encolando con la prioridad del
 * tamaño, acotado por el presupuesto restante de la operación).
 *
 * Fuera de un nodo instrumentado (modo off, dedicado, contexto no sembrado)
 * es transparente: ejecuta `fn` tal cual.
 */
export interface YieldWorkOptions {
  /** Abort the resume wait (e.g. the caller's own deadline/cancellation). */
  signal?: AbortSignal;
  /** Never wait to resume past this instant, even if the operation budget is longer. */
  deadlineAt?: number;
}

export async function yieldWorkWhile<T>(fn: () => Promise<T>, options: YieldWorkOptions = {}): Promise<T> {
  const op = operationGateStorage.getStore();
  const node = nodeWorkStorage.getStore();
  if (!op || op.mode === "off" || !node || !node.held) {
    return fn();
  }

  node.held = false;
  op.metrics.yields += 1;
  if (op.mode === "shadow") {
    await shadowWorkDelta(op.projectId, -1);
  } else {
    await releaseWorkSlot(op.projectId);
  }

  try {
    return await fn();
  } finally {
    if (op.mode === "shadow") {
      const value = await shadowWorkDelta(op.projectId, 1);
      if (value > op.config.max_concurrency) op.metrics.shadowOverLimit += 1;
      node.held = true;
    } else {
      const started = Date.now();
      // Si el presupuesto de la operación se agota aquí, el error es el mismo
      // «Concurrency queue timeout» — y el timeout del workflow habría cortado
      // igualmente un instante después. Un llamante con plazo propio (p. ej.
      // pdf_render, 25 s) lo acota con `deadlineAt`/`signal`: si no retoma a
      // tiempo, falla sin hueco (held=false) y leaveNodeWork no suelta nada.
      const budget = options.deadlineAt === undefined
        ? remainingBudgetMs(op)
        : Math.min(remainingBudgetMs(op), Math.max(0, options.deadlineAt - Date.now()));
      // Con plazo propio: modo estricto del gate (sondeo incluido) hasta ese instante absoluto.
      await acquireWorkSlot(
        op.projectId,
        op.config,
        budget,
        options.signal,
        options.deadlineAt === undefined ? undefined : Math.min(options.deadlineAt, Math.max(op.deadlineAt, Date.now() + 250)),
      );
      op.metrics.workWaitMs += Date.now() - started;
      node.held = true;
    }
  }
}
