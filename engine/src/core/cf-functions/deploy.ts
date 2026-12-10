/**
 * Deploy/invocación de funciones edge sobre Cloudflare Workers for Platforms.
 *
 * El nombre del script es DETERMINISTA en (projectId, endpointId, nodeId, draftMode)
 * — NO depende del código. Así:
 *  - re-desplegar el mismo nodo SOBREESCRIBE el mismo script (sin huérfanos),
 *  - `run()` recalcula el mismo nombre (con isDraftMode()) sin necesidad de guardar
 *    descriptor en ningún sitio → el preview de drafts funciona "gratis",
 *  - draft y live usan nombres distintos (prefijo d/l) → un deploy de draft NUNCA
 *    pisa la versión en producción.
 *
 * Debe ejecutarse DENTRO del ALS del proyecto (createCfRpcToken firma con el secreto
 * del proyecto vía currentJwtSecret()).
 */
import { createHash } from "node:crypto";
import { getSettings } from "../config";
import { createCfRpcToken } from "../security";
import { CodeSandboxError } from "../sandbox";

const CF_API = "https://api.cloudflare.com/client/v4";

function cfConfig() {
  const s = getSettings();
  return {
    accountId: s.CF_ACCOUNT_ID,
    apiToken: s.CF_WFP_API_TOKEN,
    namespace: s.CF_FN_NAMESPACE,
    dispatcherUrl: (s.CF_FN_DISPATCHER_URL || "").replace(/\/$/, ""),
    dispatchSecret: s.CF_FN_DISPATCH_SECRET,
    rpcUrl: s.ENGINE_BASE_URL ? `${s.ENGINE_BASE_URL.replace(/\/$/, "")}/internal/cf/rpc` : "",
  };
}

/** Nombre de script determinista y CF-safe. live=`fn-l-<hash>`, draft=`fn-d-<hash>`. */
export function cfScriptName(
  projectId: string,
  endpointId: string,
  nodeId: string,
  draftMode: boolean,
): string {
  const h = createHash("sha256").update(`${projectId}:${endpointId}:${nodeId}`).digest("hex").slice(0, 40);
  return `fn-${draftMode ? "d" : "l"}-${h}`;
}

export interface DeployCfArgs {
  scriptName: string;
  bundledCode: string;
  secrets: Record<string, string>; // solo los referenciados (scoped)
  projectId: string;
  codeHash?: string; // se hornea como binding __DYPAI_CODE_HASH__ para skip-si-no-cambió
}

/** Sube el bundle como user worker (con secrets + bindings RPC) y pasa el smoke-gate. */
export async function deployCfFunction(args: DeployCfArgs): Promise<void> {
  const cfg = cfConfig();
  if (!cfg.accountId || !cfg.apiToken) {
    throw new Error("CF Functions: faltan CF_ACCOUNT_ID / CF_WFP_API_TOKEN");
  }

  const bindings: any[] = [
    { type: "secret_text", name: "__DYPAI_SECRETS__", text: JSON.stringify(args.secrets || {}) },
  ];
  if (cfg.rpcUrl) {
    bindings.push({ type: "plain_text", name: "__DYPAI_RPC_URL__", text: cfg.rpcUrl });
    bindings.push({
      type: "secret_text",
      name: "__DYPAI_RPC_TOKEN__", // fallback; el token por-invocación (body) es el preferido
      text: createCfRpcToken(args.projectId, { ttlSeconds: 3600 }),
    });
  }
  if (cfg.dispatchSecret) {
    bindings.push({ type: "secret_text", name: "__DYPAI_DISPATCH_SECRET__", text: cfg.dispatchSecret });
  }
  if (args.codeHash) {
    // plain_text (legible al releer las settings) → permite skip-si-no-cambió en re-deploys.
    bindings.push({ type: "plain_text", name: "__DYPAI_CODE_HASH__", text: args.codeHash });
  }

  const metadata = {
    main_module: "index.js",
    compatibility_date: "2025-06-01",
    compatibility_flags: ["nodejs_compat"],
    bindings,
  };

  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
  form.append("index.js", new Blob([args.bundledCode], { type: "application/javascript+module" }), "index.js");

  const url = `${CF_API}/accounts/${cfg.accountId}/workers/dispatch/namespaces/${cfg.namespace}/scripts/${args.scriptName}`;
  const res = await fetch(url, { method: "PUT", headers: { Authorization: `Bearer ${cfg.apiToken}` }, body: form });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || !json.success) {
    throw new Error(`CF deploy falló: ${JSON.stringify(json.errors || json).slice(0, 1000)}`);
  }

  // Smoke gate: si peta al bootear (SDK incompatible con Workers), borramos y lanzamos
  // → el error sale al guardar, no en una request de cliente.
  await smokeInvoke(args.scriptName, cfg);
}

async function smokeInvoke(scriptName: string, cfg: ReturnType<typeof cfConfig>): Promise<void> {
  if (!cfg.dispatcherUrl) return;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (cfg.dispatchSecret) headers["x-dypai-dispatch"] = cfg.dispatchSecret;
  const res = await fetch(`${cfg.dispatcherUrl}/${scriptName}`, {
    method: "POST",
    headers,
    // Solo verifica boot/imports; el harness NO ejecuta main() con un __dypai_smoke__.
    body: JSON.stringify({ __dypai_smoke__: true }),
    signal: AbortSignal.timeout(15_000),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || (json && json.error)) {
    // limpia el script roto para no dejar basura enrutable
    await deleteCfFunction(scriptName);
    throw new Error(`CF smoke-invoke falló para ${scriptName}: ${json?.error || `HTTP ${res.status}`}`);
  }
}

export interface CfEnvelope {
  data: unknown;
  input?: unknown;
  automation?: unknown;
  nodes: Record<string, unknown>;
  user: unknown;
  env: Record<string, string>;
  __rpc_token__?: string;
}

export interface CfFunctionResult {
  output: unknown;
  logs: Array<{ level: "log" | "warn" | "error"; args: unknown[] }>;
}

/** Invoca una función vía el dispatcher. Devuelve { output, logs } (console capturado en el harness). */
export async function invokeCfFunction(
  scriptName: string,
  envelope: CfEnvelope,
  opts?: { timeoutMs?: number },
): Promise<CfFunctionResult> {
  const cfg = cfConfig();
  if (!cfg.dispatcherUrl) throw new CodeSandboxError("CF Functions: falta CF_FN_DISPATCHER_URL");
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (cfg.dispatchSecret) headers["x-dypai-dispatch"] = cfg.dispatchSecret;
  let res: Response;
  try {
    res = await fetch(`${cfg.dispatcherUrl}/${scriptName}`, {
      method: "POST",
      headers,
      body: JSON.stringify(envelope),
      signal: AbortSignal.timeout(opts?.timeoutMs ?? 30_000),
    });
  } catch (err: any) {
    throw new CodeSandboxError(`CF invoke falló: ${String(err?.message || err)}`);
  }
  const json: any = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = json?.error || `HTTP ${res.status}`;
    // 404 del dispatcher = script no desplegado todavía → mensaje claro.
    throw new CodeSandboxError(
      res.status === 404 || /not found/i.test(String(msg))
        ? "Edge function no desplegada todavía (guarda/promueve el endpoint para desplegarla)."
        : String(msg),
    );
  }
  // Desempaqueta el envelope { __dypai_result__, __dypai_logs__ } del harness.
  if (json && typeof json === "object" && "__dypai_result__" in json) {
    return { output: json.__dypai_result__, logs: Array.isArray(json.__dypai_logs__) ? json.__dypai_logs__ : [] };
  }
  return { output: json, logs: [] }; // fallback (harness viejo)
}

export async function deleteCfFunction(scriptName: string): Promise<void> {
  const cfg = cfConfig();
  if (!cfg.accountId || !cfg.apiToken || !scriptName) return;
  const url = `${CF_API}/accounts/${cfg.accountId}/workers/dispatch/namespaces/${cfg.namespace}/scripts/${scriptName}`;
  await fetch(url, { method: "DELETE", headers: { Authorization: `Bearer ${cfg.apiToken}` } }).catch(() => {});
}

/**
 * Lee el hash de código baked (binding plain_text __DYPAI_CODE_HASH__) del script ya
 * desplegado. Devuelve null si no existe / error → fuerza re-deploy (fail-open, seguro).
 */
export async function getCfScriptCodeHash(scriptName: string): Promise<string | null> {
  const cfg = cfConfig();
  if (!cfg.accountId || !cfg.apiToken || !scriptName) return null;
  try {
    const url = `${CF_API}/accounts/${cfg.accountId}/workers/dispatch/namespaces/${cfg.namespace}/scripts/${scriptName}/settings`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${cfg.apiToken}` } });
    if (!res.ok) return null;
    const json: any = await res.json().catch(() => null);
    const bindings = json?.result?.bindings;
    if (!Array.isArray(bindings)) return null;
    return bindings.find((b: any) => b?.name === "__DYPAI_CODE_HASH__")?.text ?? null;
  } catch {
    return null;
  }
}
