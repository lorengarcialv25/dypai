import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Tracks which projects' concurrency-gate slots are already owned by the
 * current async execution tree.
 *
 * A sub-execution (dypai.run, agent tools) runs inside the same async context
 * as its parent workflow. Without this marker it re-acquires the pool gate of
 * the SAME project the parent is still holding, so chained workflows deadlock
 * against their own concurrency limit ("Concurrency queue timeout" under load
 * with low max_concurrency — audit 2026-05-29, capacity Fase 1).
 */
export const gateOwnershipStorage = new AsyncLocalStorage<Set<string>>();

/** True when an ancestor execution in this async tree already holds a slot. */
export function isGateOwned(projectId: string): boolean {
  return gateOwnershipStorage.getStore()?.has(projectId) ?? false;
}

/**
 * Mark the current async tree as owning a slot for `projectId`. Returns the
 * cleanup that removes the mark — call it exactly when the slot is released.
 *
 * The store is seeded (`.run(new Set(), …)`) at the three places that
 * establish a project execution context: `middleware/project.ts` (HTTP),
 * `core/project-context.ts` (internal helpers) and `workers/runtime.ts`
 * (crons/webhooks). Outside a seeded context this degrades to today's
 * behaviour — children re-acquire — which is safe, just not reentrant.
 * Deliberately no `enterWith`: mutating the root async frame destabilises
 * runtimes that use AsyncLocalStorage internally.
 */
export function markGateOwned(projectId: string): () => void {
  const owned = gateOwnershipStorage.getStore();
  if (!owned) return () => {};
  owned.add(projectId);
  return () => {
    owned.delete(projectId);
  };
}
