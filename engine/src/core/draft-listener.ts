/**
 * draft-listener.ts — Layer 2.5 Draft Overlay (RFC: docs/rfcs/layer-2.5-draft-overlay.md).
 *
 * Subscribes to `draft_endpoints_changed` (a Postgres NOTIFY emitted by the
 * `_config_drafts_notify` trigger on `system.config_drafts`) and invalidates
 * the DRAFT cache slice for the affected endpoint so the next request through
 * `dev-<project_id>.dypai.dev` sees the new payload immediately.
 *
 * Production invariants:
 *   - This listener ONLY touches the `:draft:` cache namespace. The live
 *     namespace is untouched, so `dypai.dev` (production) traffic never feels
 *     anything from a draft push.
 *   - If the trigger does not exist (older project DB pre-Layer-2.5), the
 *     LISTEN call fails silently and we fall back to the natural 5-minute
 *     TTL on the draft cache — no error surfaces to the user.
 *
 * Wiring:
 *   - Dedicated mode → started once on the global `sql` client at boot
 *     (see `realtime.ts startRealtimeListener`).
 *   - Pool mode      → started per-project on the project's listen connection
 *     when the first WS client of that project connects (see `realtime.ts
 *     startProjectListener`). Per-project guarantees correct cache scoping.
 */

import { invalidateEndpointCache } from "./cache";
import { logger } from "./logger";

interface DraftChangePayload {
  op: "INSERT" | "UPDATE" | "DELETE";
  resource_type: string;
  resource_name: string;
  resource_id: string | null;
  pending_deletion: boolean;
}

// Dedup so multiple boot paths can call this safely.
// Key is projectId in pool mode, "__global__" in dedicated mode.
const installed = new Set<string>();

export async function startDraftChangeListener(
  sqlClient: any,
  projectId?: string,
): Promise<void> {
  const dedupKey = projectId || "__global__";
  if (installed.has(dedupKey)) return;

  try {
    await sqlClient.listen("draft_endpoints_changed", (payload: string) => {
      try {
        const data: DraftChangePayload = JSON.parse(payload);
        // Today only endpoint drafts have a runtime overlay in the engine.
        // Other resource types (role, realtime_policy, endpoint_group)
        // become effective on publish via the live invalidation path.
        if (data.resource_type !== "endpoint") return;

        // The draft cache is keyed by whatever execution.ts looked up — that
        // is either the endpoint name or the live UUID. Invalidate both.
        const tasks: Array<Promise<void>> = [
          invalidateEndpointCache(`api:${data.resource_name}`, "draft", projectId),
          invalidateEndpointCache(data.resource_name, "draft", projectId),
        ];
        if (data.resource_id) {
          tasks.push(
            invalidateEndpointCache(`api:${data.resource_id}`, "draft", projectId),
            invalidateEndpointCache(data.resource_id, "draft", projectId),
          );
        }
        Promise.all(tasks).catch((err) =>
          logger.debug("[DraftOverlay] cache invalidation error:", err),
        );

        logger.debug(
          `[DraftOverlay] cache invalidated for endpoint='${data.resource_name}' op=${data.op}` +
            (projectId ? ` project=${projectId}` : ""),
        );
      } catch (err) {
        logger.debug("[DraftOverlay] Bad NOTIFY payload:", err);
      }
    });

    installed.add(dedupKey);
    logger.info(
      `[DraftOverlay] LISTEN draft_endpoints_changed active` +
        (projectId ? ` for project ${projectId}` : ""),
    );
  } catch (err: any) {
    // Trigger may not exist yet on older project DBs (pre-Layer-2.5).
    // Degrade silently: drafts still work via the natural 5-min cache TTL.
    logger.debug(
      `[DraftOverlay] Could not start LISTEN` +
        (projectId ? ` for ${projectId}` : "") +
        ":",
      err?.message || err,
    );
  }
}

export function _resetDraftListenerForTests(): void {
  installed.clear();
}
