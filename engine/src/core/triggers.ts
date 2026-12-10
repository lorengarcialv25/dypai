import { sql, requestConfigStorage } from "./db";
import { getSettings } from "./config";
import { logger } from "./logger";
import { resolveNode } from "../workflow/nodes/registry";
import { tryGetEndpointExecutableWorkflow } from "./workflow-executable";

const settings = getSettings();

type EndpointRow = {
  id: string;
  name: string;
  workflow: any;
  workflow_hash: string | null;
  source_hash: string | null;
  compiler_version: string | null;
  workflow_source: any;
  workflow_registry_versions: any;
  workflow_code: any;
};

type WebhookRow = {
  id: string;
  name: string;
  endpoint_id: string;
  provider: string;
  is_active: boolean;
};

type ActiveWebhookTriggerRow = {
  endpoint_id: string;
  name: string;
  provider: string;
};

function resolveTriggerWorkflow(endpoint: EndpointRow) {
  return tryGetEndpointExecutableWorkflow({
    workflow: endpoint.workflow,
    workflow_hash: endpoint.workflow_hash,
    source_hash: endpoint.source_hash,
    compiler_version: endpoint.compiler_version,
    workflow_source: endpoint.workflow_source,
    workflow_registry_versions: endpoint.workflow_registry_versions,
    workflow_code: endpoint.workflow_code,
  });
}

/**
 * Busca nodos con tipo que termine en `_trigger`, excluyendo `schedule_trigger`.
 */
function findTriggerNode(workflowCode: any): { nodeType: string; parameters: Record<string, any> } | null {
  if (!workflowCode?.nodes || !Array.isArray(workflowCode.nodes)) return null;

  for (const node of workflowCode.nodes) {
    const nodeType = (node.node_type || node.function || "").replace(/[.\-]/g, "_").toLowerCase();
    if (nodeType.endsWith("_trigger") && nodeType !== "schedule_trigger") {
      return {
        nodeType,
        parameters: node.parameters || {},
      };
    }
  }

  // Fallback: execution_config.triggers.webhook.enabled
  if (workflowCode?.execution_config?.triggers?.webhook?.enabled) {
    return { nodeType: "webhook_trigger", parameters: {} };
  }

  return null;
}

/**
 * Sincroniza el trigger de un endpoint.
 * Carga el endpoint, busca el trigger node, y llama a activate() si existe.
 */
export const syncTriggerForEndpoint = async (endpointId: string) => {
  const rows = await sql<EndpointRow[]>`
    SELECT
      e.id::text AS id,
      e.name,
      e.workflow,
      to_jsonb(e)->>'workflow_hash' AS workflow_hash,
      to_jsonb(e)->>'source_hash' AS source_hash,
      to_jsonb(e)->>'compiler_version' AS compiler_version,
      e.workflow_source,
      e.workflow_registry_versions,
      e.workflow_code
    FROM system.endpoints e
    WHERE e.id = ${endpointId}::uuid
    LIMIT 1
  `;

  const endpoint = rows[0];
  if (!endpoint) {
    throw new Error(`Endpoint ${endpointId} no encontrado`);
  }

  const trigger = findTriggerNode(resolveTriggerWorkflow(endpoint));

  if (!trigger) {
    // No hay trigger en el workflow: desactivar webhooks existentes
    const existing = await sql<WebhookRow[]>`
      SELECT id::text AS id, name, provider
      FROM system.webhooks
      WHERE endpoint_id = ${endpointId}::uuid AND is_active = TRUE
    `;

    if (existing.length > 0) {
      for (const wh of existing) {
        await deactivateWebhook(wh, endpoint);
      }
      return { action: "deactivated", count: existing.length };
    }

    return { action: "no_trigger" };
  }

  // Resolver el nodo para acceder a activate()
  const nodeDef = await resolveNode(trigger.nodeType);
  if (!nodeDef) {
    throw new Error(`Node type '${trigger.nodeType}' not found in registry`);
  }

  // Buscar webhook existente para este endpoint
  const [webhook] = await sql<WebhookRow[]>`
    SELECT id::text AS id, name, endpoint_id::text AS endpoint_id, provider, is_active
    FROM system.webhooks
    WHERE endpoint_id = ${endpointId}::uuid
    LIMIT 1
  `;

  const webhookName = webhook?.name || endpoint.name;

  if (!nodeDef.activate) {
    logger.info(`[Triggers] Node '${trigger.nodeType}' has no activate() — skipping`);
    return { action: "no_activate", node_type: trigger.nodeType, webhook_name: webhookName };
  }

  // Construir la webhook URL (pool mode: from project config, dedicated: from env)
  const projectConfig = requestConfigStorage?.getStore?.();
  const baseUrl = projectConfig?.engine_base_url || settings.ENGINE_BASE_URL || `http://localhost:${settings.PORT}`;
  const webhookUrl = `${baseUrl}/api/v0/webhooks/${webhookName}`;

  logger.info(`[Triggers] Activating '${trigger.nodeType}' for endpoint '${endpoint.name}'`, {
    endpointId,
    webhookUrl,
    webhookName,
  });

  // Llamar activate()
  const activateResult = await nodeDef.activate(trigger.parameters, { webhookUrl }, sql);

  logger.info(`[Triggers] Activate result for '${endpoint.name}'`, { activateResult });

  return {
    action: "activated",
    node_type: trigger.nodeType,
    webhook_name: webhookName,
    webhook_url: webhookUrl,
    activate_result: activateResult,
  };
};

/**
 * Desactiva el trigger de un endpoint.
 * Busca webhook activo, llama a deactivate() si el nodo lo tiene, y marca como inactivo.
 */
export const deactivateTriggerForEndpoint = async (endpointId: string) => {
  const webhooks = await sql<WebhookRow[]>`
    SELECT id::text AS id, name, endpoint_id::text AS endpoint_id, provider, is_active
    FROM system.webhooks
    WHERE endpoint_id = ${endpointId}::uuid AND is_active = TRUE
  `;

  if (webhooks.length === 0) {
    return { action: "no_active_webhook" };
  }

  // Cargar endpoint para obtener workflow_code
  const [endpoint] = await sql<EndpointRow[]>`
    SELECT
      e.id::text AS id,
      e.name,
      e.workflow,
      to_jsonb(e)->>'workflow_hash' AS workflow_hash,
      to_jsonb(e)->>'source_hash' AS source_hash,
      to_jsonb(e)->>'compiler_version' AS compiler_version,
      e.workflow_source,
      e.workflow_registry_versions,
      e.workflow_code
    FROM system.endpoints e
    WHERE e.id = ${endpointId}::uuid
    LIMIT 1
  `;

  const results: Array<Record<string, any>> = [];

  for (const wh of webhooks) {
    const result = await deactivateWebhook(wh, endpoint || null);
    results.push(result);
  }

  return { action: "deactivated", results };
};

/**
 * Re-activa al arrancar solo los webhook triggers que requieren registro externo
 * (ej: telegram_trigger necesita llamar setWebhook a la API de Telegram).
 * Los triggers pasivos (webhook_trigger, stripe, etc.) no necesitan re-registro
 * porque el proveedor externo ya tiene la URL configurada.
 *
 * Usa `requires_registration: true` en la definición del nodo para distinguir.
 * Mismo patrón que syncAllActiveSchedules.
 */
export const reactivateAllWebhookTriggers = async () => {
  const rows = await sql<ActiveWebhookTriggerRow[]>`
    SELECT endpoint_id::text AS endpoint_id, name, provider
    FROM system.webhooks
    WHERE is_active = TRUE
      AND endpoint_id IS NOT NULL
    ORDER BY created_at ASC
  `;

  // Filtrar solo los que tienen requires_registration en su definición de nodo
  const toReactivate: ActiveWebhookTriggerRow[] = [];
  for (const row of rows) {
    try {
      const nodeDef = await resolveNode(row.provider);
      logger.info(`[Triggers] Checking '${row.provider}' (${row.name}): requires_registration=${nodeDef?.requires_registration}, has_activate=${!!nodeDef?.activate}`);
      if (nodeDef?.requires_registration && nodeDef?.activate) {
        toReactivate.push(row);
      }
    } catch (err: any) {
      logger.warn(`[Triggers] Could not resolve node '${row.provider}': ${err?.message || String(err)}`);
    }
  }

  if (toReactivate.length === 0) {
    logger.info("[Triggers] Startup sync: no triggers require re-registration");
    return { total: 0, results: [] };
  }

  logger.info(`[Triggers] Startup sync: re-registering ${toReactivate.length} trigger(s)...`, {
    triggers: toReactivate.map(r => `${r.provider} (${r.name})`),
  });

  const results: Array<Record<string, unknown>> = [];
  for (const row of toReactivate) {
    try {
      const result = await syncTriggerForEndpoint(row.endpoint_id);
      results.push({ endpoint_id: row.endpoint_id, webhook: row.name, ...result });
    } catch (error: any) {
      logger.error(`[Triggers] Startup sync failed for webhook '${row.name}'`, {
        endpointId: row.endpoint_id,
        error: error?.message || String(error),
      });
      results.push({
        endpoint_id: row.endpoint_id,
        webhook: row.name,
        action: "error",
        error: error?.message || String(error),
      });
    }
  }

  return { total: toReactivate.length, results };
};

/**
 * Desactiva un webhook individual: llama deactivate() del nodo y marca is_active = FALSE.
 */
async function deactivateWebhook(
  webhook: WebhookRow,
  endpoint: EndpointRow | null
): Promise<Record<string, any>> {
  try {
    // Intentar llamar deactivate() del nodo
    if (endpoint) {
      const executable = resolveTriggerWorkflow(endpoint);
      const trigger = executable ? findTriggerNode(executable) : null;
      if (trigger) {
        const nodeDef = await resolveNode(trigger.nodeType);
        if (nodeDef?.deactivate) {
          logger.info(`[Triggers] Deactivating '${trigger.nodeType}' for webhook '${webhook.name}'`);
          await nodeDef.deactivate(trigger.parameters, sql);
        }
      }
    }
  } catch (error: any) {
    logger.error(`[Triggers] Error calling deactivate() for webhook '${webhook.name}'`, {
      error: error?.message || String(error),
    });
  }

  // Siempre marcar como inactivo
  await sql`
    UPDATE system.webhooks
    SET is_active = FALSE, updated_at = NOW()
    WHERE id = ${webhook.id}::uuid
  `;

  return { webhook_id: webhook.id, webhook_name: webhook.name, deactivated: true };
}
