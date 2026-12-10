import { AsyncLocalStorage } from "node:async_hooks";

/** Trusted provenance, independent of live/draft endpoint resolution.
 * Never reconstruct this from workflow inputs or an impersonated app user.
 */
export type AIBillingOrigin = "mcp" | "debug";
export const aiBillingOriginStorage = new AsyncLocalStorage<AIBillingOrigin | undefined>();

export function parseAIBillingOrigin(value: unknown): AIBillingOrigin | undefined {
  return value === "mcp" || value === "debug" ? value : undefined;
}

export function currentAIBillingOrigin(): AIBillingOrigin | undefined {
  return aiBillingOriginStorage.getStore();
}

export function usesCreatorAICredits(): boolean {
  return currentAIBillingOrigin() !== undefined;
}
