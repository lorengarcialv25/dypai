import { COMPUTE_DEFAULT_LIMITS, type ComputeLimits } from "./contracts";
import type { ProjectConfig } from "../project-config";

/**
 * Compute limits derived from the project's size (plan_config).
 *
 * Interim derivation until plan_config grows explicit per-size Compute columns
 * (capacity Fase 3): CPU scales with `capacity_weight` (~250ms per weight unit,
 * so Nano 1→250ms · Micro 4→1s · Small 10→2.5s · Medium 20→5s · High 40→10s)
 * and wall time reuses the size's JS budget (`js_code_max_timeout_ms`), so all
 * JS runtimes share one knob per size. Memory is intentionally left to the
 * artifact declaration until sizes carry an explicit column.
 */
export function derivePlanComputeLimits(
  config:
    | Pick<ProjectConfig, "capacity_weight" | "js_code_max_timeout_ms">
    | undefined
    | null,
): Partial<ComputeLimits> | undefined {
  if (!config) return undefined;
  const weight = Math.max(1, Number(config.capacity_weight) || 1);
  const cpuHardMs = Math.min(
    Math.max(weight * 250, COMPUTE_DEFAULT_LIMITS.cpuHardMs),
    30_000,
  );
  const wallTimeMs = Math.min(
    Math.max(
      Number(config.js_code_max_timeout_ms) || COMPUTE_DEFAULT_LIMITS.wallTimeMs,
      100,
    ),
    600_000,
  );
  return {
    cpuHardMs,
    cpuSoftMs: Math.min(1_000, cpuHardMs),
    wallTimeMs,
  };
}

/**
 * Combine the artifact's declared limits with the plan's vector.
 *
 * Transition rule (capacity Fase 1 hotfix): **the plan raises, it never
 * lowers.** A declared value equal to the platform default carries no author
 * intent and the plan replaces it; an explicit declaration (the compiler
 * stores the node's `timeout_ms` as `wallTimeMs`, so explicit declarations DO
 * exist) keeps at least what the pre-Fase-1 runtime already granted it —
 * `max(declared, plan)`. Capping declarations by the size is a deliberate
 * product change that arrives with the explicit per-size Compute columns of
 * Fase 3, never silently: on 2026-08-25 a min() here cut a paying customer's
 * nightly job from 30s to 15s.
 */
export function effectiveComputeLimits(
  declared: ComputeLimits,
  plan: Partial<ComputeLimits> | undefined,
): ComputeLimits {
  if (!plan) return declared;

  const pick = (
    field: "cpuHardMs" | "cpuSoftMs" | "wallTimeMs" | "memoryMb",
  ): number => {
    const declaredValue = declared[field];
    const planValue = plan[field];
    if (planValue == null) return declaredValue;
    if (declaredValue === COMPUTE_DEFAULT_LIMITS[field]) return planValue;
    return Math.max(declaredValue, planValue);
  };

  const cpuHardMs = pick("cpuHardMs");
  return {
    ...declared,
    cpuHardMs,
    cpuSoftMs: Math.min(pick("cpuSoftMs"), cpuHardMs),
    wallTimeMs: pick("wallTimeMs"),
    memoryMb: pick("memoryMb"),
  };
}
