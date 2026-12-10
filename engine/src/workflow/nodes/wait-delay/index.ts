import { defineNode } from "../types";
import { yieldWorkWhile } from "../../../core/work-slot";
import type { NodeExecutionContext, NodeValidationIssue } from "../types";

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("Workflow execution was aborted while waiting.");
  error.name = "AbortError";
  return error;
}

/**
 * `Bun.sleep()` cannot be interrupted. A delayed child used to keep running
 * after its parent had timed out, which made the synthetic parent-death probe
 * lie about cancellation and consumed a live execution until the delay ended.
 */
async function sleepWithAbort(waitMs: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await Bun.sleep(waitMs);
    return;
  }
  if (signal.aborted) throw abortError(signal);

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, waitMs);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// ─── Node Definition ──────────────────────────────────────────────

export const WaitDelayNode = defineNode({
  type: "wait_delay",
  displayName: "Wait / Delay",
  description: "Pause workflow execution for a specified duration. Useful for rate limiting, polling, and timed sequences.",
  icon: "lucide:timer",
  color: "#6366f1",
  version: "0.0.1",
  category: "Core",
  callableByAgent: false,

  parameters: [
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      required: true,
      default: "delay",
      options: [
        { name: "Fixed Delay", value: "delay", description: "Wait a fixed amount of time." },
        { name: "Delay Until", value: "until", description: "Wait until a specific timestamp." },
      ],
      visibility: "both",
    },

    // ── Fixed delay ──
    {
      name: "duration",
      displayName: "Duration",
      type: "number",
      required: true,
      default: 1000,
      description: "Time to wait.",
      displayOptions: { show: { operation: ["delay"] } },
      visibility: "both",
    },
    {
      name: "unit",
      displayName: "Unit",
      type: "options",
      default: "ms",
      options: [
        { name: "Milliseconds", value: "ms" },
        { name: "Seconds", value: "s" },
        { name: "Minutes", value: "m" },
      ],
      displayOptions: { show: { operation: ["delay"] } },
      visibility: "both",
    },

    // ── Until timestamp ──
    {
      name: "timestamp",
      displayName: "Wait Until (ISO 8601)",
      type: "string",
      placeholder: "2026-03-01T12:00:00Z",
      description: "ISO 8601 timestamp. If in the past, continues immediately.",
      displayOptions: { show: { operation: ["until"] } },
      visibility: "both",
    },

    // ── Passthrough ──
    {
      name: "passthrough_data",
      displayName: "Passthrough Data",
      type: "json",
      description: "Optional data to pass through. If empty, passes previous node output.",
      typeOptions: { widget: "json_editor" },
      visibility: "both",
    },
  ],

  validate: (params: Record<string, any>): NodeValidationIssue[] => {
    const issues: NodeValidationIssue[] = [];
    const { operation, duration, timestamp } = params;

    // ── delay: duration debe ser > 0 ─────────────────────────────────────────
    if (operation === "delay" || !operation) {
      const value = duration ?? 1000;
      const hasPlaceholder = typeof duration === "string" && duration.includes("${");
      if (!hasPlaceholder && typeof value === "number" && value <= 0) {
        issues.push({
          error: "invalid_parameter",
          detail: "'Duration' debe ser mayor que 0.",
        });
      }
    }

    // ── until: timestamp debe ser ISO 8601 válido ─────────────────────────────
    if (operation === "until") {
      const hasPlaceholder = typeof timestamp === "string" && timestamp.includes("${");
      if (!timestamp && !hasPlaceholder) {
        issues.push({
          error: "parameter_missing",
          detail: "'Wait Until' es obligatorio cuando operation=until. Formato ISO 8601. Ej: 2026-03-01T12:00:00Z",
        });
      } else if (timestamp && !hasPlaceholder) {
        const parsed = new Date(timestamp);
        if (isNaN(parsed.getTime())) {
          issues.push({
            error: "invalid_parameter",
            detail: `'Wait Until' tiene un formato inválido: '${timestamp}'. Usa ISO 8601. Ej: 2026-03-01T12:00:00Z`,
          });
        }
      }
    }

    return issues;
  },

  run: async (ctx: NodeExecutionContext) => {
    const { operation } = ctx.input;
    let waitMs: number;

    switch (operation) {
      case "delay": {
        const duration = ctx.input.duration || 1000;
        const unit = ctx.input.unit || "ms";

        switch (unit) {
          case "s": waitMs = duration * 1000; break;
          case "m": waitMs = duration * 60 * 1000; break;
          default:  waitMs = duration; break;
        }
        break;
      }

      case "until": {
        const timestamp = ctx.input.timestamp;
        if (!timestamp) throw new Error("Timestamp is required for 'until' mode.");

        const targetTime = new Date(timestamp).getTime();
        if (isNaN(targetTime)) throw new Error(`Invalid timestamp: ${timestamp}`);

        waitMs = Math.max(0, targetTime - Date.now());
        break;
      }

      default:
        throw new Error(`Unknown Wait operation: ${operation}`);
    }

    // Cap at 5 minutes to avoid blocking workers too long
    const maxWait = 5 * 60 * 1000;
    waitMs = Math.min(waitMs, maxWait);

    if (waitMs > 0) {
      // Esperar no es trabajar: suelta el hueco de trabajo mientras duerme
      // (capacidad Fase 2). La operación sigue contando como viva.
      await yieldWorkWhile(() => sleepWithAbort(waitMs, ctx.abortSignal));
    }

    // Passthrough data
    const passthrough = ctx.input.passthrough_data;
    if (passthrough && typeof passthrough === "object" && Object.keys(passthrough).length > 0) {
      return passthrough;
    }

    // Pass previous node output
    const nodeResults = ctx.context.nodesResults;
    if (nodeResults && Object.keys(nodeResults).length > 0) {
      return Object.values(nodeResults).pop();
    }

    return { waited_ms: waitMs };
  },
});
