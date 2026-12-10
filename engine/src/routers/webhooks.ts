import { Hono } from "hono";
import { orchestrator } from "../workflow/orchestrator";
import { sql } from "../core/db";
import { redactSecrets } from "../core/redact-secrets";
import { loadRedactionSources, type RedactionSourceResult } from "../core/redaction-sources";
import { getSettings } from "../core/config";
import { currentProjectId, currentJwtSecret, currentEngineBaseUrl } from "../core/current-project";
import { logger } from "../core/logger";
import { userLogEndpoint } from "../core/userLog";
import { debugEventBus } from "../core/debugEventBus";
import { filterSafeTriggerHeaders, timingSafeEqualStr } from "../core/security";
import { extractWebhookAuthConfig } from "../core/webhook-auth-config";
import { executableFromEndpointRow } from "../core/workflow-executable";
import { decryptData } from "../core/encryption";
import { resolveWebhookSecret, verifyStandardWebhook, type SqlTag } from "./webhook-auth-secrets";
import { findProviderTrigger, unverifiedSigningProvider, verifyProviderWebhook } from "./provider-webhook-signatures";
import { submitJobAndWaitDirect } from "../workers/dispatcher";
import { EXPECT_FAILED_CODE, describeRunFailure, isExpectationFailedError, isExpectationPreflightError, expectationHttpStatus, prepareExpectations } from "../workflow/expectations";

/**
 * Body returned to a provider whose delivery ran and failed its `.expect(...)`.
 * Stored on the run row so a re-delivery of the same event replays it.
 */
export function expectFailedWebhookResponse(error: unknown, runId: string | null): Record<string, unknown> {
  const message = error instanceof Error ? error.message : "Expectation failed";
  return {
    ok: false,
    code: EXPECT_FAILED_CODE,
    reason_code: "expect_failed",
    error: message,
    ...(runId ? { run_id: runId } : {}),
    ...(isExpectationFailedError(error)
      ? { expect_result: { passed: false, evaluated: error.expect_result.evaluated, failures: error.expect_result.failures.map((f) => ({ id: f.id, message: f.message, reason: f.reason })) } }
      : {}),
  };
}
import { getProject } from "../middleware/project";
import { normalizePublicResponse } from "../core/responseContract";
import {
  WEBHOOK_ENDPOINT_IDENTITY_UNAVAILABLE,
  buildTriggerIdentity,
} from "../workflow/execution-identity";
import { telemetry } from "../core/telemetry";
import {
  claimWebhookRun,
  ensureWebhookRunSchema,
  finishWebhookRunFailure,
  finishWebhookRunSuccess,
  WebhookTerminalPersistenceError,
} from "./webhook-run-claim";

const webhooks = new Hono();
const settings = getSettings();

// SubtleCrypto hash names per supported HMAC algorithm. Anything outside this
// allowlist is rejected with a clean 401 instead of throwing a 500 inside
// crypto.subtle (a user-supplied `algorithm` reaches here verbatim).
const HMAC_HASH_BY_ALGORITHM: Record<string, string> = {
  sha1: "SHA-1",
  sha256: "SHA-256",
  sha512: "SHA-512",
};

// Auth modes that authenticate via a signature/secret carried in a PROVIDER
// header (not the generic x-webhook-secret). For these the table-secret gate
// (validateWebhookSecret) must be skipped — the signature IS the auth.
const SIGNATURE_AUTH_MODES = new Set(["stripe", "hmac"]);

// ── Webhook idempotency (dedup of at-least-once provider deliveries) ──────────

// Per-project promise that the webhook_runs schema is ensured this process
// (lazy — the api initializer only runs at DB creation, so existing project DBs
// self-heal on first use). Caching the in-flight PROMISE means concurrent
// first-use deliveries share ONE ensure (no duplicate/racing DDL). A failed
// ensure is evicted so the next delivery retries (transient errors self-heal).
const dedupSchemaReady = new Map<string, Promise<boolean>>();

export function ensureWebhookDedupSchema(projectId: string | null): Promise<boolean> {
  const key = projectId || "_";
  const existing = dedupSchemaReady.get(key);
  if (existing) return existing;
  const p = (async () => {
    const ok = await ensureWebhookRunSchema(projectId);
    if (!ok) dedupSchemaReady.delete(key);
    return ok;
  })();
  dedupSchemaReady.set(key, p);
  return p;
}

/** Stable per-delivery key for at-least-once providers. null = no dedup. */
export function extractWebhookDedupKey(body: unknown, headers: Record<string, string>): string | null {
  const hdr = headers["idempotency-key"] || headers["x-idempotency-key"] || "";
  if (typeof hdr === "string" && hdr.trim()) return `idem:${hdr.trim().slice(0, 200)}`;
  // Stripe event objects are delivered at-least-once and carry a stable id.
  if (
    body && typeof body === "object" && !Array.isArray(body) &&
    (body as any).object === "event" && typeof (body as any).id === "string" && (body as any).id
  ) {
    return `stripe:${String((body as any).id).slice(0, 200)}`;
  }
  return null;
}

// ── Webhook Auth Helpers ──────────────────────────────────────────

/**
 * Valida la autenticación del webhook ANTES de ejecutar el workflow.
 * Retorna null si la auth es válida, o un string con el error si falla.
 */
export async function validateWebhookAuth(
  authConfig: NonNullable<ReturnType<typeof extractWebhookAuthConfig>>,
  headers: Record<string, string>,
  rawBody: string,
  db?: SqlTag,
): Promise<string | null> {
  const getHeader = (name: string) =>
    headers[name] || headers[name.toLowerCase()] || "";

  switch (authConfig.auth_mode) {
    case "header_token": {
      const headerName = authConfig.auth_header_name || "X-API-Key";
      const expected = await resolveWebhookSecret(authConfig, authConfig.auth_header_value, db);
      const actual = getHeader(headerName);
      if (!expected || !timingSafeEqualStr(actual, expected)) {
        return "Invalid or missing authentication token";
      }
      break;
    }

    case "hmac": {
      // Credential first (flow/YAML carry only its NAME; a project secret is
      // `custom` {value}), then the legacy inline hmac_secret.
      const secret = await resolveWebhookSecret(authConfig, authConfig.hmac_secret, db);
      const sigHeader = authConfig.hmac_header || "X-Hub-Signature-256";
      const algorithm = (authConfig.hmac_algorithm || "sha256").toLowerCase();
      const prefix = authConfig.hmac_prefix || "sha256=";

      if (!secret) return "HMAC secret not configured";

      const hashName = HMAC_HASH_BY_ALGORITHM[algorithm];
      if (!hashName) return `Unsupported HMAC algorithm: ${authConfig.hmac_algorithm}`;

      const receivedSig = getHeader(sigHeader);
      if (!receivedSig) return `Missing ${sigHeader} header`;

      // Compute expected signature
      const encoder = new TextEncoder();
      const key = await crypto.subtle.importKey(
        "raw",
        encoder.encode(secret),
        { name: "HMAC", hash: hashName },
        false,
        ["sign"]
      );
      const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(rawBody));
      const expectedSig = prefix + Array.from(new Uint8Array(sig))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");

      // Constant-time comparison (avoids per-character timing oracle).
      if (!timingSafeEqualStr(receivedSig, expectedSig)) {
        return "HMAC signature mismatch";
      }
      break;
    }

    case "stripe": {
      // Resolve the signing secret in priority order:
      //   1. credential_id — resolved at publish time (the happy path).
      //   2. credential NAME — git-first `.webhook({ credential: "..." })` whose
      //      name→credential_id resolution didn't run in the publish path. The
      //      compiled config still carries the name, so resolve it here (newest
      //      matching stripe_webhook wins, mirroring the compiler's newest-first
      //      disambiguation) instead of failing a legitimately-signed delivery.
      //   3. inline hmac_secret — backward compat.
      const extractSigningSecret = (dataEncrypted: unknown): string | undefined => {
        const decrypted = decryptData(dataEncrypted as any);
        return typeof decrypted === "string" ? decrypted : decrypted?.signingSecret;
      };

      const q = db ?? (sql as unknown as SqlTag);
      let secret: string | undefined;
      if (authConfig.credential_id) {
        try {
          const [cred] = await q`
            SELECT data_encrypted FROM system.credentials
            WHERE id = ${authConfig.credential_id} AND type = 'stripe_webhook'
          `;
          if (cred) secret = extractSigningSecret(cred.data_encrypted);
        } catch (err: any) {
          logger.error(`[Webhook] Failed to resolve stripe_webhook credential by id: ${err.message}`);
        }
      }
      if (!secret && authConfig.credential_name) {
        try {
          const [cred] = await q`
            SELECT data_encrypted FROM system.credentials
            WHERE name = ${authConfig.credential_name} AND type = 'stripe_webhook'
            ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST
            LIMIT 1
          `;
          if (cred) secret = extractSigningSecret(cred.data_encrypted);
        } catch (err: any) {
          logger.error(`[Webhook] Failed to resolve stripe_webhook credential by name: ${err.message}`);
        }
      }
      if (!secret) {
        // Any-type credential (e.g. saved as a project secret) or inline secret.
        secret = await resolveWebhookSecret(authConfig, authConfig.hmac_secret, db);
      }
      if (!secret) return "Stripe webhook secret not configured. Create a stripe_webhook credential.";

      const stripeSig = getHeader("Stripe-Signature") || getHeader("stripe-signature");
      if (!stripeSig) return "Missing Stripe-Signature header";

      // Parse Stripe signature: t=timestamp,v1=signature
      const parts: Record<string, string> = {};
      for (const item of stripeSig.split(",")) {
        const [key, ...rest] = item.split("=");
        if (key && rest.length) parts[key.trim()] = rest.join("=");
      }

      const timestamp = parts.t;
      const receivedSig = parts.v1;
      if (!timestamp || !receivedSig) return "Invalid Stripe-Signature format";

      // Reject signatures older than 5 minutes (replay protection)
      const age = Math.abs(Date.now() / 1000 - parseInt(timestamp));
      if (age > 300) return "Stripe webhook timestamp too old (possible replay)";

      // Stripe signs: timestamp + "." + rawBody
      const signedPayload = `${timestamp}.${rawBody}`;
      const encoder = new TextEncoder();
      const key = await crypto.subtle.importKey(
        "raw",
        encoder.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
      );
      const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(signedPayload));
      const expectedSig = Array.from(new Uint8Array(sig))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");

      if (!timingSafeEqualStr(receivedSig, expectedSig)) {
        return "Stripe signature mismatch";
      }
      break;
    }

    case "basic_auth": {
      const authHeader = getHeader("Authorization");
      if (!authHeader?.startsWith("Basic ")) {
        return "Missing Basic auth header";
      }
      const decoded = atob(authHeader.slice(6));
      // Split on the FIRST colon only — a password may legitimately contain ':'.
      const sep = decoded.indexOf(":");
      const user = sep >= 0 ? decoded.slice(0, sep) : decoded;
      const pass = sep >= 0 ? decoded.slice(sep + 1) : "";
      const expectedPassword = await resolveWebhookSecret(authConfig, authConfig.basic_password, db);
      // Fail closed when no password is configured — never accept an empty password.
      if (!expectedPassword) return "Basic auth password not configured";
      if (user !== authConfig.basic_username || !timingSafeEqualStr(pass, expectedPassword)) {
        return "Invalid credentials";
      }
      break;
    }

    case "polar": {
      // Standard Webhooks over the RAW body. Before this case existed every
      // polar-verified webhook was rejected as "Unknown auth mode".
      const secret = await resolveWebhookSecret(authConfig, undefined, db);
      if (!secret) return "Polar webhook secret not configured. Create a polar_webhook credential.";
      return verifyStandardWebhook(secret, getHeader, rawBody);
    }

    default:
      return `Unknown auth mode: ${authConfig.auth_mode}`;
  }

  return null; // Auth válida
}

// ── Webhook secret check (columna secret de system.webhooks) ──

function validateWebhookSecret(
  webhookConfig: any,
  headers: Record<string, string>
): string | null {
  const expectedSecret = decryptData(webhookConfig.secret || null) || webhookConfig.secret;
  if (!expectedSecret) return null; // No secret configurado

  const token =
    headers["x-webhook-secret"] ||
    headers["X-Webhook-Secret"] ||
    headers["x-api-key"] ||
    headers["X-Api-Key"] ||
    "";

  if (!token || !timingSafeEqualStr(token, expectedSecret)) {
    return "Invalid or missing webhook secret";
  }

  return null; // Secret válido
}

// ── Route ──────────────────────────────────────────────────────────

webhooks.get("/:webhook_name", async (c) => {
  const webhookName = c.req.param("webhook_name");
  const mode = c.req.query("hub.mode") || "";
  const token = c.req.query("hub.verify_token") || "";
  const challenge = c.req.query("hub.challenge") || "";

  if (!mode && !token && !challenge) {
    return c.json({ error: "Webhook verification query parameters missing" }, 400);
  }

  try {
    const [webhookConfig] = await sql`
      SELECT name, provider, secret, is_active
      FROM system.webhooks
      WHERE name = ${webhookName} AND is_active = TRUE
      LIMIT 1
    `;

    if (!webhookConfig) {
      userLogEndpoint.notFound("webhooks/" + webhookName);
      return c.json({ error: `Webhook '${webhookName}' no encontrado o inactivo` }, 404);
    }

    const provider = String(webhookConfig.provider || "").toLowerCase();
    if (provider !== "whatsapp_trigger") {
      return c.json({ error: "Webhook verification is only enabled for WhatsApp triggers" }, 400);
    }

    const expectedToken = decryptData(webhookConfig.secret || null) || webhookConfig.secret;
    if (!expectedToken) {
      return c.json({
        error: "WhatsApp webhook Verify Token is not configured. Rotate/generate the endpoint webhook secret first.",
      }, 403);
    }

    if (mode === "subscribe" && timingSafeEqualStr(token, expectedToken)) {
      userLogEndpoint.completed("GET", "webhooks/" + webhookName, 200, 0);
      return c.text(challenge);
    }

    userLogEndpoint.completed("GET", "webhooks/" + webhookName, 403, 0);
    return c.json({ error: "Forbidden" }, 403);
  } catch (error: any) {
    logger.error(`Webhook '${webhookName}' verification failed`, error);
    userLogEndpoint.completed("GET", "webhooks/" + webhookName, 500, 0);
    return c.json({ error: "Internal server error" }, 500);
  }
});

const OMITTED_ARCHIVE = Object.freeze({ _dypai_content_omitted: "redaction_unavailable" });
function isOmittedArchive(value: unknown): boolean {
  return !!value && typeof value === "object"
    && Object.keys(value).length === 1
    && (value as Record<string, unknown>)._dypai_content_omitted === "redaction_unavailable";
}

webhooks.post("/:webhook_name", async (c) => {
  const webhookName = c.req.param("webhook_name");
  let webhookRunId: string | null = null;
  let executionCompleted = false;
  // One complete/incomplete snapshot per delivery, including the trigger write.
  let redactionSources: Promise<RedactionSourceResult> | undefined;
  const redactArchive = async <T, O>(value: T, omitted: O): Promise<T | O> => {
    const result = await (redactionSources ??= loadRedactionSources());
    return result.complete ? redactSecrets(value, result.sources) : omitted;
  };
  const archiveSafe = (value: unknown) => redactArchive(value, OMITTED_ARCHIVE);
  const archiveMessage = (value: string) => redactArchive(value, "[content omitted: redaction unavailable]");
  const archiveFailure = async (failure: ReturnType<typeof describeRunFailure>) => ({
    // Trusted control metadata must survive omission: it retains dedup on expect_failed.
    reason_code: failure.reason_code,
    error_detail: await redactArchive(failure.error_detail, OMITTED_ARCHIVE),
  });
  let protectedExecution = false;
  const reconciliationResponse = () => {
    // Only protected claims promise no TTL retry. Do not silently extend that
    // contract to legacy workflows that do not declare expectations.
    const code = protectedExecution ? "WEBHOOK_RECONCILIATION_REQUIRED" : "WEBHOOK_TERMINAL_UNCONFIRMED";
    logger.error(`[Webhook] ${code}: terminal not confirmed`, { runId: webhookRunId });
    c.header("Retry-After", "30");
    return c.json({ ok: false, code, ...(webhookRunId ? { run_id: webhookRunId } : {}) }, 503);
  };

  // Leer body raw para HMAC y luego parsearlo
  let rawBody = "";
  let body: Record<string, any> = {};
  try {
    rawBody = await c.req.text();
    if (rawBody) {
      const ct = c.req.header("content-type") || "";
      if (ct.includes("application/x-www-form-urlencoded")) {
        // Parse form-urlencoded (e.g., Twilio, Stripe webhooks)
        const params = new URLSearchParams(rawBody);
        for (const [key, value] of params) {
          body[key] = value;
        }
      } else {
        const parsed = JSON.parse(rawBody);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          body = parsed;
        } else {
          // Top-level JSON array or primitive: spreading it into the trigger
          // `data` (`{ ...body }`) would flatten an array into index keys and a
          // string into per-char keys, destroying the payload. Preserve it intact
          // under `body` so the workflow reads it via ctx.input.body.
          body = { body: parsed };
        }
      }
    }
  } catch (e) {
    // No es JSON válido ni form-urlencoded
  }

  const headers = c.req.header();
  const safeTriggerHeaders = filterSafeTriggerHeaders(headers);

  try {
    // 1. Buscar el webhook en la base de datos
    const [webhookConfig] = await sql`
      SELECT 
        w.*,
        e.workflow AS endpoint_workflow,
        to_jsonb(e)->>'workflow_hash' AS endpoint_workflow_hash,
        to_jsonb(e)->>'source_hash' AS endpoint_source_hash,
        to_jsonb(e)->>'compiler_version' AS endpoint_compiler_version,
        e.workflow_source AS endpoint_workflow_source,
        e.workflow_registry_versions AS endpoint_workflow_registry_versions,
        e.workflow_code AS endpoint_workflow_code,
        e.is_active AS endpoint_is_active,
        e.name AS endpoint_name,
        e.response_cardinality AS endpoint_response_cardinality
      FROM system.webhooks w
      LEFT JOIN system.endpoints e ON e.id = w.endpoint_id
      WHERE w.name = ${webhookName} AND w.is_active = TRUE
    `;

    if (!webhookConfig) {
      userLogEndpoint.notFound("webhooks/" + webhookName);
      return c.json({ error: `Webhook '${webhookName}' no encontrado o inactivo` }, 404);
    }

    // 1.5. Validar que el endpoint asociado esté activo
    if (webhookConfig.is_active === false || (webhookConfig.endpoint_is_active === false)) {
      userLogEndpoint.notFound("webhooks/" + webhookName);
      return c.json({ error: `Webhook '${webhookName}' no encontrado o inactivo` }, 404);
    }

    // 2. Resolver el workflow ejecutable (necesario para conocer la auth del trigger).
    const workflowCode = (() => {
      try {
        return executableFromEndpointRow({
          workflow: webhookConfig.endpoint_workflow,
          workflow_hash: webhookConfig.endpoint_workflow_hash,
          source_hash: webhookConfig.endpoint_source_hash,
          compiler_version: webhookConfig.endpoint_compiler_version,
          workflow_source: webhookConfig.endpoint_workflow_source,
          workflow_registry_versions: webhookConfig.endpoint_workflow_registry_versions,
          workflow_code: webhookConfig.endpoint_workflow_code,
        });
      } catch {
        return null;
      }
    })();
    if (!workflowCode) {
      userLogEndpoint.completed("POST", "webhooks/" + webhookName, 400, 0);
      return c.json({ error: "Webhook misconfigured: endpoint_id without valid endpoint workflow" }, 400);
    }

    // Canonical Compute ownership id = system.endpoints.name. Fail closed when
    // the webhook is orphaned (LEFT JOIN miss / null endpoint_id) instead of
    // falling back to a UUID or the webhook route name — that produced opaque
    // ARTIFACT_IDENTITY_MISMATCH 403s in production.
    const canonicalEndpointName =
      typeof webhookConfig.endpoint_name === "string"
        ? webhookConfig.endpoint_name.trim()
        : "";
    if (!webhookConfig.endpoint_id || !canonicalEndpointName) {
      logger.error(
        `[Webhook] '${webhookName}' ${WEBHOOK_ENDPOINT_IDENTITY_UNAVAILABLE}: ` +
          `endpoint_id=${webhookConfig.endpoint_id || "null"} endpoint_name=${canonicalEndpointName || "null"}`,
      );
      userLogEndpoint.completed("POST", "webhooks/" + webhookName, 500, 0);
      return c.json(
        {
          error: WEBHOOK_ENDPOINT_IDENTITY_UNAVAILABLE,
          message:
            "Webhook is not linked to an active endpoint name. Relink the webhook to its endpoint and republish.",
        },
        500,
      );
    }

    // 3. SECURITY: Resolver la auth configurada en el nodo/trigger webhook.
    const authConfig = extractWebhookAuthConfig(workflowCode);
    const authValidated = Boolean(authConfig);

    // 2b. SECURITY: secret de la tabla system.webhooks. Se OMITE cuando:
    //  - WhatsApp Cloud API (Meta usa este secret como GET Verify Token y NO lo
    //    reenvía como header x-webhook-secret en los POST), o
    //  - el trigger ya valida una firma de proveedor (stripe/hmac): esa firma ES
    //    la auth y el proveedor no manda x-webhook-secret, así que un secret de
    //    tabla poblado rechazaría (401) entregas firmadas legítimas.
    const provider = String(webhookConfig.provider || "").toLowerCase();
    const usesSignatureAuth = Boolean(authConfig && SIGNATURE_AUTH_MODES.has(String(authConfig.auth_mode)));
    if (provider !== "whatsapp_trigger" && !usesSignatureAuth) {
      const secretError = validateWebhookSecret(webhookConfig, headers);
      if (secretError) {
        // Log WHY (safe: reason strings never contain secret values) so a 401 is
        // diagnosable instead of a black box. The client still gets a generic 401.
        logger.warn(`[Webhook] '${webhookName}' 401 (table secret): ${secretError}`);
        userLogEndpoint.completed("POST", "webhooks/" + webhookName, 401, 0);
        return c.json({ error: "Unauthorized" }, 401);
      }
    }

    if (authConfig) {
      const authError = await validateWebhookAuth(authConfig, headers, rawBody);
      if (authError) {
        // Log WHY (safe: reason strings never contain secret values) so a 401 is
        // diagnosable instead of a black box. The client still gets a generic 401.
        logger.warn(`[Webhook] '${webhookName}' 401 (auth_mode=${authConfig.auth_mode}): ${authError}`);
        userLogEndpoint.completed("POST", "webhooks/" + webhookName, 401, 0);
        return c.json({ error: "Unauthorized" }, 401);
      }
    }

    // 3.5 SECURITY (HM-779): provider-signed triggers (Telegram secret token,
    // Twilio X-Twilio-Signature, Meta X-Hub-Signature-256). Skipped only when
    // the auth config already verified a signature. WEBHOOK_TRIGGER_VERIFY=false
    // is an emergency kill switch, on by default.
    const signingProvider = unverifiedSigningProvider(workflowCode);
    if (settings.WEBHOOK_TRIGGER_VERIFY && signingProvider && !authConfig) {
      logger.warn(
        `[Webhook] '${webhookName}' 401 (provider=${signingProvider}): provider signs its deliveries but the webhook declares no verify; ` +
          `add .webhook({ verify: { mode: '${signingProvider === "stripe" || signingProvider === "polar" ? signingProvider : "hmac"}', credential } })`,
      );
      userLogEndpoint.completed("POST", "webhooks/" + webhookName, 401, 0);
      return c.json({ error: "Unauthorized" }, 401);
    }

    const providerTrigger = findProviderTrigger(workflowCode, webhookConfig.provider);
    if (settings.WEBHOOK_TRIGGER_VERIFY && providerTrigger && !usesSignatureAuth) {
      const requestUrl = new URL(c.req.url);
      const providerError = await verifyProviderWebhook({
        trigger: providerTrigger,
        webhookName,
        headers,
        rawBody,
        contentType: c.req.header("content-type") || "",
        rawQuery: requestUrl.search,
        engineBaseUrl: currentEngineBaseUrl(),
        jwtSecret: currentJwtSecret(),
      });
      if (providerError) {
        logger.warn(`[Webhook] '${webhookName}' 401 (${providerTrigger.type}): ${providerError}`);
        userLogEndpoint.completed("POST", "webhooks/" + webhookName, 401, 0);
        return c.json({ error: "Unauthorized" }, 401);
      }
    }

    // Refuse BEFORE reserving the event or consuming an attempt. The worker
    // repeats preflight for its own runtime mode (rolling deploys).
    const preparedExpectations = prepareExpectations({ expectations: workflowCode.expectations }, settings.EXPECTATIONS_MODE);
    protectedExecution = Boolean(preparedExpectations);

    // 4. Construir data para el workflow
    const data = {
      ...body,
      "__webhook__": {
        "name": webhookName,
        "headers": safeTriggerHeaders,
        "method": c.req.method,
        "auth_validated": authValidated,
      }
    };

    // 5. Ejecutar Workflow
    userLogEndpoint.invoked("POST", "webhooks/" + webhookName, "webhook");
    const executionId = crypto.randomUUID();
    // endpoint_name / artifact_endpoint_id = canonical system.endpoints.name so
    // Compute matchingIdentity matches manifest.endpointId. Keep the route
    // prefix only on the worker job label (endpointName below), not on identity.
    const currentUser = buildTriggerIdentity({
      base: {
        id: "webhook",
        role: "public",
        email: "webhook@dypai.app",
      },
      artifactEndpointId: canonicalEndpointName,
      endpointName: canonicalEndpointName,
      triggerSource: "webhook",
      executionId,
      requestId: executionId,
      workflowId: String(webhookConfig.endpoint_id),
    });

    // IDEMPOTENCY: providers (Stripe) deliver at-least-once.
    // event_key = historical id (kept forever); dedup_key = live reservation
    // (cleared on failure so retries can claim a new attempt).
    // Lo que se archiva en webhook_runs.trigger_payload lo lee el panel del
    // cliente (historial de webhooks) y solo eso: el dedup relee
    // response_payload, no esto. Se guarda REDACTADO por clave: un token que
    // llega en el cuerpo (access_token, authorization…) no queda en claro en
    // la BD del proyecto (DYP-348).
    // Antes se redactaba solo POR CLAVE (`redactSecrets` sin fuentes), así que un
    // secreto del proyecto que el proveedor devolviera dentro del cuerpo, bajo una
    // clave de nombre inocente, quedaba en claro. Es justo lo que encontró el
    // cliente en DYP-348. Ahora también POR VALOR (DYP-380).
    const triggerPayload = JSON.stringify(
      await archiveSafe({ body, headers: safeTriggerHeaders, method: c.req.method }),
    );
    const eventKey = settings.WEBHOOK_DEDUP_ENABLED
      ? extractWebhookDedupKey(body, headers)
      : null;
    if (eventKey) {
      await ensureWebhookDedupSchema(currentProjectId());
    } else {
      // Still ensure attempt_number/event_key columns exist for plain inserts.
      await ensureWebhookDedupSchema(currentProjectId());
    }

    const claim = await claimWebhookRun({
      webhookId: String(webhookConfig.id),
      endpointId: webhookConfig.endpoint_id ? String(webhookConfig.endpoint_id) : null,
      executionId,
      triggerPayload,
      eventKey,
      attemptCap: settings.WEBHOOK_ATTEMPT_CAP,
      attemptCapEnforced: settings.WEBHOOK_ATTEMPT_CAP_ENFORCED,
      claimTtlSeconds: settings.WEBHOOK_CLAIM_TTL_SECONDS,
      protectEffects: Boolean(preparedExpectations),
    });

    if (claim.kind === "success_replay") {
      logger.info(`[Webhook] duplicate delivery replay for '${webhookName}' (${eventKey})`);
      userLogEndpoint.completed("POST", "webhooks/" + webhookName, 200, 0);
      return c.json(isOmittedArchive(claim.responsePayload)
        ? { ok: true, deduplicated: true, content_omitted: true }
        : claim.responsePayload ?? { ok: true, deduplicated: true });
    }

    if (claim.kind === "expect_failed_replay") {
      // The work ran once and failed its `.expect(...)` (DYP-266): acknowledge
      // the re-delivery, never execute the effects again.
      logger.info(`[Webhook] expect_failed replay for '${webhookName}' (${eventKey})`);
      userLogEndpoint.completed("POST", "webhooks/" + webhookName, 200, 0);
      const stored = isOmittedArchive(claim.responsePayload)
        ? { ok: false, code: EXPECT_FAILED_CODE, reason_code: "expect_failed", content_omitted: true }
        : claim.responsePayload;
      return c.json({
        ...(stored && typeof stored === "object" ? stored : { ok: false, code: EXPECT_FAILED_CODE, reason_code: "expect_failed" }),
        replayed: true,
      });
    }

    if (claim.kind === "in_flight") {
      // Stripe ignores Retry-After and uses its own backoff; header is advisory
      // for generic providers only. 503 preserves the provider retry window.
      logger.info(`[Webhook] in-flight duplicate for '${webhookName}' (${eventKey})`);
      userLogEndpoint.completed("POST", "webhooks/" + webhookName, 503, 0);
      c.header("Retry-After", "30");
      return c.json({ ok: false, error: "delivery_in_progress" }, 503);
    }

    if (claim.kind === "reconciliation_required") {
      webhookRunId = claim.runId;
      protectedExecution = true; // The persisted claim wins over an edited flow.
      return reconciliationResponse();
    }

    if (claim.kind === "exhausted") {
      // Cap must stay OFF until failure alerts are verified in prod. When on,
      // 200 stops the provider loop — emit an explicit metrics error so alerts
      // still see the exhaustion (we never ran the workflow).
      logger.error(
        `[Webhook] attempt cap exhausted for '${webhookName}' (${eventKey}) attempts=${claim.attemptNumber}`,
      );
      telemetry.trackExecution({
        project_id: currentProjectId(),
        user_id: "webhook",
        workflow_id: String(webhookConfig.endpoint_id),
        status: "error",
        duration_ms: 0,
        endpoint_name: canonicalEndpointName,
        trigger_source: "webhook",
        request_id: executionId,
        execution_id: claim.runId,
        error_message: `webhook_attempt_cap_exhausted:${claim.attemptNumber}`,
        metadata: { event_key: eventKey, attempt_number: claim.attemptNumber },
      }).catch((err) => logger.error("Failed to track webhook cap exhaustion", err));
      userLogEndpoint.completed("POST", "webhooks/" + webhookName, 200, 0);
      return c.json({
        ok: false,
        error: "attempt_cap_exhausted",
        attempt_number: claim.attemptNumber,
      });
    }

    webhookRunId = claim.runId;

    await debugEventBus.emit({
      execution_id: executionId,
      type: "trigger_received",
      msg: `Webhook trigger received for '${webhookName}'`,
      payload: {
        trigger: "webhook",
        webhook_name: webhookName,
        method: c.req.method,
        body_keys: Object.keys(body || {}),
        header_keys: Object.keys(safeTriggerHeaders || {}),
        attempt_number: claim.attemptNumber,
        event_key: eventKey,
      },
    });

    // Concurrency is controlled inside the orchestrator (per workflow execution, not per HTTP request)
    const projectId = currentProjectId();
    let result: any;

    // Never fire-and-forget webhook runs: a 202 + pending row poisons dedupe
    // (provider got 2xx, row never completes). Always wait for the result.
    if (settings.ASYNC_EXECUTION_ENABLED) {
      const workerPayload = {
        endpointName: "webhooks/" + webhookName,
        workflow: workflowCode,
        workflowId: webhookConfig.endpoint_id || undefined,
        data,
        identity: currentUser,
        projectId,
      };
      result = await submitJobAndWaitDirect(workerPayload);
    } else {
      result = await orchestrator.executeWorkflow(
        workflowCode,
        data,
        currentUser,
        projectId,
        String(webhookConfig.endpoint_id),
      );
    }

    executionCompleted = true;
    // The workflow has fully executed and its side effects already happened.
    // Response shaping must NOT be able to turn that success into a 500: a
    // response_cardinality mismatch (e.g. 'single' with 0 rows) makes
    // normalizePublicResponse throw, which — inside the exec try — would mark the
    // run failed, return 500, and make the provider RETRY (double side-effects,
    // e.g. a Stripe event processed twice). Isolate it and degrade to a benign 200.
    let publicResult: any;
    try {
      publicResult = normalizePublicResponse(result, {
        name: webhookConfig.endpoint_name || webhookName,
        response_cardinality: webhookConfig.endpoint_response_cardinality,
      });
    } catch (normErr: any) {
      logger.warn(
        `[Webhook] response normalization failed for '${webhookName}' (execution already succeeded): ${normErr?.message}`
      );
      publicResult = { ok: true, warning: "response_contract_mismatch" };
    }

    // Persist success BEFORE the HTTP 200 so a crash cannot leave the row
    // stuck in `running` forever (which would also block retries).
    if (webhookRunId) {
      // Se archiva redactado; `publicResult` sin tocar es lo que va al proveedor.
      // El replay de dedup devuelve esta copia redactada, y solo difiere cuando
      // llevaba un secreto dentro — devolverlo en cada entrega duplicada era
      // parte del fallo.
      await finishWebhookRunSuccess(webhookRunId, await archiveSafe(publicResult));
    }

    sql`
      UPDATE system.webhooks
      SET last_called_at = NOW(), last_status = 'success', total_calls = total_calls + 1
      WHERE id = ${webhookConfig.id}
    `.catch(err => logger.error("Error updating webhook stats", err));

    return c.json(publicResult);

  } catch (error: any) {
    const failure = describeRunFailure(error);

    if (error instanceof WebhookTerminalPersistenceError || executionCompleted) {
      return reconciliationResponse();
    }

    if (isExpectationPreflightError(error)) {
      // A worker on another pod may have refused after this router claimed.
      // Its own preflight ran zero nodes: release only after a confirmed close.
      if (webhookRunId) {
        try { await finishWebhookRunFailure(webhookRunId, await archiveMessage(error.message), await archiveFailure(failure)); }
        catch { return reconciliationResponse(); }
      }
      const status = expectationHttpStatus(error);
      if (status === 503) c.header("Retry-After", "30");
      return c.json({ error: error.message, code: error.code, reason_code: error.reason_code, expect_result: error.expect_result }, status);
    }

    if (failure.reason_code === "expect_failed") {
      // The workflow ran to its return and only the flow's `.expect(...)` did
      // not hold (DYP-266). Its side effects already happened, so this is
      // acknowledged with 200: a 5xx would make the provider re-deliver and
      // run the effects again. The run stays `failed / expect_failed` in the
      // history and the acknowledgement is stored for replays.
      const terminal = expectFailedWebhookResponse(error, webhookRunId);
      if (webhookRunId) {
        try {
          // `terminal` es lo que se devuelve al proveedor y también lo que se
          // archiva para el replay: solo la copia archivada va redactada.
          await finishWebhookRunFailure(
            webhookRunId,
            await archiveMessage(error.message || "Expectation failed"),
            await archiveFailure(failure),
            await archiveSafe(terminal),
          );
        } catch (finishErr) {
          logger.error("Error updating webhook run expect_failed", finishErr);
          return reconciliationResponse();
        }
      }
      logger.warn(`Webhook '${webhookName}' failed its expectations: ${error.message}`);
      userLogEndpoint.completed("POST", "webhooks/" + webhookName, 200, 0);
      return c.json(terminal);
    }

    if (webhookRunId) {
      try {
        await finishWebhookRunFailure(webhookRunId, await archiveMessage(error.message || "Unknown error"), await archiveFailure(failure));
      } catch (finishErr) {
        logger.error("Error updating webhook run failure", finishErr);
      }
    }

    logger.error(`Webhook '${webhookName}' execution failed`, error);
    userLogEndpoint.completed("POST", "webhooks/" + webhookName, 500, 0);
    return c.json({ error: "Internal server error" }, 500);
  }
});

export default webhooks;
