import type { DypaiAction, NodeExecutionContext } from "../types";
import { getSettings } from "../../../core/config";
import { currentProjectId, currentStorageServiceRoleKey, isDraftMode } from "../../../core/current-project";
import { requestConfigStorage, requestProjectIdStorage } from "../../../core/db";

export async function executeManagedStripe(
  ctx: NodeExecutionContext, tool: DypaiAction, params: Record<string, unknown>,
  environment: string, idempotencyKey?: string,
) {
  if (environment !== "test" && environment !== "live") throw new Error("Invalid Stripe environment");
  if (isDraftMode() && environment === "live") throw new Error("Stripe live payments are disabled in previews. Use test mode.");
  const projectId = currentProjectId();
  // Never fall through from a pooled tenant to a process-wide service key.
  const config = requestConfigStorage.getStore();
  const serviceKey = requestProjectIdStorage.getStore() || config
    ? config?.storage_service_role_key : currentStorageServiceRoleKey();
  if (!projectId || !serviceKey) throw new Error("Stripe Connect project identity unavailable");
  const response = await fetch(`${getSettings().PLATFORM_API_URL.replace(/\/+$/, "")}/internal/v1/payments/stripe`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${serviceKey}`, "X-Project-Id": projectId },
    body: JSON.stringify({ operation: tool.key, environment, params, idempotency_key: idempotencyKey }),
    signal: ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({})) as { detail?: unknown };
    throw new Error(typeof error.detail === "string" ? error.detail : `Stripe Connect request failed (${response.status})`);
  }
  // Preserve the native node's output contract for existing Flow expressions.
  return tool.mapResponse ? tool.mapResponse(response, params) : response.json();
}
