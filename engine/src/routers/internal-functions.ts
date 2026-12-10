/**
 * Ruta interna de deploy de CF Functions. La API la llama (post-commit) tras crear/
 * actualizar/promover un endpoint, y con `draft:true` tras guardar un draft (para que
 * el preview pueda probarlo antes de promover).
 *
 * Recorre los nodos javascript_code (todos en pool; los marcados runtime="cf" en dedicado), los
 * empaqueta (npm) y los despliega a un script de nombre DETERMINISTA (cfScriptName:
 * live=fn-l-…, draft=fn-d-…). No guarda descriptor: `run()` recalcula el mismo nombre.
 * Re-desplegar sobreescribe el mismo script (sin huérfanos); si un nodo vuelve a
 * runtime="vm" en un engine dedicado, su script se borra (demote).
 *
 * Va bajo /internal/functions (NO /internal/cf, que está exento de projectMiddleware):
 * aquí projectMiddleware monta el ALS desde X-Project-ID → `sql` apunta a la DB del
 * proyecto y createCfRpcToken firma con su secreto.
 */
import { Hono } from "hono";
import { z } from "zod";
import { sql, requestProjectIdStorage } from "../core/db";
import { requireServiceRole } from "../core/security";
import { getSettings } from "../core/config";
import { detectNeedsCf, extractReferencedSecrets } from "../workflow/nodes/javascript-code/cf-detect";
import { getEffectiveJavaScriptCodeRuntime } from "../workflow/nodes/javascript-code/runtime";
import { isPoolMode } from "../core/pool-mode";
import { bundleCodeForCf } from "../core/cf-functions/bundle";
import { createHash } from "node:crypto";
import { deployCfFunction, deleteCfFunction, cfScriptName, getCfScriptCodeHash } from "../core/cf-functions/deploy";
import { loadProjectSecrets } from "../workflow/stepExecutor";
import { resolveEndpointByNameOrIdWithDrafts } from "../core/draft-overlay";
import { logger } from "../core/logger";

const router = new Hono();

router.use("*", async (c, next) => {
  try {
    requireServiceRole(c.req.header("Authorization"));
    await next();
  } catch (e: any) {
    return c.json({ error: e?.message || "unauthorized" }, 401);
  }
});

const DeploySchema = z.object({
  endpoint_id: z.string().min(1),
  draft: z.boolean().optional(),
});

function parseWc(raw: unknown): any {
  return typeof raw === "string" ? JSON.parse(raw) : raw;
}

router.post("/deploy", async (c) => {
  const settings = getSettings();
  if (!settings.CF_FUNCTIONS_ENABLED) return c.json({ skipped: "CF Functions disabled" }, 200);

  let body: z.infer<typeof DeploySchema>;
  try {
    body = DeploySchema.parse(await c.req.json());
  } catch (e: any) {
    return c.json({ error: "Invalid body", details: e?.message }, 400);
  }
  const { endpoint_id, draft = false } = body;
  const projectId = requestProjectIdStorage.getStore() || "";

  // Cargar workflow_code: en draft, vía el overlay (config_drafts sobre live); en live,
  // de system.endpoints.
  let wc: any = null;
  if (draft) {
    const ep = await resolveEndpointByNameOrIdWithDrafts(endpoint_id);
    wc = ep ? parseWc((ep as any).workflow_code) : null;
  } else {
    const rows = await sql`SELECT workflow_code FROM system.endpoints WHERE id = ${endpoint_id}::uuid LIMIT 1`;
    wc = rows.length ? parseWc(rows[0].workflow_code) : null;
  }
  const nodes = wc?.nodes;
  if (!Array.isArray(nodes)) return c.json({ skipped: "no nodes" }, 200);

  const deployed: string[] = [];
  const skipped: string[] = [];
  const deploying: string[] = []; // encolado al bundler pero aún no listo (timeout de espera)
  const errors: Record<string, string> = {};
  let projectSecrets: Record<string, string> | null = null;

  for (const node of nodes) {
    if (node?.node_type !== "javascript_code") continue;
    const parameters = node?.parameters && typeof node.parameters === "object" ? node.parameters : {};
    const code = parameters.code;
    const scriptName = cfScriptName(projectId, endpoint_id, String(node.id || ""), draft);
    if (!code || typeof code !== "string") continue;

    if (getEffectiveJavaScriptCodeRuntime(parameters, isPoolMode()) !== "cf") {
      // Demote: si antes corría en CF y ahora es VM/legacy, borra su script.
      await deleteCfFunction(scriptName);
      continue;
    }
    try {
      const det = detectNeedsCf(code, { force: "cf" });
      if (projectSecrets === null) projectSecrets = await loadProjectSecrets();
      const scoped: Record<string, string> = {};
      for (const name of extractReferencedSecrets(code)) {
        if (name in projectSecrets) scoped[name] = projectSecrets[name];
      }
      // Skip-si-no-cambió: hash de (código + specifiers + valores de secrets scoped).
      // Incluir los secrets hace que rotar uno cambie el hash → re-deploy automático.
      const codeHash = createHash("sha256")
        .update(`${code}|${det.specifiers.slice().sort().join(",")}|${JSON.stringify(scoped)}`)
        .digest("hex");

      if (settings.CF_FN_BUNDLER_ENABLED) {
        // Out-of-pool: encola al microservicio y ESPERA el resultado (durable, no "OK a ciegas").
        // El bundler hace el skip-check él mismo (lee __DYPAI_CODE_HASH__) → no chequeamos aquí.
        const { enqueueAndWaitBundle } = await import("../core/cf-functions/bundler-queue");
        const { buildWorkerSource } = await import("../core/cf-functions/harness");
        const { createCfRpcToken } = await import("../core/security");
        const { encryptJobSecrets } = await import("../core/cf-functions/job-crypto");
        const rpcUrl = settings.ENGINE_BASE_URL
          ? `${settings.ENGINE_BASE_URL.replace(/\/$/, "")}/internal/cf/rpc`
          : "";
        const jobData: Record<string, unknown> = {
          job_id: `${endpoint_id}:${node.id}`,
          project_id: projectId,
          script_name: scriptName,
          entry_source: buildWorkerSource(code),
          specifiers: det.specifiers,
          code_hash: codeHash,
          rpc_url: rpcUrl,
          rpc_token: createCfRpcToken(projectId, { ttlSeconds: 3600 }),
          dispatch_secret: settings.CF_FN_DISPATCH_SECRET || "",
        };
        if (!settings.CF_JOB_SECRET_KEY) {
          throw new Error("CF_JOB_SECRET_KEY is required when CF_FN_BUNDLER_ENABLED=true");
        }
        jobData.secrets_enc = encryptJobSecrets(scoped, settings.CF_JOB_SECRET_KEY);

        const res = await enqueueAndWaitBundle(jobData, 60_000);
        if (res.ok) (res.skipped ? skipped : deployed).push(String(node.id || ""));
        else if (res.timedOut) deploying.push(String(node.id || "")); // sigue en el bundler; run() avisará "preparando…"
        else errors[String(node.id || "")] = res.error || "bundler failed";
      } else {
        // Inline (fallback): el engine empaqueta en su propio proceso.
        if ((await getCfScriptCodeHash(scriptName)) === codeHash) {
          skipped.push(String(node.id || "")); // sin cambios → evita el bundle (60-90s)
          continue;
        }
        const bundle = await bundleCodeForCf(code, det.specifiers);
        await deployCfFunction({ scriptName, bundledCode: bundle.code, secrets: scoped, projectId, codeHash });
        deployed.push(String(node.id || ""));
      }
    } catch (err: any) {
      errors[String(node.id || "")] = String(err?.message || err);
      logger.error(`[cf-deploy] nodo ${node.id} de ${endpoint_id} (draft=${draft}): ${err?.message || err}`);
    }
  }

  return c.json({ ok: true, draft, deployed, skipped, deploying, errors });
});

router.post("/:endpoint_id/teardown", async (c) => {
  const endpoint_id = c.req.param("endpoint_id");
  // draft_only=true → solo borra los scripts draft (fn-d-*), NO el live. Lo usa el
  // discard de drafts: descartar un draft no debe matar la función en producción.
  const draftOnly = c.req.query("draft_only") === "true";
  const projectId = requestProjectIdStorage.getStore() || "";
  // Funciona si el endpoint aún existe; en el delete dev se llama ANTES de borrar la fila.
  const rows = await sql`SELECT workflow_code FROM system.endpoints WHERE id = ${endpoint_id}::uuid LIMIT 1`;
  if (rows.length) {
    const wc = parseWc(rows[0].workflow_code);
    for (const node of wc?.nodes ?? []) {
      if (node?.node_type !== "javascript_code") continue;
      const nodeId = String(node.id || "");
      await deleteCfFunction(cfScriptName(projectId, endpoint_id, nodeId, true)); // draft (fn-d-*)
      if (!draftOnly) {
        await deleteCfFunction(cfScriptName(projectId, endpoint_id, nodeId, false)); // live (fn-l-*)
      }
    }
  }
  return c.json({ ok: true });
});

export default router;
