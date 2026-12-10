/**
 * Sample content for a new self-hosted app: a table, a few endpoints in the
 * engine's executable format (system.endpoints.workflow_code, schema 2.0) and a
 * placeholder frontend. Enough to prove endpoints, auth, database, storage and
 * crons work end to end; delete or replace freely (`new-app --empty` skips it).
 */

export const SAMPLE_SQL = `
CREATE TABLE IF NOT EXISTS public.notes (
  id         BIGSERIAL PRIMARY KEY,
  user_id    TEXT NOT NULL,
  text       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.ticks (
  id       BIGSERIAL PRIMARY KEY,
  fired_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

type Endpoint = {
  name: string;
  description: string;
  method: string;
  allowed_roles: string[] | null;
  execution_config: Record<string, unknown>;
  workflow_code: Record<string, unknown>;
};

const http = (auth_mode: "public" | "jwt" | "api_key") => ({ triggers: { http_api: { enabled: true, auth_mode } } });
const single = (node: Record<string, unknown>) => ({
  schema_version: "2.0",
  nodes: [{ ...node, id: "main", is_return: true }],
  edges: [],
});

export const SAMPLE_ENDPOINTS: Endpoint[] = [
  {
    name: "hello",
    description: "Public health check of the sample app.",
    method: "GET",
    allowed_roles: null,
    execution_config: http("public"),
    workflow_code: single({
      node_type: "set_fields",
      parameters: { operation: "compose", fields: { ok: true, message: "Hola desde tu servidor DYPAI" } },
    }),
  },
  {
    name: "notes-add",
    description: "Adds a note for the signed-in user. Body: { text }",
    method: "POST",
    allowed_roles: null,
    execution_config: http("jwt"),
    workflow_code: single({
      node_type: "dypai_database",
      parameters: {
        operation: "query",
        query: "INSERT INTO public.notes (user_id, text) VALUES (${current_user_id}, ${text}) RETURNING id, text, created_at",
      },
    }),
  },
  {
    name: "notes-list",
    description: "Lists the signed-in user's notes.",
    method: "GET",
    allowed_roles: null,
    execution_config: http("jwt"),
    workflow_code: single({
      node_type: "dypai_database",
      parameters: {
        operation: "query",
        query: "SELECT id, text, created_at FROM public.notes WHERE user_id = ${current_user_id} ORDER BY id DESC",
      },
    }),
  },
  {
    name: "upload",
    description: "Two-step browser upload (SDK useUpload): sign, PUT, confirm.",
    method: "POST",
    allowed_roles: null,
    execution_config: http("jwt"),
    workflow_code: single({
      node_type: "dypai_storage",
      parameters: { operation: "upload", bucket: "dypai-storage" },
    }),
  },
  {
    name: "download",
    description: "Signed download URL for a stored file. Body: { file_path }",
    method: "POST",
    allowed_roles: null,
    execution_config: http("jwt"),
    workflow_code: single({
      node_type: "dypai_storage",
      parameters: { operation: "download", bucket: "dypai-storage" },
    }),
  },
  {
    name: "file-read",
    description: "Server-side read of a stored file (base64). Body: { file_path }",
    method: "POST",
    allowed_roles: null,
    execution_config: http("jwt"),
    workflow_code: single({
      node_type: "dypai_storage",
      parameters: { operation: "read", bucket: "dypai-storage" },
    }),
  },
];

/** Cron target: no HTTP entry, only the scheduler can run it. */
export const TICK_ENDPOINT: Endpoint = {
  name: "tick",
  description: "Records one row per cron run.",
  method: "POST",
  allowed_roles: null,
  execution_config: { triggers: { http_api: { enabled: false } } },
  workflow_code: single({
    node_type: "dypai_database",
    parameters: { operation: "query", query: "INSERT INTO public.ticks DEFAULT VALUES RETURNING id, fired_at" },
  }),
};

export function sampleIndexHtml(slug: string, apiUrl: string): string {
  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${slug}</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 40rem; margin: 4rem auto; padding: 0 1rem; line-height: 1.5; color: #1b1b1b; }
  code { background: #f1f1f1; padding: .1rem .3rem; border-radius: 4px; }
</style>
</head>
<body>
<h1>${slug}</h1>
<p>Tu app está funcionando en tu propio servidor.</p>
<p>Respuesta de la API (<code>${apiUrl}/api/v0/hello</code>):</p>
<pre id="out">cargando…</pre>
<p>Sustituye esta página copiando el <code>dist/</code> de tu frontend en <code>selfhost/apps/${slug}/dist</code>.</p>
<script>
fetch(${JSON.stringify(apiUrl + "/api/v0/hello")}).then(r => r.json()).then(j => {
  document.getElementById("out").textContent = JSON.stringify(j, null, 2);
}).catch(e => { document.getElementById("out").textContent = "Error: " + e; });
</script>
</body>
</html>
`;
}
