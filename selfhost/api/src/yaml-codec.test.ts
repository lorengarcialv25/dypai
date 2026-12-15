// pull → push of an endpoint made by DYPAI cloud must give back the same row
// (api/src/yaml-codec.ts). Run: cd selfhost/api && bun test src/yaml-codec.test.ts
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import YAML from "yaml";
import { rowToYaml, withoutComputeArtifacts } from "./yaml-codec";
import { compileFolder } from "./compile";

const HASH = "a".repeat(64);
const ref = { artifactHash: HASH, sourceHash: "b".repeat(64), runtime: "deno-v1", capabilities: [], httpAllowedHosts: [], limits: { timeoutMs: 5000 } };
const longCode = `// sync step\n${"const x = 1;\n".repeat(60)}return { n: x };`;

/** A row as DYPAI cloud stores an endpoint with a code step. */
const cloudRow = () => ({
  id: "00000000-0000-0000-0000-000000000001",
  name: "sync-orders",
  method: "POST",
  description: "fixture",
  input: null,
  output: null,
  response_cardinality: null,
  allowed_roles: ["admin"],
  is_tool: false,
  tool_description: null,
  group_id: null,
  workflow_code: {
    schema_version: "2.0",
    timeout_seconds: 45,
    metadata: { compute_artifacts: { main: ref }, source: "studio", tags: ["x"] },
    nodes: [
      { id: "main", node_type: "javascript_code", variable: "main", parameters: { code: longCode, compute_artifact: ref } },
      { id: "out", node_type: "set_fields", variable: "result", is_return: true, parameters: { operation: "compose", fields: { ok: true } } },
    ],
    edges: [{ source: "main", target: "out" }],
    execution_config: { triggers: { http_api: { enabled: true, auth_mode: "jwt" }, webhook: { path: "", enabled: false }, schedule: { enabled: false } } },
  },
});

function pullInto(dir: string, row: any) {
  const { doc, extractedFiles } = rowToYaml(row, { credIdToName: {}, groupIdToName: {}, endpointIdToName: {} });
  const put = (rel: string, content: string) => { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), content); };
  put(`dypai/endpoints/${row.name}.yaml`, YAML.stringify(doc, { lineWidth: 0 }));
  for (const f of extractedFiles) put(`dypai/${f.path}`, f.content);
  return doc;
}

describe("pull → push of a cloud endpoint", () => {
  test("keeps timeout_seconds, metadata and variables; drops the Compute references", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-"));
    try {
      const doc = pullInto(dir, cloudRow());
      expect(JSON.stringify(doc)).not.toContain("compute_artifact");
      const res = await compileFolder(dir);
      expect(res.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      const wc = res.rows[0].workflow_code;
      const want = withoutComputeArtifacts(cloudRow().workflow_code);
      expect(wc.timeout_seconds).toBe(45);
      expect(wc.metadata).toEqual({ source: "studio", tags: ["x"] });
      expect(wc.nodes).toEqual(want.nodes);
      expect(wc.edges).toEqual(want.edges);
      // What the database trigger compares: both sides empty.
      expect(JSON.stringify(wc)).not.toContain("compute_artifact");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a second round trip changes nothing", async () => {
    const dir1 = mkdtempSync(join(tmpdir(), "rt-")), dir2 = mkdtempSync(join(tmpdir(), "rt-"));
    try {
      pullInto(dir1, cloudRow());
      const first = (await compileFolder(dir1)).rows[0];
      pullInto(dir2, { ...cloudRow(), workflow_code: first.workflow_code });
      const second = (await compileFolder(dir2)).rows[0];
      expect(second.workflow_code).toEqual(first.workflow_code);
    } finally { rmSync(dir1, { recursive: true, force: true }); rmSync(dir2, { recursive: true, force: true }); }
  });

  test("a YAML written by the cloud's own pull (node half of the Compute reference only) compiles clean", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-"));
    try {
      mkdirSync(join(dir, "dypai/endpoints"), { recursive: true });
      writeFileSync(join(dir, "dypai/endpoints/a.yaml"), YAML.stringify({
        name: "a", method: "POST", trigger: { http_api: { auth_mode: "jwt" } },
        workflow: { nodes: [{ id: "main", type: "javascript_code", return: true, code: "return 1;", compute_artifact: ref }] },
      }));
      const res = await compileFolder(dir);
      expect(res.ok).toBe(true);
      expect(res.rows[0].workflow_code.nodes[0].parameters.compute_artifact).toBeUndefined();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
