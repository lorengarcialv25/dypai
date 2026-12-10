/**
 * draft-overlay.ts — Layer 2 ENVIRONMENTS_PLAN.md.
 *
 * When a request comes through a `dev-<project_id>.dypai.dev` preview
 * subdomain (see `middleware/project.ts`), `isDraftMode()` is `true` and the
 * engine resolves endpoints by overlaying `system.config_drafts` on top of
 * the live `system.endpoints`. This file owns that resolution.
 *
 * Live (production) traffic NEVER goes through here — the resolver is only
 * called when `isDraftMode()` is `true`. The overlay is read-only; mutations
 * to `system.endpoints` happen exclusively through the API control plane's
 * `promote-drafts` flow.
 *
 * Resolution rules for endpoint lookup (by name OR uuid):
 *   1. Fetch the live row from `system.endpoints` (if any).
 *   2. Fetch any pending DELETION draft for that live id.
 *      → If present, the endpoint is "deleted" in preview → return null.
 *   3. Fetch any pending UPDATE/CREATE draft matching the resource name.
 *      → If present, materialize it on top of the live row (draft wins).
 *   4. Otherwise return the live row unchanged.
 *
 * For webhook lookups (path-based) the same logic applies, but the match
 * also checks draft payloads' `execution_config.triggers.webhook.path` so a
 * draft that changes the path is honored in preview.
 */

import { sql } from "./db";
import { logger } from "./logger";

// Resource discriminator in system.config_drafts. Mirrors the constant
// in api/app/services/engine/config_drafts.py — keep in sync.
const RESOURCE_TYPE_ENDPOINT = "endpoint" as const;

// Shape of the endpoint object returned to execution.ts. We intentionally
// keep this loose (`any`) because downstream handlers read many JSONB blobs
// (workflow_code, execution_config, …) that are not part of a strict schema.
type EndpointRow = Record<string, any>;

interface DraftRow {
  id: string;
  resource_type: string;
  resource_id: string | null;
  resource_name: string;
  payload: any; // Already parsed by postgres.js (jsonb → object)
  pending_deletion: boolean;
  base_version_id: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Build an `EndpointRow` shaped object from a draft payload, optionally
 * merging on top of the live row. Field precedence: draft payload → live
 * row → safe defaults.
 *
 * The returned object always carries `__draft__: true` so callers (logging,
 * observability) can distinguish preview executions from live ones without
 * having to re-query.
 *
 * Exported for unit tests. Internal callers use the resolver functions below.
 */
export function materializeDraftAsEndpoint(
  draft: DraftRow,
  live?: EndpointRow | null,
): EndpointRow {
  const payload = typeof draft.payload === "string" ? JSON.parse(draft.payload) : (draft.payload || {});
  const base: EndpointRow = live || {};

  return {
    // For updates we keep the live UUID so cross-references (logs, runs)
    // line up with what eventually lands in production. For creates there
    // is no live id yet — we fabricate one prefixed with `draft:` so it
    // never collides with a real UUID and is obvious in any log line.
    id: draft.resource_id || base.id || `draft:${draft.id}`,
    name: draft.resource_name,
    method: payload.method ?? base.method ?? "GET",
    description: payload.description ?? base.description ?? null,
    workflow_code: payload.workflow_code ?? base.workflow_code ?? null,
    workflow: payload.workflow ?? base.workflow ?? null,
    workflow_source: payload.workflow_source ?? base.workflow_source ?? null,
    workflow_registry_versions: payload.workflow_registry_versions ?? base.workflow_registry_versions ?? {},
    workflow_hash: payload.workflow_hash ?? base.workflow_hash ?? null,
    source_hash: payload.source_hash ?? base.source_hash ?? null,
    compiler_version: payload.compiler_version ?? base.compiler_version ?? null,
    input: payload.input ?? base.input ?? null,
    output: payload.output ?? base.output ?? null,
    response_cardinality: payload.response_cardinality ?? base.response_cardinality ?? null,
    allowed_roles: payload.allowed_roles ?? base.allowed_roles ?? [],
    execution_config: payload.execution_config ?? base.execution_config ?? {},
    is_active: payload.is_active ?? base.is_active ?? true,
    is_tool: payload.is_tool ?? base.is_tool ?? false,
    tool_description: payload.tool_description ?? base.tool_description ?? null,
    group_id: payload.group_id ?? base.group_id ?? null,
    created_by: base.created_by ?? draft.created_by,
    created_at: base.created_at ?? draft.created_at,
    updated_at: draft.updated_at ?? base.updated_at ?? draft.created_at,
    // Markers consumed by callers that want to emit "preview" telemetry.
    __draft__: true,
    __draft_id__: draft.id,
    __draft_action__: draft.resource_id ? "update" : "create",
  };
}

/**
 * Resolve an endpoint by name or UUID with draft overlay applied.
 *
 * - `nameOrId`: same value execution.ts passes today (matches `name` or `id::text`).
 *
 * Returns `null` when:
 *   - There's no live row AND no creation draft, OR
 *   - There's a deletion draft for the matching live row.
 */
export async function resolveEndpointByNameOrIdWithDrafts(
  nameOrId: string,
): Promise<EndpointRow | null> {
  // 1. Live row (may be null if this is a draft-only creation).
  const [live] = await sql<EndpointRow[]>`
    SELECT * FROM system.endpoints
    WHERE name = ${nameOrId} OR id::text = ${nameOrId}
    LIMIT 1
  `;

  // 2. Deletion draft (only meaningful when live exists).
  if (live) {
    const [deletionDraft] = await sql<DraftRow[]>`
      SELECT id, resource_type, resource_id, resource_name, payload,
             pending_deletion, base_version_id, created_by,
             created_at, updated_at
      FROM system.config_drafts
      WHERE resource_type = ${RESOURCE_TYPE_ENDPOINT}
        AND pending_deletion = TRUE
        AND resource_id = ${live.id}
      LIMIT 1
    `;
    if (deletionDraft) {
      logger.debug(
        `[draft-overlay] endpoint '${live.name}' is marked for deletion in preview (draft=${deletionDraft.id})`,
      );
      return null;
    }
  }

  // 3. Active (non-deletion) draft. We match by NAME because that's the
  //    only stable handle for create-drafts (no resource_id yet). For
  //    update-drafts the name in the draft payload may differ from the
  //    live name (rename). We pick the draft that matches what the caller
  //    asked for.
  const [activeDraft] = await sql<DraftRow[]>`
    SELECT id, resource_type, resource_id, resource_name, payload,
           pending_deletion, base_version_id, created_by,
           created_at, updated_at
    FROM system.config_drafts
    WHERE resource_type = ${RESOURCE_TYPE_ENDPOINT}
      AND pending_deletion = FALSE
      AND (
        resource_name = ${nameOrId}
        OR (resource_id IS NOT NULL AND resource_id::text = ${nameOrId})
        OR (${live ? live.id : null}::uuid IS NOT NULL AND resource_id = ${live ? live.id : null})
      )
    ORDER BY updated_at DESC
    LIMIT 1
  `;

  if (activeDraft) {
    return materializeDraftAsEndpoint(activeDraft, live);
  }

  // 4. No draft → return live as-is.
  return live || null;
}

/**
 * Resolve an endpoint whose webhook trigger matches `path`, with draft
 * overlay applied. Mirrors the second query in `execution.ts` (the one
 * that looks up `execution_config->triggers->webhook->>path`).
 *
 * Note: `system.webhooks` is a separate, legacy table for provider-style
 * webhooks (Stripe, etc.) — those are not yet covered by drafts and fall
 * back to the live read. Only endpoint-trigger webhooks are overlaid.
 */
export async function resolveEndpointByWebhookPathWithDrafts(
  path: string,
): Promise<EndpointRow | null> {
  // 1. Live row whose trigger.webhook.path matches.
  const [live] = await sql<EndpointRow[]>`
    SELECT * FROM system.endpoints
    WHERE execution_config->'triggers'->'webhook'->>'path' = ${path}
    LIMIT 1
  `;

  // 2. Deletion draft for that live row.
  if (live) {
    const [deletionDraft] = await sql<DraftRow[]>`
      SELECT id, resource_type, resource_id, resource_name, payload,
             pending_deletion, base_version_id, created_by,
             created_at, updated_at
      FROM system.config_drafts
      WHERE resource_type = ${RESOURCE_TYPE_ENDPOINT}
        AND pending_deletion = TRUE
        AND resource_id = ${live.id}
      LIMIT 1
    `;
    if (deletionDraft) return null;
  }

  // 3. Active draft whose payload sets the same webhook path. We can't
  //    index into the JSONB payload as cleanly as we do for the live row,
  //    so we filter in JS after a narrow fetch (drafts is small per project).
  const drafts = await sql<DraftRow[]>`
    SELECT id, resource_type, resource_id, resource_name, payload,
           pending_deletion, base_version_id, created_by,
           created_at, updated_at
    FROM system.config_drafts
    WHERE resource_type = ${RESOURCE_TYPE_ENDPOINT}
      AND pending_deletion = FALSE
    ORDER BY updated_at DESC
  `;
  for (const draft of drafts) {
    const payload = typeof draft.payload === "string" ? JSON.parse(draft.payload) : (draft.payload || {});
    const webhookPath = payload?.execution_config?.triggers?.webhook?.path;
    if (webhookPath === path) {
      // Find the live row this draft would override (may be the same as `live`).
      const overrideLive =
        live && draft.resource_id === live.id ? live : null;
      return materializeDraftAsEndpoint(draft, overrideLive);
    }
  }

  return live || null;
}
