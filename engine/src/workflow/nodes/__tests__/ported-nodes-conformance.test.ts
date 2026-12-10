import { describe, it, expect, beforeAll } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NODE_REGISTRY, resolveNode, getAllResolvedNodes } from "../registry";
import { CREDENTIAL_REGISTRY } from "../credentials";
import { resolveNodeOutputSchema } from "../outputSchemas";
import { generateCatalog } from "../metadata";
import type { DypaiNodeDefinition, DypaiParameter } from "../types";

/**
 * Conformance suite for the 25 integrations ported from n8n
 * (branch feat/integraciones-n8n-tier-1-2).
 *
 * The per-node behaviour tests (clickup.test.ts, business-group.test.ts, …)
 * check that each operation hits the right endpoint with the right body.
 * This file checks the other half: that every ported node honours the same
 * engine contract the mature nodes do, so a node cannot be half-wired and
 * still look healthy in the catalog.
 *
 * It is table-driven on purpose: `bun test ported-nodes-conformance` prints
 * one describe block per node, so a failure names the node that broke.
 *
 * Two kinds of assertion live here:
 *  - runtime  — the loaded node definition (registry, params, schemas, hooks)
 *  - source   — a static read of index.ts, used only where a runtime check
 *               would need real credentials or a live connection (operation
 *               dispatch, unknown-operation handling)
 */

interface PortedNode {
  /** registry key, must equal definition.type */
  type: string;
  /** directory under src/workflow/nodes/ */
  dir: string;
}

const PORTED_NODES: PortedNode[] = [
  { type: "baserow", dir: "baserow" },
  { type: "clickup", dir: "clickup" },
  { type: "google_bigquery", dir: "google-bigquery" },
  { type: "google_calendar", dir: "google-calendar" },
  { type: "google_chat", dir: "google-chat" },
  { type: "google_docs", dir: "google-docs" },
  { type: "jira", dir: "jira" },
  { type: "linkedin", dir: "linkedin" },
  { type: "microsoft_excel", dir: "microsoft-excel" },
  { type: "microsoft_onedrive", dir: "microsoft-onedrive" },
  { type: "microsoft_outlook", dir: "microsoft-outlook" },
  { type: "microsoft_sharepoint", dir: "microsoft-sharepoint" },
  { type: "microsoft_sql", dir: "microsoft-sql" },
  { type: "microsoft_teams", dir: "microsoft-teams" },
  { type: "monday", dir: "monday" },
  { type: "mongodb", dir: "mongodb" },
  { type: "mysql", dir: "mysql" },
  { type: "nocodb", dir: "nocodb" },
  { type: "odoo", dir: "odoo" },
  { type: "pipedrive", dir: "pipedrive" },
  { type: "redis", dir: "redis" },
  { type: "salesforce", dir: "salesforce" },
  { type: "supabase", dir: "supabase" },
  { type: "wordpress", dir: "wordpress" },
  { type: "youtube", dir: "youtube" },
];

const NODES_DIR = join(import.meta.dir, "..");
const readSource = (dir: string) => readFileSync(join(NODES_DIR, dir, "index.ts"), "utf8");

const SEMVER = /^\d+\.\d+\.\d+$/;

/** Categories already in use by the mature nodes. A typo here silently drops the node into a stray catalog group. */
const KNOWN_CATEGORIES = new Set([
  "AI",
  "Business",
  "Communication",
  "Core",
  "Data",
  "Database",
  "Developer Tools",
  "Files",
  "General",
  "Marketing",
  "Payments",
  "Productivity",
  "Triggers",
]);

/** Values planted in the input of getSafeLogContext; none may reach the log payload. */
const SECRET_VALUES = {
  token: "SECRET_TOKEN_VALUE",
  access_token: "SECRET_ACCESS_TOKEN_VALUE",
  api_key: "SECRET_API_KEY_VALUE",
  apiKey: "SECRET_APIKEY_VALUE",
  password: "SECRET_PASSWORD_VALUE",
  secret: "SECRET_SECRET_VALUE",
  private_key: "SECRET_PRIVATE_KEY_VALUE",
  service_account_json: "SECRET_SERVICE_ACCOUNT_VALUE",
  connection_string: "SECRET_CONNECTION_STRING_VALUE",
  authorization: "SECRET_AUTHORIZATION_VALUE",
};

/** Option values of every parameter carrying `name`, unioned (nodes may declare one `operation` param per resource). */
function optionValues(params: DypaiParameter[], name: string): Set<string> {
  const values = new Set<string>();
  for (const p of params) {
    if (p.name !== name) continue;
    for (const opt of p.options ?? []) values.add(String(opt.value));
  }
  return values;
}

/** `case "x":` labels found in the source. Only meaningful when the file has a single switch. */
function sourceCaseLabels(source: string): string[] {
  return [...source.matchAll(/case\s+"([^"]+)"\s*:/g)].map((m) => m[1]!);
}

/**
 * Operations the source actually handles: switch cases plus the
 * `if (operation === "x")` short-circuits some nodes run before the switch
 * (mongodb handles list_collections there, since it needs no collection).
 */
function implementedOperations(source: string): Set<string> {
  const ops = new Set(sourceCaseLabels(source));
  for (const m of source.matchAll(/operation\s*===\s*"([^"]+)"/g)) ops.add(m[1]!);
  for (const m of source.matchAll(/"([^"]+)"\s*===\s*operation/g)) ops.add(m[1]!);
  return ops;
}

function switchCount(source: string): number {
  return [...source.matchAll(/switch\s*\(/g)].length;
}

// ─────────────────────────────────────────────────────────────────
// Load every ported node once. resolveNode uses dynamic imports, so
// a broken export surfaces here rather than inside a random assertion.
// ─────────────────────────────────────────────────────────────────

const loaded = new Map<string, DypaiNodeDefinition>();
const sources = new Map<string, string>();

beforeAll(async () => {
  for (const n of PORTED_NODES) {
    const def = await resolveNode(n.type);
    if (def) loaded.set(n.type, def);
    sources.set(n.type, readSource(n.dir));
  }
});

describe("ported nodes — registry coverage", () => {
  it("registers all 25 ported types", () => {
    const missing = PORTED_NODES.filter((n) => !NODE_REGISTRY.has(n.type)).map((n) => n.type);
    expect(missing).toEqual([]);
  });

  it("resolves every ported type to a definition whose `type` matches its registry key", () => {
    const broken = PORTED_NODES.filter((n) => loaded.get(n.type)?.type !== n.type).map((n) => n.type);
    expect(broken).toEqual([]);
  });
});

for (const node of PORTED_NODES) {
  describe(`ported node: ${node.type}`, () => {
    const def = () => {
      const d = loaded.get(node.type);
      if (!d) throw new Error(`${node.type} did not resolve from the registry`);
      return d;
    };
    const src = () => sources.get(node.type)!;

    // ── Catalog identity ──────────────────────────────────────────

    it("declares the identity the catalog renders", () => {
      const d = def();
      expect(d.displayName?.trim()).toBeTruthy();
      expect(d.description?.trim().length).toBeGreaterThan(10);
      expect(d.version).toMatch(SEMVER);
      expect(KNOWN_CATEGORIES.has(d.category)).toBe(true);
      expect(d.icon || d.logo_url).toBeTruthy();
    });

    // ── Credentials ───────────────────────────────────────────────

    it("requires a credential type that exists in CREDENTIAL_REGISTRY", () => {
      const d = def();
      expect(d.credentials?.type).toBeTruthy();
      const names = new Set(CREDENTIAL_REGISTRY.map((c) => c.name));
      expect(names.has(d.credentials!.type)).toBe(true);
    });

    // ── Parameters ────────────────────────────────────────────────

    it("declares well-formed parameters", () => {
      for (const p of def().parameters) {
        expect(p.name, `parameter without name in ${node.type}`).toBeTruthy();
        expect(p.displayName, `${node.type}.${p.name} has no displayName`).toBeTruthy();
        expect(p.type, `${node.type}.${p.name} has no type`).toBeTruthy();
      }
    });

    it("disambiguates repeated parameter names with displayOptions", () => {
      // Several nodes declare one `operation` param per resource. That is fine
      // as long as each copy is gated; two ungated copies of a name means the
      // form renders the same field twice and the second silently wins.
      const byName = new Map<string, DypaiParameter[]>();
      for (const p of def().parameters) {
        byName.set(p.name, [...(byName.get(p.name) ?? []), p]);
      }
      for (const [name, dupes] of byName) {
        if (dupes.length === 1) continue;
        const ungated = dupes.filter((p) => !p.displayOptions?.show && !p.displayOptions?.hide);
        expect(ungated.length, `${node.type}.${name} is declared ${dupes.length}× with ${ungated.length} ungated copies`).toBeLessThanOrEqual(1);
      }
    });

    it("gives every options parameter unique values and a default that exists", () => {
      for (const p of def().parameters) {
        if (p.type !== "options") continue;
        const values = (p.options ?? []).map((o) => String(o.value));
        expect(values.length, `${node.type}.${p.name} is an options param with no options`).toBeGreaterThan(0);
        expect(new Set(values).size, `${node.type}.${p.name} has duplicate option values`).toBe(values.length);
        if (p.default !== undefined && p.default !== null && p.default !== "") {
          expect(values, `${node.type}.${p.name} defaults to a value not in its options`).toContain(String(p.default));
        }
      }
    });

    it("references only real parameters and real option values in displayOptions", () => {
      // A typo in a displayOptions key or value hides the field forever: the
      // form never shows it, run() reads undefined, and nothing errors.
      const params = def().parameters;
      const names = new Set(params.map((p) => p.name));
      const valuesByName = new Map<string, Set<string>>();
      for (const p of params) {
        if (p.type !== "options") continue;
        const set = valuesByName.get(p.name) ?? new Set<string>();
        for (const o of p.options ?? []) set.add(String(o.value));
        valuesByName.set(p.name, set);
      }

      for (const p of params) {
        for (const clause of [p.displayOptions?.show, p.displayOptions?.hide]) {
          for (const [key, expected] of Object.entries(clause ?? {})) {
            expect(names.has(key), `${node.type}.${p.name} is gated on unknown parameter "${key}"`).toBe(true);
            const declared = valuesByName.get(key);
            if (!declared) continue; // gated on a non-options param (boolean, string): nothing to cross-check
            for (const value of expected as any[]) {
              expect(
                declared.has(String(value)),
                `${node.type}.${p.name} is gated on ${key}="${value}", which is not one of that parameter's options`,
              ).toBe(true);
            }
          }
        }
      }
    });

    // ── Operation dispatch (static: run() needs live credentials) ──

    it("implements every operation it offers", () => {
      const declared = optionValues(def().parameters, "operation");
      expect(declared.size, `${node.type} declares no operations`).toBeGreaterThan(0);

      const implemented = implementedOperations(src());
      const unimplemented = [...declared].filter((op) => !implemented.has(op));
      expect(unimplemented, `${node.type} offers operations with no case in run()`).toEqual([]);
    });

    it("offers every operation it implements", () => {
      // Reverse direction: a case with no option is dead code the UI cannot
      // reach. Only safe to assert when the file has a single switch, so a
      // nested switch on something else cannot pollute the labels.
      if (switchCount(src()) !== 1) return;

      const declared = optionValues(def().parameters, "operation");
      const unreachable = sourceCaseLabels(src()).filter((c) => !declared.has(c));
      expect(unreachable, `${node.type} implements operations that no options parameter exposes`).toEqual([]);
    });

    it("rejects an unknown operation instead of returning undefined", () => {
      const source = src();
      expect(source).toMatch(/switch\s*\(\s*operation\s*\)/);
      // The default arm must throw; falling through returns undefined and the
      // workflow continues with an empty result.
      expect(source).toMatch(/default:\s*\n?\s*throw new Error\(`?Unknown operation/);
    });

    // ── Schemas ───────────────────────────────────────────────────

    it("resolves a non-empty output_schema", () => {
      const d = def();
      const schema: any = resolveNodeOutputSchema(node.type, d.output_schema as any);
      expect(schema, `${node.type} has no output_schema (neither declared nor in NODE_OUTPUT_SCHEMAS)`).toBeDefined();
      expect(["object", "array"]).toContain(schema.type);
      if (schema.type === "object") {
        expect(Object.keys(schema.properties ?? {}).length, `${node.type} output_schema has no properties`).toBeGreaterThan(0);
      } else {
        expect(schema.items, `${node.type} array output_schema has no items`).toBeDefined();
      }
    });

    // ── Observability hooks ───────────────────────────────────────

    it("exposes a safe log context that leaks no secret", () => {
      const d = def();
      expect(d.getSafeLogContext, `${node.type} declares no getSafeLogContext`).toBeDefined();

      const input: Record<string, any> = { operation: "__probe__", ...SECRET_VALUES };
      // Also plant a secret in every declared string parameter, so a node that
      // echoes an arbitrary field is caught too.
      for (const p of d.parameters) {
        if (p.type === "string" && !(p.name in input)) input[p.name] = `PARAM_${p.name}_VALUE`;
      }

      const logged = d.getSafeLogContext!({
        step: { id: "n1", type: node.type } as any,
        input,
        context: {} as any,
        result: { ok: true },
      });

      const serialized = JSON.stringify(logged ?? {});
      for (const [field, value] of Object.entries(SECRET_VALUES)) {
        expect(serialized.includes(value), `${node.type} leaks "${field}" into its log context`).toBe(false);
      }
    });

    it("normalizes errors into a non-empty message", () => {
      const d = def();
      expect(d.normalizeError, `${node.type} declares no normalizeError`).toBeDefined();

      for (const raw of ["401 Unauthorized", "403 Forbidden", "404 Not Found", "429 Too Many Requests", "boom"]) {
        const message = d.normalizeError!({
          error: new Error(raw),
          step: { id: "n1", type: node.type } as any,
          input: { operation: "__probe__" },
          context: {} as any,
        });
        expect(typeof message).toBe("string");
        expect(message.trim().length, `${node.type}.normalizeError returned an empty message for "${raw}"`).toBeGreaterThan(0);
      }
    });

    it("does not put a credential value in a normalized error message", () => {
      const d = def();
      const message = d.normalizeError!({
        error: new Error("request failed"),
        step: { id: "n1", type: node.type } as any,
        input: { operation: "__probe__", ...SECRET_VALUES },
        context: {} as any,
      });
      for (const value of Object.values(SECRET_VALUES)) {
        expect(message.includes(value), `${node.type}.normalizeError echoes a secret`).toBe(false);
      }
    });
  });
}

// ─────────────────────────────────────────────────────────────────
// Catalog integration: what the frontend and the MCP validator see.
// ─────────────────────────────────────────────────────────────────

describe("ported nodes — catalog integration", () => {
  let actions: Map<string, any>;

  beforeAll(async () => {
    const registry = await getAllResolvedNodes();
    const catalog = generateCatalog(registry);
    actions = new Map<string, any>();
    for (const category of catalog ?? []) {
      for (const provider of category.providers ?? []) {
        for (const action of provider.actions ?? []) {
          if (action?.node_type) actions.set(action.node_type, action);
        }
      }
    }
  });

  it("publishes every ported node in the catalog", () => {
    const missing = PORTED_NODES.filter((n) => !actions.has(n.type)).map((n) => n.type);
    expect(missing).toEqual([]);
  });

  it("derives a non-empty input_schema for every ported node", () => {
    const broken: string[] = [];
    for (const n of PORTED_NODES) {
      const schema = actions.get(n.type)?.input_schema;
      if (schema?.type !== "object" || Object.keys(schema.properties ?? {}).length === 0) broken.push(n.type);
    }
    expect(broken).toEqual([]);
  });

  it("carries the operation enum into the catalog input_schema", () => {
    // The MCP validator relies on this enum to reject a workflow that names a
    // non-existent operation before it ever runs.
    const broken: string[] = [];
    for (const n of PORTED_NODES) {
      const operation = actions.get(n.type)?.input_schema?.properties?.operation;
      if (!Array.isArray(operation?.enum) || operation.enum.length === 0) broken.push(n.type);
    }
    expect(broken).toEqual([]);
  });

  it("carries a non-empty output_schema into the catalog", () => {
    const broken: string[] = [];
    for (const n of PORTED_NODES) {
      const schema = actions.get(n.type)?.output_schema;
      if (!schema) broken.push(n.type);
    }
    expect(broken).toEqual([]);
  });

  it("publishes documentation and agent hints for every ported node", () => {
    const broken: string[] = [];
    for (const n of PORTED_NODES) {
      const action = actions.get(n.type);
      if (!action?.documentation?.example?.description) broken.push(`${n.type}:documentation`);
      if (!action?.agent_hints?.copy_examples?.length) broken.push(`${n.type}:agent_hints`);
    }
    expect(broken).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────
// Canary + report. Guards against the suite going vacuous (a refactor
// that renames `operation` would make every cross-check trivially pass)
// and prints the per-node coverage table.
// ─────────────────────────────────────────────────────────────────

describe("ported nodes — coverage report", () => {
  it("exercises a real number of operations across the 25 nodes", () => {
    const rows: Array<{ node: string; operations: number; parameters: number }> = [];
    let total = 0;

    for (const n of PORTED_NODES) {
      const d = loaded.get(n.type)!;
      const operations = optionValues(d.parameters, "operation").size;
      total += operations;
      rows.push({ node: n.type, operations, parameters: d.parameters.length });
    }

    console.table(rows);
    console.log(`ported nodes: ${PORTED_NODES.length} · operations under contract: ${total}`);

    // Every node must expose at least a couple of operations, and the suite as
    // a whole must be checking well over a hundred — if these collapse, the
    // cross-checks above stopped finding anything to compare.
    expect(rows.filter((r) => r.operations < 2)).toEqual([]);
    expect(total).toBeGreaterThan(150);
  });
});
