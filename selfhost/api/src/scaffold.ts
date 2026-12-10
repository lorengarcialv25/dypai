/**
 * First pull of an app that has no version yet: write its live endpoints as
 * a folder (the same YAML the cloud `dypai_pull` writes) plus AGENTS.md, so
 * the user's AI knows the layout and the workflow.
 */
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import YAML from "yaml";
// @ts-ignore — plain JS module of the published MCP package
import { serializeEndpoint } from "@dypai-ai/mcp/src/tools/sync/codec.js";
import { appDb, publicUrl, type App } from "./box";

const TEMPLATE = join(import.meta.dir, "..", "templates", "AGENTS.md");

export async function agentsMd(app: App): Promise<string> {
  return (await readFile(TEMPLATE, "utf8"))
    .replaceAll("{{APP}}", app.slug)
    .replaceAll("{{WEB_URL}}", publicUrl(app.domain))
    .replaceAll("{{API_URL}}", publicUrl(`api.${app.domain}`));
}

export async function scaffoldFromLive(app: App, dir: string): Promise<number> {
  const sql = appDb(app.db_name);
  const rows = await sql`
    SELECT id::text, name, method, description, workflow_code, input, output, response_cardinality,
           allowed_roles, is_tool, tool_description, group_id::text, execution_config
    FROM system.endpoints WHERE is_active ORDER BY name`;
  const creds = await sql`SELECT id::text, name FROM system.credentials`;
  const groups = await sql`SELECT id::text, name FROM system.endpoints_group`;
  const mapsCtx = {
    credIdToName: Object.fromEntries(creds.map((c: any) => [c.id, c.name])),
    groupIdToName: Object.fromEntries(groups.map((g: any) => [g.id, g.name])),
    endpointIdToName: Object.fromEntries(rows.map((r: any) => [r.id, r.name])),
  };
  const put = async (rel: string, content: string) => {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), content);
  };
  for (const row of rows) {
    // Triggers may live only in the execution_config column (rows not written by push).
    const wc = row.workflow_code || {};
    if (!wc.execution_config && row.execution_config) row.workflow_code = { ...wc, execution_config: row.execution_config };
    const { doc, extractedFiles } = serializeEndpoint(row, mapsCtx);
    const group = doc.group;
    delete doc.group; // the folder carries the group
    await put(`dypai/endpoints/${group ? `${group}/` : ""}${row.name}.yaml`, YAML.stringify(doc, { lineWidth: 0 }));
    for (const f of extractedFiles) await put(`dypai/${f.path}`, f.content);
  }
  await put("dypai/migrations/.gitkeep", "");
  await put("AGENTS.md", await agentsMd(app));
  return rows.length;
}
