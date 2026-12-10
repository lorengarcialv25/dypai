import { extractOpenRouterCostUsd, fetchOpenRouterGenerationCostUsd } from "./managed";

/** Request-local accounting only. Never retain content or expose raw chunks to UI. */
export function createOpenRouterStreamAccounting() {
  const generations = new Map<string, number | undefined>();
  let latestId: string | undefined;

  return {
    observe(raw: any) {
      if (typeof raw?.id === "string" && raw.id.trim()) {
        latestId = raw.id;
        if (!generations.has(latestId!)) generations.set(latestId!, undefined);
      }
      if (!latestId || !raw?.usage) return;
      // Each usage frame is a cumulative snapshot, not another charge.
      const cost = raw.usage.cost;
      if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) {
        generations.set(latestId, cost);
      }
    },
    async resolve(event: any, lookup = fetchOpenRouterGenerationCostUsd) {
      const steps = event?.steps || [];
      for (const step of steps) {
        const id = step?.response?.id;
        if (typeof id !== "string" || !id.trim()) continue;
        if (!generations.has(id)) generations.set(id, undefined);
        if (generations.get(id) === undefined) {
          const cost = extractOpenRouterCostUsd(step);
          if (cost > 0) generations.set(id, cost);
        }
      }
      const finalId = event?.response?.id;
      if (typeof finalId === "string" && finalId.trim()) {
        latestId = finalId;
        if (!generations.has(finalId)) generations.set(finalId, undefined);
      }
      if (generations.size === 0) {
        return { generationId: latestId, costUsd: extractOpenRouterCostUsd(event) };
      }
      let costUsd = 0;
      for (const [id, cost] of generations) {
        costUsd += cost === undefined ? await lookup(id) : cost;
      }
      return { generationId: latestId || [...generations.keys()].at(-1), costUsd };
    },
  };
}
