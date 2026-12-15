/**
 * Compiled rows → the app's live endpoints, in ONE transaction: upsert every
 * row, delete endpoints that are no longer in the folder (the folder is the
 * truth), keep system.schedules in step with `trigger.schedule`. Then tell the
 * engine: drop its caches, re-arm crons and webhook/telegram triggers.
 * No drafts: what is pushed is live.
 */
import { appDb, engineFetch, env, registry, type App } from "./box";

const ADMIN_LIB = env("SELFHOST_ADMIN_DIR", "/opt/dypai-api/selfhost-admin");
type Automations = typeof import("../../admin/lib/automations");
let autoPromise: Promise<Automations> | null = null;
const automations = (): Promise<Automations> => (autoPromise ??= import(`${ADMIN_LIB}/lib/automations.ts`));
import type { EndpointRow } from "./compile";

/** Same rules as Core's extract_schedule_from_workflow (services/engine/schedules.py). */
export function cronOf(row: EndpointRow): { cron: string; timezone: string; payload: Record<string, unknown> } | null {
  const sch = row.workflow_code?.execution_config?.triggers?.schedule ?? row.execution_config?.triggers?.schedule;
  if (!sch || sch.enabled !== true) return null;
  const placeholder = (v: unknown) => typeof v === "string" && v.includes("${");
  const int = (v: unknown, d: number) => (Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : d);
  let cron: string | null = null;
  const explicit = sch.cron ?? sch.cron_expression;
  if (explicit != null) cron = typeof explicit === "string" && explicit.trim() && !placeholder(explicit) ? explicit.trim() : null;
  else {
    const type = String(sch.schedule_type || "interval").toLowerCase();
    if (type === "interval" && !placeholder(sch.interval_value)) {
      const n = Math.max(1, int(sch.interval_value ?? 30, 30));
      const unit = String(sch.interval_unit || "minutes").toLowerCase();
      cron = unit === "seconds" ? `*/${n} * * * * *` : unit === "hours" ? `0 */${n} * * *` : `*/${n} * * * *`;
    } else if (type === "daily" && !placeholder(sch.daily_hour) && !placeholder(sch.daily_minute)) {
      cron = `${Math.min(59, Math.max(0, int(sch.daily_minute ?? 0, 0)))} ${Math.min(23, Math.max(0, int(sch.daily_hour ?? 9, 9)))} * * *`;
    }
  }
  if (!cron) return null;
  return { cron, timezone: String(sch.timezone || "UTC"), payload: { schedule_type: sch.schedule_type ?? null, source_node_id: "start" } };
}

export type PublishSummary = { created: string[]; updated: string[]; deleted: string[]; unchanged: string[]; warnings: string[] };

const stable = (v: unknown): string => JSON.stringify(v, (_k, x) =>
  x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x);

export async function publish(app: App, rows: EndpointRow[]): Promise<PublishSummary> {
  const sql = appDb(app.db_name);
  const summary: PublishSummary = { created: [], updated: [], deleted: [], unchanged: [], warnings: [] };
  const live = await sql`SELECT id::text, name FROM system.endpoints`;
  const wanted = new Set(rows.map((r) => r.name));
  const gone = live.filter((e: any) => !wanted.has(e.name));

  // Disarm webhook/telegram triggers of endpoints about to disappear.
  for (const e of gone) await engineFetch(app, `/internal/triggers/${e.id}/deactivate`, { method: "POST", body: {} }).catch(() => {});

  const ids = new Map<string, string>();
  const hadCron = new Map<string, boolean>(); // the live endpoint declared a cron before this push
  await sql.begin(async (tx) => {
    // Who made a row. Text in this box's template; uuid in some apps moved from
    // DYPAI cloud (the import aligns them, this is the safety net): NULL there.
    const textCols = new Set((await tx`
      SELECT table_name FROM information_schema.columns
       WHERE table_schema = 'system' AND column_name = 'created_by' AND data_type IN ('text', 'character varying')`).map((r: any) => r.table_name));
    const by = (table: string) => (textCols.has(table) ? "selfhost-push" : null);
    const groups = new Map<string, string>(
      (await tx`SELECT id::text, name FROM system.endpoints_group`).map((g: any) => [g.name, g.id]),
    );
    for (const name of new Set(rows.map((r) => r.group_name).filter(Boolean) as string[])) {
      if (!groups.has(name)) {
        const [g] = await tx`INSERT INTO system.endpoints_group (name, created_by) VALUES (${name}, ${by("endpoints_group")}) RETURNING id::text`;
        groups.set(name, g.id);
      }
    }
    for (const r of rows) {
      const fields = {
        description: r.description,
        method: r.method,
        workflow_code: r.workflow_code,
        workflow: r.workflow,
        workflow_source: r.workflow_source,
        workflow_registry_versions: r.workflow_registry_versions,
        execution_config: r.execution_config,
        input: r.input,
        output: r.output,
        response_cardinality: r.response_cardinality,
        allowed_roles: r.allowed_roles,
        is_tool: r.is_tool,
        tool_description: r.tool_description,
        group_id: r.group_name ? groups.get(r.group_name)! : null,
      };
      const [cur] = await tx`
        SELECT id::text, description, method, workflow_code, workflow, workflow_source, workflow_registry_versions,
               execution_config, input, output, response_cardinality, allowed_roles, is_tool, tool_description,
               group_id::text, is_active
        FROM system.endpoints WHERE name = ${r.name}`;
      const j = (v: unknown) => (v == null ? null : tx.json(v as any));
      if (cur) hadCron.set(r.name, cronOf({ workflow_code: cur.workflow_code, execution_config: cur.execution_config } as EndpointRow) !== null);
      if (!cur) {
        const [ins] = await tx`
          INSERT INTO system.endpoints (name, description, method, workflow_code, workflow, workflow_source,
            workflow_registry_versions, execution_config, input, output, response_cardinality, allowed_roles,
            is_tool, tool_description, group_id, is_active, created_by)
          VALUES (${r.name}, ${fields.description}, ${fields.method}, ${j(fields.workflow_code)}, ${j(fields.workflow)},
            ${j(fields.workflow_source)}, ${tx.json(fields.workflow_registry_versions as any)}, ${j(fields.execution_config)},
            ${j(fields.input)}, ${j(fields.output)}, ${fields.response_cardinality}, ${fields.allowed_roles},
            ${fields.is_tool}, ${fields.tool_description}, ${fields.group_id}, true, ${by("endpoints")})
          RETURNING id::text`;
        ids.set(r.name, ins.id);
        summary.created.push(r.name);
      } else {
        ids.set(r.name, cur.id);
        const same = cur.is_active && Object.entries(fields).every(([k, v]) => stable(cur[k] ?? null) === stable(v ?? null));
        if (same) { summary.unchanged.push(r.name); continue; }
        await tx`
          UPDATE system.endpoints SET description = ${fields.description}, method = ${fields.method},
            workflow_code = ${j(fields.workflow_code)}, workflow = ${j(fields.workflow)}, workflow_source = ${j(fields.workflow_source)},
            workflow_registry_versions = ${tx.json(fields.workflow_registry_versions as any)}, execution_config = ${j(fields.execution_config)},
            input = ${j(fields.input)}, output = ${j(fields.output)}, response_cardinality = ${fields.response_cardinality},
            allowed_roles = ${fields.allowed_roles}, is_tool = ${fields.is_tool}, tool_description = ${fields.tool_description},
            group_id = ${fields.group_id}, is_active = true, revision = revision + 1, updated_at = now()
          WHERE id = ${cur.id}`;
        summary.updated.push(r.name);
      }
    }

    // Agent nodes name their tools by endpoint name in the folder; the engine wants ids.
    for (const r of rows) {
      const nodes = r.workflow_code?.nodes;
      if (!Array.isArray(nodes) || !nodes.some((n: any) => Array.isArray(n?.parameters?.tool_ids))) continue;
      const wc = structuredClone(r.workflow_code);
      for (const n of wc.nodes) {
        if (Array.isArray(n?.parameters?.tool_ids)) n.parameters.tool_ids = n.parameters.tool_ids.map((t: string) => ids.get(t) || t);
      }
      await tx`UPDATE system.endpoints SET workflow_code = ${tx.json(wc)} WHERE id = ${ids.get(r.name)!}`;
    }

    for (const e of gone) {
      await tx`DELETE FROM system.endpoints WHERE id = ${e.id}`; // schedules cascade
      summary.deleted.push(e.name);
    }

    // Crons declared in the endpoint (trigger.schedule) ↔ system.schedules.
    // A push never switches on a cron the owner paused (`./dypai schedules`,
    // or the import of an app still running in DYPAI cloud): only one this
    // file itself had switched off (payload.off_in_file).
    for (const r of rows) {
      const id = ids.get(r.name)!;
      const want = cronOf(r);
      const [cur] = await tx`SELECT id::text, cron_expression, timezone, is_active, payload FROM system.schedules WHERE endpoint_id = ${id} ORDER BY created_at LIMIT 1`;
      if (want && !cur) {
        await tx`INSERT INTO system.schedules (project_id, endpoint_id, cron_expression, timezone, is_active, payload, created_by)
                 VALUES (${app.project_id}, ${id}, ${want.cron}, ${want.timezone}, true, ${tx.json(want.payload as any)}, ${by("schedules")})`;
      } else if (want && cur) {
        const backOn = cur.payload?.off_in_file === true;
        if (cur.cron_expression === want.cron && cur.timezone === want.timezone && !backOn) continue;
        await tx`UPDATE system.schedules SET cron_expression = ${want.cron}, timezone = ${want.timezone},
                   is_active = ${backOn ? true : cur.is_active}, payload = payload - 'off_in_file',
                   sync_status = 'pending', version = version + 1, updated_at = now() WHERE id = ${cur.id}`;
      } else if (!want && cur && hadCron.get(r.name)) {
        // Schedule switched off in the file (it declared one before this push). Crons added by
        // hand (./dypai new-app --with-cron, ./dypai schedules) are not declared in any file: left alone.
        await tx`UPDATE system.schedules SET is_active = false, payload = payload || '{"off_in_file": true}'::jsonb,
                   version = version + 1, updated_at = now() WHERE endpoint_id = ${id} AND is_active`;
      }
    }
  });

  // The engine: caches, crons, triggers. Failures here are reported, not fatal:
  // the endpoints are already live and the next push/up re-syncs.
  const inv = await engineFetch(app, "/internal/config/invalidate", { body: { project_id: app.project_id } }).catch((e) => ({ ok: false, json: String(e) }));
  if (!inv.ok) summary.warnings.push(`cache invalidation failed: ${JSON.stringify(inv.json).slice(0, 200)} (changes may take up to 5 minutes)`);
  const sch = await engineFetch(app, "/internal/schedules/sync", { body: { full_resync: true } }).catch((e) => ({ ok: false, json: String(e) }));
  if (!sch.ok) summary.warnings.push(`cron sync: ${JSON.stringify(sch.json).slice(0, 200)}`);
  // Bots (Telegram, Twilio) register this server with their provider. One the
  // owner has not switched on here (an app moved from DYPAI cloud, still
  // running there) is left alone: registering it would take it from the cloud.
  const auto = await automations();
  await auto.ensureTriggersTable(registry).catch(() => {});
  const on = new Set((await registry`SELECT endpoint FROM selfhost_triggers_on WHERE project_id = ${app.project_id}::uuid`.catch(() => [] as any[])).map((r: any) => r.endpoint));
  for (const name of [...summary.created, ...summary.updated]) {
    const bot = auto.registeringTrigger(rows.find((r) => r.name === name)?.workflow_code);
    if (bot && !on.has(name) && !summary.created.includes(name)) {
      summary.warnings.push(`${auto.REGISTERING_TRIGGERS[bot]} bot ${name} is paused on this server: ./dypai schedules ${app.slug} on ${name} (once it is off in DYPAI cloud)`);
      continue;
    }
    const t = await engineFetch(app, "/internal/triggers/sync", { body: { endpoint_id: ids.get(name) } }).catch((e) => ({ ok: false, json: String(e) }));
    if (!t.ok) summary.warnings.push(`trigger sync ${name}: ${JSON.stringify(t.json).slice(0, 200)}`);
    else if (bot) await registry`INSERT INTO selfhost_triggers_on (project_id, endpoint) VALUES (${app.project_id}::uuid, ${name}) ON CONFLICT DO NOTHING`.catch(() => {});
  }
  return summary;
}
