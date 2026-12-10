/**
 * App folder → endpoint rows for system.endpoints. Pure: reads files, never
 * touches a database.
 *
 * Two authoring formats, the same two the cloud accepts:
 *   dypai/endpoints/**.yaml  → the YAML codec of the DYPAI MCP (@dypai-ai/mcp,
 *                              the code the cloud `dypai_push` uses)
 *   dypai/flows/**.flow.ts   → the DYPAI backend compiler, vendored in
 *                              ../vendor/backend-compiler (same code as the
 *                              cloud compiler service, run in-process)
 * A flow and a YAML file with the same endpoint name: the flow wins (as in the cloud).
 */
import { readdir, readFile, lstat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import YAML from "yaml";
// @ts-ignore — plain JS module of the published MCP package
import { deserializeEndpoint } from "@dypai-ai/mcp/src/tools/sync/codec.js";
import { buildEffectivePushPayloads } from "../vendor/backend-compiler/src/effectiveWorkflows";
import { filterSnapshotFiles, withMaterializedSnapshot } from "../vendor/backend-compiler/src/snapshot";

export type Diagnostic = { severity: "error" | "warn"; message: string; file?: string; endpoint?: string; hint?: string };

export type EndpointRow = {
  name: string;
  method: string;
  description: string | null;
  workflow_code: Record<string, any>;
  workflow: Record<string, any> | null;
  workflow_source: Record<string, any> | null;
  workflow_registry_versions: Record<string, any>;
  execution_config: Record<string, any>;
  input: any;
  output: any;
  response_cardinality: string | null;
  allowed_roles: string[];
  is_tool: boolean;
  tool_description: string | null;
  group_name: string | null;
  source_file: string;
};

export type CompileResult = { ok: boolean; rows: EndpointRow[]; diagnostics: Diagnostic[] };

const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/;
const NPM_IMPORT_RE = /(?:from\s*|import\s*\(\s*)["']npm:/;

/** Every regular file under `dir`, as posix paths relative to `root`. */
export async function listFiles(root: string, dir = root, out: string[] = []): Promise<string[]> {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const abs = join(dir, e.name);
    if (e.isDirectory()) await listFiles(root, abs, out);
    else if (e.isFile()) out.push(relative(root, abs).split(sep).join("/"));
  }
  return out;
}

function err(message: string, extra: Partial<Diagnostic> = {}): Diagnostic {
  return { severity: "error", message, ...extra };
}

/** `trigger.schedule`, `trigger.webhook`… live in workflow_code.execution_config; the column mirrors it. */
function executionConfigOf(workflowCode: Record<string, any>, fallback?: Record<string, any>) {
  return (workflowCode?.execution_config as Record<string, any>) || fallback || { triggers: { http_api: { enabled: true, auth_mode: "jwt" } } };
}

async function compileYaml(root: string, files: string[], credNameToId: Record<string, string>): Promise<CompileResult> {
  const rows: EndpointRow[] = [];
  const diagnostics: Diagnostic[] = [];
  const yamlFiles = files.filter((f) => f.startsWith("dypai/endpoints/") && /\.ya?ml$/i.test(f));
  for (const file of yamlFiles) {
    try {
      const doc = YAML.parse(await readFile(join(root, file), "utf8"));
      if (!doc || typeof doc !== "object") throw new Error("the file is empty or not a YAML object");
      if (!doc.name || !NAME_RE.test(String(doc.name))) {
        diagnostics.push(err(`'name' is missing or invalid (letters, digits, '-' and '_')`, { file }));
        continue;
      }
      const folder = file.slice("dypai/endpoints/".length).split("/");
      const group = doc.group || (folder.length > 1 ? folder[0] : null);
      const readRef = (p: string) => {
        const rel = String(p).replace(/^\.\//, "");
        if (rel.split("/").some((s) => s === "..")) throw new Error(`file reference '${p}' leaves the dypai/ folder`);
        const abs = join(root, "dypai", rel);
        // Resolved synchronously by the codec: read eagerly below.
        const content = refCache.get(abs);
        if (content === undefined) throw new Error(`referenced file not found: dypai/${rel}`);
        return content;
      };
      const refCache = new Map<string, string>();
      for (const ref of collectFileRefs(doc)) {
        const abs = join(root, "dypai", String(ref).replace(/^\.\//, ""));
        try { refCache.set(abs, await readFile(abs, "utf8")); } catch { /* reported by readRef */ }
      }
      const row = deserializeEndpoint(doc, {
        credNameToId,
        groupNameToId: {},
        endpointNameToId: {},
        readFile: readRef,
      });
      rows.push({
        name: row.name,
        method: row.method,
        description: row.description,
        workflow_code: row.workflow_code,
        workflow: null,
        workflow_source: { kind: "yaml", file },
        workflow_registry_versions: {},
        execution_config: executionConfigOf(row.workflow_code),
        input: row.input,
        output: row.output,
        response_cardinality: row.response_cardinality,
        allowed_roles: row.allowed_roles || [],
        is_tool: row.is_tool,
        tool_description: row.tool_description,
        group_name: group ? String(group) : null,
        source_file: file,
      });
    } catch (e: any) {
      diagnostics.push(err(e?.message || String(e), { file }));
    }
  }
  return { ok: !diagnostics.some((d) => d.severity === "error"), rows, diagnostics };
}

function collectFileRefs(node: any, out: string[] = []): string[] {
  if (Array.isArray(node)) node.forEach((n) => collectFileRefs(n, out));
  else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k.endsWith("_file") && typeof v === "string") out.push(v);
      else collectFileRefs(v, out);
    }
  }
  return out;
}

async function compileFlows(root: string, files: string[]): Promise<CompileResult> {
  const flowFiles = files.filter((f) => /^dypai\/(flows|automations)\/.*\.ts$/i.test(f));
  if (!flowFiles.length) return { ok: true, rows: [], diagnostics: [] };
  const snapshot = [];
  for (const path of files) {
    if (!path.startsWith("dypai/") && path !== "dypai.config.yaml") continue;
    if (/\.(ya?ml)$/i.test(path) && path.startsWith("dypai/endpoints/")) continue; // YAML goes through the codec
    snapshot.push({ path, content: await readFile(join(root, path), "utf8") });
  }
  const filtered = filterSnapshotFiles(snapshot);
  if (!filtered.ok) return { ok: false, rows: [], diagnostics: [err(filtered.error || "no flow files")] };
  const result = await withMaterializedSnapshot(filtered.files, (dir) => buildEffectivePushPayloads(dir));
  const diagnostics: Diagnostic[] = result.diagnostics.map((d: any) => ({
    severity: d.severity === "error" ? "error" : "warn",
    message: d.message,
    file: d.file,
    endpoint: d.endpoint,
    hint: d.fix_hint,
  }));
  const rows: EndpointRow[] = result.payloads.map((p: any) => ({
    name: p.name,
    method: String(p.method || "POST").toUpperCase(),
    description: p.description ?? null,
    workflow_code: p.workflow_code,
    workflow: p.workflow ?? null,
    workflow_source: p.workflow_source ?? null,
    workflow_registry_versions: p.workflow_registry_versions ?? {},
    execution_config: executionConfigOf(p.workflow_code, p.execution_config),
    input: p.input ?? null,
    output: p.output ?? null,
    response_cardinality: p.response_cardinality ?? null,
    allowed_roles: p.allowed_roles ?? [],
    is_tool: !!p.is_tool,
    tool_description: p.tool_description ?? null,
    group_name: p.group_name ?? null,
    source_file: p.workflow_source?.file || p.name,
  }));
  return { ok: result.ok, rows, diagnostics };
}

/** Compile the whole app folder. `ok: false` → nothing may be applied. */
export async function compileFolder(root: string, credNameToId: Record<string, string> = {}): Promise<CompileResult> {
  const files = await listFiles(root);
  const diagnostics: Diagnostic[] = [];

  // Out of scope on this server: npm: packages need DYPAI Compute (cloud only).
  for (const f of files) {
    if (!/^dypai\/(code|flows|automations|endpoints)\//.test(f) || !/\.(js|mjs|ts|ya?ml)$/i.test(f)) continue;
    const st = await lstat(join(root, f));
    if (st.size > 1024 * 1024) { diagnostics.push(err("file larger than 1 MB", { file: f })); continue; }
    if (NPM_IMPORT_RE.test(await readFile(join(root, f), "utf8"))) {
      diagnostics.push(err("imports an 'npm:' package. This server runs plain JavaScript only; npm packages need DYPAI cloud (Compute).", {
        file: f,
        hint: "Rewrite the code without the npm: import (plain JS, fetch, ctx.db…), or keep this app on DYPAI cloud.",
      }));
    }
  }

  const yaml = await compileYaml(root, files, credNameToId);
  const flows = await compileFlows(root, files);
  diagnostics.push(...yaml.diagnostics, ...flows.diagnostics);

  const byName = new Map<string, EndpointRow>();
  for (const row of yaml.rows) {
    const dup = byName.get(row.name);
    if (dup) diagnostics.push(err(`two files define the endpoint '${row.name}' (${dup.source_file})`, { file: row.source_file, endpoint: row.name }));
    byName.set(row.name, row);
  }
  for (const row of flows.rows) {
    const shadowed = byName.get(row.name);
    if (shadowed && shadowed.workflow_source?.kind === "yaml") {
      diagnostics.push({ severity: "warn", endpoint: row.name, file: shadowed.source_file, message: `the flow ${row.source_file} replaces this YAML endpoint (same name); delete the YAML file` });
    }
    byName.set(row.name, row);
  }
  for (const row of byName.values()) {
    if (!NAME_RE.test(row.name)) diagnostics.push(err(`invalid endpoint name '${row.name}'`, { file: row.source_file }));
  }
  const ok = !diagnostics.some((d) => d.severity === "error");
  return { ok, rows: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)), diagnostics };
}
