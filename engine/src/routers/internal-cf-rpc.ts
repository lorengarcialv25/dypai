/**
 * Puente RPC para las funciones edge (Cloudflare Workers).
 *
 * Una función edge hace `ctx.db.query(...)` → el harness hace POST a /internal/cf/rpc
 * con un token firmado que lleva el projectId DENTRO (no por header ni subdominio →
 * evita IDOR). Aquí: decodificamos el token sin verificar para leer el projectId,
 * cargamos su config, verificamos la firma con el secreto del proyecto, reconstruimos
 * el contexto de proyecto (ALS: projectId + config + draftMode + sql) y reejecutamos
 * EL MISMO helper de DB que usa el nodo de código en el vm — con sus mismos
 * guardarraíles (assertSafeQuery, límites, WHERE obligatorio en update/delete…).
 *
 * Esta ruta se salta projectMiddleware (ver middleware/project.ts skip-list) porque no
 * tiene subdominio de proyecto; monta su propio ALS aquí.
 */
import { Hono } from "hono";
import { z } from "zod";
import { getSettings } from "../core/config";
import { getProjectConfig } from "../core/project-config";
import { getProjectDb } from "../core/project-db";
import { peekCfRpcProjectId, verifyCfRpcToken, timingSafeEqualStr } from "../core/security";
import {
  requestProjectIdStorage,
  requestConfigStorage,
  requestDraftModeStorage,
  requestSqlStorage,
  sql,
} from "../core/db";
import { createSandboxHelpers } from "../workflow/nodes/javascript-code/helpers";
import { StorageClient } from "../core/storage";
import { logger } from "../core/logger";
import { aiBillingOriginStorage, parseAIBillingOrigin } from "../core/ai-billing-origin";

const cfRpc = new Hono();

// Allowlist explícita por helper (paridad con el vm). Evita prototype-pollution: NUNCA
// se llama un método que no esté aquí (p.ej. "constructor", "__proto__", "toString").
const ALLOWED_OPS: Record<string, string[]> = {
  db: ["query", "select", "insert", "update", "delete"],
  http: ["get", "post", "put", "patch", "delete"],
  dypai: ["run"],
  storage: ["read", "list", "getUrl", "delete", "upload"],
};

const RpcSchema = z.object({
  token: z.string().min(1),
  helper: z.enum(["db", "http", "dypai", "storage"]),
  op: z.string().min(1), // validado contra ALLOWED_OPS[helper] (ver abajo)
  args: z.array(z.any()).default([]),
});

cfRpc.post("/rpc", async (c) => {
  const settings = getSettings();
  // Kill switch: si Functions está apagado, esta ruta no hace nada.
  // Also served for the self-host JavaScript runner (JS_RUNNER_URL).
  if (!settings.CF_FUNCTIONS_ENABLED && !settings.JS_RUNNER_URL) {
    return c.json({ error: "CF Functions disabled" }, 404);
  }
  // Defensa en profundidad: secreto compartido del dispatcher (el token por-proyecto
  // es la autenticación real; esto solo añade una capa si está configurado).
  if (settings.CF_FN_DISPATCH_SECRET) {
    if (!timingSafeEqualStr(c.req.header("x-dypai-dispatch"), settings.CF_FN_DISPATCH_SECRET)) {
      return c.json({ error: "Forbidden" }, 403);
    }
  }

  let input: z.infer<typeof RpcSchema>;
  try {
    input = RpcSchema.parse(await c.req.json());
  } catch (e: any) {
    return c.json({ error: "Invalid body", details: e?.message }, 400);
  }
  if (!ALLOWED_OPS[input.helper]?.includes(input.op)) {
    return c.json({ error: `Unknown helper op: ${input.helper}.${input.op}` }, 400);
  }

  // 1) Leer projectId del token (SIN verificar) para elegir el secreto.
  const projectId = peekCfRpcProjectId(input.token);
  if (!projectId) return c.json({ error: "Malformed RPC token" }, 401);

  // 2) Cargar config del proyecto (cache 3 niveles).
  const config = await getProjectConfig(projectId);
  if (!config || !config.jwt_secret) return c.json({ error: "Project not found" }, 404);

  // 3) Verificar firma + claims con el secreto del proyecto.
  let payload: any;
  try {
    payload = verifyCfRpcToken(input.token, config.jwt_secret);
  } catch {
    return c.json({ error: "Invalid or expired RPC token" }, 401);
  }
  if ((payload.depth ?? 0) > 3) return c.json({ error: "RPC depth exceeded" }, 429);

  // 4) Reconstruir el ALS del proyecto (MISMA anidación que projectMiddleware) y
  //    reejecutar el helper de DB. draftMode=false: CF siempre va a tablas live.
  const projectSql = getProjectDb(projectId, config.database_url, config.organization_id);
  const rpcIdentity = payload.userId
    ? {
        id: String(payload.userId),
        role: String(payload.userRole || "authenticated"),
        email: payload.userEmail ? String(payload.userEmail) : undefined,
        agent_workflow_depth: payload.depth ?? 0,
        agent_workflow_stack: payload.workflowStack ?? [],
      }
    : undefined;
  try {
    return await aiBillingOriginStorage.run(parseAIBillingOrigin(payload.ai_billing_origin), () =>
      requestProjectIdStorage.run(projectId, () =>
      requestConfigStorage.run(config, () =>
        requestDraftModeStorage.run(false, () =>
          requestSqlStorage.run(projectSql, async () => {
            const helpers = createSandboxHelpers(
              {
                sql, // Proxy → resuelve a projectSql vía requestSqlStorage
                dbSurface: "cf_rpc.db",
                storageClient: new StorageClient(undefined, rpcIdentity),
                currentUser: rpcIdentity,
                depth: payload.depth ?? 0,
                workflowStack: payload.workflowStack ?? [],
              },
              {
                db: config.js_code_max_db_calls ?? settings.JS_CODE_MAX_DB_CALLS,
                http: config.js_code_max_http_calls ?? settings.JS_CODE_MAX_HTTP_CALLS,
                storage: config.js_code_max_storage_calls ?? settings.JS_CODE_MAX_STORAGE_CALLS,
                dypai: config.js_code_max_dypai_calls ?? settings.JS_CODE_MAX_DYPAI_CALLS,
              },
            );
            // Mismo objeto de helpers que el vm → db/http/dypai/storage reales,
            // con sus mismos guardarraíles (SSRF, límites, WHERE obligatorio, anti-recursión).
            const helper = (helpers as any)[input.helper];
            const result = await helper[input.op](...input.args);
            return c.json({ ok: true, result });
          }),
        ),
      ),
      ),
    );
  } catch (err: any) {
    const msg = String(err?.message || err);
    logger.error(`[cf-rpc] ${input.op} falló para ${projectId}: ${msg}`);
    if (err?.code === "PROJECT_SQL_ROLE_UNAVAILABLE") {
      return c.json({ error: msg, code: "PROJECT_SQL_ROLE_UNAVAILABLE" }, 503);
    }
    // Errores de validación del helper → 400; el resto → 500.
    const status = /Invalid identifier|not allowed|requires a|Rate limit|must include|WHERE/i.test(msg)
      ? 400
      : 500;
    return c.json({ error: msg }, status);
  }
});

export default cfRpc;
