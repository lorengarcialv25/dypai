/**
 * One endpoint row ↔ its YAML file, without losing anything on the way.
 *
 * The YAML codec of the DYPAI MCP (@dypai-ai/mcp sync/codec) only carries the
 * parts of workflow_code it knows (nodes, edges, triggers, on_error) and drops
 * a node's `variable` when it equals its id. Rows made by DYPAI cloud have
 * more: `timeout_seconds`, `metadata`… Without them, pull → push of an app
 * moved from the cloud changed it (and failed outright, see below). So both
 * sides here carry every other top-level key of workflow_code as a key of the
 * YAML's `workflow:` block, and write `variable` always.
 *
 * Compute artifacts (cloud only) are dropped on both sides: a node's
 * `parameters.compute_artifact` and `metadata.compute_artifacts` point at code
 * compiled in DYPAI cloud. This server runs the node's `code` itself and
 * never uses them; kept after the code is edited they would point at the old
 * code, and the codec put back only the node half, which the database refuses
 * ("workflow Compute metadata/hot-path references differ").
 */
// @ts-ignore — plain JS module of the published MCP package
import { serializeEndpoint, deserializeEndpoint } from "@dypai-ai/mcp/src/tools/sync/codec.js";

/** Keys of workflow_code the codec itself writes and reads. */
const CODEC_KEYS = new Set(["nodes", "edges", "execution_config", "schema_version", "on_error"]);

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);

/** workflow_code without DYPAI Compute references (cloud-compiled code this server never runs). */
export function withoutComputeArtifacts<T extends Record<string, any> | null | undefined>(wc: T): T {
  if (!isObj(wc)) return wc;
  const out: Record<string, any> = { ...wc };
  if (Array.isArray(wc.nodes)) {
    out.nodes = wc.nodes.map((n: any) => {
      if (!isObj(n) || !isObj(n.parameters) || !("compute_artifact" in n.parameters)) return n;
      const { compute_artifact: _drop, ...parameters } = n.parameters;
      return { ...n, parameters };
    });
  }
  if (isObj(wc.metadata) && "compute_artifacts" in wc.metadata) {
    const { compute_artifacts: _drop, ...metadata } = wc.metadata;
    if (Object.keys(metadata).length) out.metadata = metadata; else delete out.metadata;
  }
  return out as T;
}

/** The top-level keys of workflow_code the codec would lose (timeout_seconds, metadata…). */
function extras(wf: Record<string, any> | null | undefined): Record<string, any> {
  if (!isObj(wf)) return {};
  return Object.fromEntries(Object.entries(wf).filter(([k, v]) => !CODEC_KEYS.has(k) && v !== undefined));
}

/** Row → { doc, extractedFiles } as the cloud `dypai_pull` writes it, plus what it drops. */
export function rowToYaml(row: Record<string, any>, mapsCtx: Record<string, any>) {
  const wc = withoutComputeArtifacts(row.workflow_code || {});
  const { doc, extractedFiles } = serializeEndpoint({ ...row, workflow_code: wc }, mapsCtx);
  const byId = new Map((Array.isArray(wc.nodes) ? wc.nodes : []).map((n: any) => [n?.id, n]));
  doc.workflow.nodes = doc.workflow.nodes.map((n: any) => {
    const variable = (byId.get(n.id) as any)?.variable;
    if (!variable || n.variable) return n;
    const { id, type, ...rest } = n;
    return { id, type, variable, ...rest };
  });
  Object.assign(doc.workflow, extras(wc));
  return { doc, extractedFiles };
}

/** YAML doc → row fields (the codec), with the keys rowToYaml added put back. */
export function yamlToRow(doc: Record<string, any>, mapsCtx: Record<string, any>) {
  const row = deserializeEndpoint(doc, mapsCtx);
  const wf = isObj(doc.workflow) ? doc.workflow : {};
  row.workflow_code = withoutComputeArtifacts({ ...row.workflow_code, ...extras(wf) });
  return row;
}
