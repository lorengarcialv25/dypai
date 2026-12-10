import { Context } from "hono";
import { validateToken, isServiceRoleToken, decodeToken } from "./security";
import { sql } from "./db";
import { logger } from "./logger";
import { getCachedEndpoint, setCachedEndpoint } from "./cache";
import { ensureEndpointExecutable, enrichEndpointWithExecutable } from "./workflow-executable";
import { getSettings } from "./config";
import { currentProjectApiKey, isDraftMode } from "./current-project";
import { isPoolMode } from "./project-config";
import {
  resolveEndpointByNameOrIdWithDrafts,
  resolveEndpointByWebhookPathWithDrafts,
} from "./draft-overlay";

const settings = getSettings();

export interface ExecutionContext {
  trigger_type: "api" | "webhook" | "schedule" | "manual";
  identity: any;
  auth_method: "jwt" | "api_key" | "service_role" | "public" | "manual";
  endpoint: any;
}

export async function getExecutionContext(
  c: Context,
  workflow_id?: string,
  webhook_name?: string
): Promise<ExecutionContext> {
  const authorization = c.req.header("Authorization");
  const x_api_key = c.req.header("X-API-KEY") || c.req.header("x-api-key");

  let endpoint = null;
  let trigger_type: "api" | "webhook" | "schedule" | "manual" = "api";

  // 1. Identificar el Recurso (con caché)
  const cacheKey = webhook_name || workflow_id || "";

  // Layer 2 ENVIRONMENTS_PLAN.md — when the request comes via a `dev-*`
  // preview subdomain, `isDraftMode()` is true and BOTH the cache namespace
  // (handled inside cache.ts via AsyncLocalStorage) AND the database read
  // path are switched to the overlay-aware version. Live (production)
  // requests keep the original fast path with a single direct query.
  const draftMode = isDraftMode();

  if (webhook_name) {
    trigger_type = "webhook";

    // Intentar obtener de caché primero (cache.ts auto-prefija con `:draft:`
    // cuando draftMode=true → namespaces estrictamente separados).
    endpoint = await getCachedEndpoint(`webhook:${webhook_name}`);

    if (!endpoint) {
      // `system.webhooks` es la tabla legacy de webhooks de proveedores
      // (Stripe, etc.). Por ahora no la cubrimos con drafts — siempre
      // live. Los webhooks "modernos" viven en system.endpoints con
      // trigger.webhook.path y SÍ entran al overlay.
      [endpoint] = await sql`
        SELECT * FROM system.webhooks
        WHERE name = ${webhook_name} AND is_active = TRUE
      `;

      if (!endpoint) {
        endpoint = draftMode
          ? await resolveEndpointByWebhookPathWithDrafts(webhook_name)
          : (await sql`
              SELECT * FROM system.endpoints
              WHERE execution_config->'triggers'->'webhook'->>'path' = ${webhook_name}
            `)[0];
      }

      if (endpoint) {
        endpoint = enrichEndpointWithExecutable(endpoint);
        await setCachedEndpoint(`webhook:${webhook_name}`, endpoint);
      }
    }
  } else if (workflow_id) {
    trigger_type = "api";

    endpoint = await getCachedEndpoint(`api:${workflow_id}`);

    if (!endpoint) {
      endpoint = draftMode
        ? await resolveEndpointByNameOrIdWithDrafts(workflow_id)
        : (await sql`
            SELECT * FROM system.endpoints
            WHERE name = ${workflow_id} OR id::text = ${workflow_id}
          `)[0];

      if (endpoint) {
        endpoint = enrichEndpointWithExecutable(endpoint);
        await setCachedEndpoint(`api:${workflow_id}`, endpoint);
      }
    }
  }

  if (!endpoint) {
    throw new Error("Recurso de ejecución no encontrado");
  }

  endpoint = ensureEndpointExecutable(endpoint);

  // 1.5. Validar que el endpoint esté activo
  if (endpoint.is_active === false) {
    throw new Error("Recurso de ejecución no encontrado"); // 404 semántico
  }

  // 2. Determinar Estrategia de Autenticación según el modo configurado
  const execConfig = endpoint.execution_config || {};
  const triggers = execConfig.triggers || {};
  const httpConfig = triggers.http_api || {};
  const configuredAuthMode = httpConfig.auth_mode;

  // Si es un trigger de tipo API (HTTP), validar que tenga un auth_mode válido
  if (trigger_type === "api") {
    // Trigger-only workflows must enter through their verified webhook or
    // scheduler route; a buyer JWT must never turn them into an HTTP API.
    if (httpConfig.enabled === false) {
      throw new Error("Recurso de ejecución no encontrado");
    }
    if (!configuredAuthMode) {
      throw new Error("Autenticación requerida: El endpoint no tiene un modo de autenticación válido configurado.");
    }

    // Public endpoints: no auth required, anonymous identity
    if (configuredAuthMode === "public") {
      return {
        trigger_type,
        auth_method: "public",
        identity: {
          id: "anonymous",
          role: "anon",
          app_role: null,
          email: null,
        },
        endpoint,
      };
    }
  }

  // A. service_role (Siempre permitido si el token es válido, o si el modo es service_role)
  if (isServiceRoleToken(authorization)) {
    return {
      trigger_type,
      auth_method: "service_role",
      identity: {
        id: "00000000-0000-0000-0000-000000000000",
        role: "service_role",
        app_role: "admin",
        email: "system@dypai.app"
      },
      endpoint
    };
  }

  // B. API Key del proyecto (reads from project config in pool mode, env var in dedicated)
  const projectApiKey = currentProjectApiKey();
  if (x_api_key && projectApiKey && x_api_key === projectApiKey) {
    // Solo permitir si el modo es api_key
    if (trigger_type === "api" && configuredAuthMode !== "api_key") {
      throw new Error("Autenticación inválida: Este endpoint requiere JWT, no API Key.");
    }

    return {
      trigger_type,
      auth_method: "api_key",
      identity: {
        id: "project_api_key",
        name: "project_api_key",
        role: "authenticated",
        app_role: "admin",
        scopes: ["run:workflow:all"]
      },
      endpoint
    };
  }

  // C. JWT
  if (authorization?.startsWith("Bearer ")) {
    // Solo permitir si el modo es jwt
    if (trigger_type === "api" && configuredAuthMode !== "jwt") {
      throw new Error("Autenticación inválida: Este endpoint requiere API Key, no JWT.");
    }

    try {
      const token = authorization.split(" ")[1];
      const payload = await decodeToken(token);
      const app_metadata = payload.app_metadata || {};

      return {
        trigger_type,
        auth_method: "jwt",
        identity: {
          id: payload.sub,
          role: payload.role || "authenticated",
          app_role: app_metadata.role || (payload.user_metadata || {}).role,
          email: payload.email,
          metadata: payload.user_metadata || {},
          app_metadata: app_metadata,
        },
        endpoint
      };
    } catch (e) {
      logger.debug("Invalid JWT token", e);
    }
  }

  // D. Webhooks (Manejo especial si no son service_role/api_key/jwt)
  if (trigger_type === "webhook") {
    if (triggers.webhook?.enabled || endpoint.provider) {
      return {
        trigger_type,
        auth_method: "api_key", // Webhooks se consideran autenticados por su propia lógica de validación posterior
        identity: { id: "webhook", role: "anon", app_role: null, email: null },
        endpoint
      };
    }
  }

  throw new Error("Autenticación requerida para este recurso");
}
