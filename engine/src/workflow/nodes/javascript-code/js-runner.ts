/**
 * Out-of-process JavaScript for the self-host box (JS_RUNNER_URL).
 *
 * `node:vm` is not a security boundary: code that reaches the host `Function`
 * reads this process's environment (PLATFORM_ENCRYPTION_KEY, the superuser
 * database URL, PROJECT_SQL_ROLE_SECRET). With JS_RUNNER_URL set, the
 * javascript_code node sends the code and its inputs to a runner service that
 * holds none of those secrets and runs each execution as an unprivileged,
 * per-project uid. ctx.db / http / storage / dypai come back here through
 * /internal/cf/rpc with a short-lived token signed with the project's own
 * secret, so they keep the same guardrails as the in-process helpers.
 */
import { CodeSandboxError } from "../../../core/sandbox";

export interface JsRunnerRequest {
  projectId: string;
  code: string;
  data: unknown;
  input: unknown;
  nodes: Record<string, unknown>;
  user: unknown;
  env: Record<string, string>;
  secrets: Record<string, string>;
  timeoutMs: number;
  rpcToken: string;
}

export interface JsRunnerResult {
  output: unknown;
  logs: Array<{ level: "log" | "warn" | "error"; args: unknown[] }>;
}

export async function runInJsRunner(
  settings: { JS_RUNNER_URL: string; JS_RUNNER_SECRET?: string; JS_RUNNER_RPC_URL: string },
  req: JsRunnerRequest,
): Promise<JsRunnerResult> {
  if (!settings.JS_RUNNER_RPC_URL) {
    throw new CodeSandboxError("JS_RUNNER_URL is set but JS_RUNNER_RPC_URL is empty.");
  }
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (settings.JS_RUNNER_SECRET) headers["x-dypai-runner"] = settings.JS_RUNNER_SECRET;
  let res: Response;
  try {
    res = await fetch(`${settings.JS_RUNNER_URL.replace(/\/+$/, "")}/run`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        project_id: req.projectId,
        code: req.code,
        data: req.data,
        input: req.input,
        nodes: req.nodes,
        user: req.user,
        env: req.env,
        secrets: req.secrets,
        timeout_ms: req.timeoutMs,
        rpc: { url: settings.JS_RUNNER_RPC_URL, token: req.rpcToken },
      }),
      // The runner enforces timeout_ms itself; this only covers a hung runner.
      signal: AbortSignal.timeout(req.timeoutMs + 15_000),
    });
  } catch (err: any) {
    throw new CodeSandboxError(`JavaScript runner unreachable: ${String(err?.message || err)}`);
  }
  const json: any = await res.json().catch(() => null);
  if (!res.ok || !json || json.ok !== true) {
    throw new CodeSandboxError(String(json?.error || `JavaScript runner HTTP ${res.status}`));
  }
  return { output: json.output, logs: Array.isArray(json.logs) ? json.logs : [] };
}
