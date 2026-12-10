/** execute_sql, test_endpoint and logs. */
import { appDb, engineFetch, HttpError, type App } from "./box";
import { sqlRoleFor, tenantDb } from "./tenant";

const MAX_ROWS = 500;

/**
 * Without `confirm` the query runs in a READ ONLY transaction: Postgres itself
 * refuses any write, so no keyword list can be fooled. With `confirm` it runs
 * normally, except on the schemas DYPAI manages.
 */
export async function executeSql(app: App, query: string, confirm: boolean) {
  if (!query?.trim()) throw new HttpError(400, "query is empty");
  if (confirm && /\b(auth|storage|system)\s*\.\s*"?\w/i.test(query) && !/^\s*(select|with|explain|show)\b/i.test(query)) {
    throw new HttpError(403, "the auth, storage and system schemas are managed by DYPAI and are not changed with execute_sql");
  }
  const role = await sqlRoleFor(app); // per-app role when enforced: same rights as the app
  // Logged in AS that role (never postgres + SET ROLE, which RESET ROLE undoes).
  const sql = role ? tenantDb(app, role) : appDb(app.db_name);
  try {
    const rows = await sql.begin(confirm ? "read write" : "read only", async (tx) => {
      await tx.unsafe("SET LOCAL statement_timeout = '30s'");
      return tx.unsafe(query);
    });
    const list = Array.isArray(rows) ? rows : [];
    return {
      rows: list.slice(0, MAX_ROWS),
      row_count: list.length,
      truncated: list.length > MAX_ROWS,
      command: (rows as any)?.command,
      affected: (rows as any)?.count,
    };
  } catch (e: any) {
    if (!confirm && /read-only transaction/i.test(e?.message || "")) {
      throw new HttpError(409, "this statement changes data. Explain to the user what it will change, and only if they agree run it again with confirm: true. (Table changes belong in a migration file.)", { needs_confirm: true });
    }
    throw new HttpError(400, e?.message || String(e));
  }
}

export async function testEndpoint(app: App, opts: { endpoint: string; method?: string; body?: unknown; as?: "admin" | "public"; debug?: boolean }) {
  const [ep] = await appDb(app.db_name)`SELECT id::text, name, method, workflow_code FROM system.endpoints WHERE name = ${opts.endpoint}`;
  if (!ep) throw new HttpError(404, `endpoint '${opts.endpoint}' does not exist (push first?)`);

  if (opts.debug) {
    // Runs the stored workflow in debug mode: output of every node.
    const r = await engineFetch(app, "/api/v0/admin/workflow/debug", {
      body: { workflow_code: ep.workflow_code, data: opts.body ?? {}, endpoint_name: ep.name },
    });
    return { mode: "debug", status: r.status, result: r.json };
  }

  const method = (opts.method || ep.method || "GET").toUpperCase();
  let path = `/api/v0/${encodeURIComponent(ep.name)}`;
  let rawBody: string | undefined;
  const headers: Record<string, string> = {};
  if (method === "GET" || method === "DELETE") {
    const qs = new URLSearchParams(Object.entries((opts.body as Record<string, unknown>) || {}).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]));
    if ([...qs].length) path += `?${qs}`;
  } else {
    rawBody = JSON.stringify(opts.body ?? {});
    headers["content-type"] = "application/json";
  }
  if (opts.as === "public") headers.authorization = ""; // as an anonymous visitor
  const started = Date.now();
  const r = await engineFetch(app, path, { method, rawBody, headers });
  const executionId = r.headers.get("x-dypai-execution-id");
  const out: Record<string, unknown> = {
    status: r.status,
    duration_ms: Date.now() - started,
    execution_id: executionId,
    response: typeof r.json === "string" ? r.json.slice(0, 20_000) : r.json,
  };
  if (!r.ok && executionId) {
    const t = await engineFetch(app, `/api/v0/admin/executions/${executionId}/trace`).catch(() => null);
    if (t?.ok) out.trace = t.json;
  }
  return out;
}

export async function logs(app: App, limit = 20) {
  const kinds = ["api", "schedule", "webhook"];
  const all: any[] = [];
  const notes: string[] = [];
  for (const k of kinds) {
    const r = await engineFetch(app, `/api/v0/admin/executions?trigger_type=${k}&limit=${limit}`).catch(() => null);
    if (r?.ok && Array.isArray(r.json)) all.push(...r.json);
    else if (k !== "api") notes.push(`${k}: ${JSON.stringify(r?.json ?? "unreachable").slice(0, 120)}`);
  }
  all.sort((a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime());
  return { executions: all.slice(0, limit), notes };
}
