export interface GateTelemetryInput {
  mode: string;
  kind: "conc" | "live";
  inherited: boolean;
  acquired: boolean;
  waitMs: number;
  admitLatencyMs: number;
  queued: boolean;
  operationMetrics?: Record<string, number> | null;
}

/**
 * Stable metrics-db shape consumed by the capacity canary and search_logs.
 * Keep the admission fields present in every mode, including the Phase 1
 * (`off`) path; otherwise a green shadow rollout has no comparable baseline.
 */
export function buildGateTelemetry(input: GateTelemetryInput) {
  return {
    mode: input.mode,
    kind: input.kind,
    inherited: input.inherited,
    acquired: input.acquired,
    admitLatencyMs: Math.max(0, Math.round(input.admitLatencyMs)),
    queueWaitMs: Math.max(0, Math.round(input.waitMs)),
    queued: input.queued,
    ...(input.operationMetrics || {}),
  };
}
