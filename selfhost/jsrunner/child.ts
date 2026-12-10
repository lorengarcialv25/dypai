/**
 * One JavaScript execution (spawned by server.ts as an unprivileged uid).
 * stdin: the request JSON. stdout: one JSON line { ok, output, logs } or
 * { ok: false, error }. ctx.db/http/storage/dypai go back to the engine over
 * /internal/cf/rpc with the execution's token (same contract as the cloud's
 * Cloudflare harness), so their guardrails stay in the engine.
 */
import { executeCodeBlock } from "/app/src/core/sandbox";

const req = JSON.parse(await new Response(Bun.stdin.stream()).text());
const { url, token } = req.rpc || {};

const call = async (helper: string, op: string, args: unknown[]) => {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, helper, op, args }),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(`ctx.${helper}.${op}: ${json.error || `HTTP ${res.status}`}`);
  return json.result;
};
const proxy = (helper: string, ops: string[]) =>
  Object.freeze(Object.fromEntries(ops.map((op) => [op, (...args: unknown[]) => call(helper, op, args)])));

const helpers = {
  db: proxy("db", ["query", "select", "insert", "update", "delete"]),
  http: proxy("http", ["get", "post", "put", "patch", "delete"]),
  dypai: proxy("dypai", ["run"]),
  storage: proxy("storage", ["read", "list", "getUrl", "delete", "upload"]),
};

let out: unknown;
try {
  const r = await executeCodeBlock(
    String(req.code || ""),
    {
      data: req.data,
      input: req.input,
      nodes: req.nodes || {},
      user: req.user ?? null,
      env: req.env || {},
      secrets: req.secrets || {},
      helpers: helpers as any,
    },
    { timeout: Number(req.timeout_ms) || 5000, maxConsoleLogs: 50 },
  );
  out = { ok: true, output: r.output ?? null, logs: r.logs };
} catch (e: any) {
  out = { ok: false, error: String(e?.message || e) };
}
process.stdout.write(`\n${JSON.stringify(out)}\n`);
process.exit(0);
