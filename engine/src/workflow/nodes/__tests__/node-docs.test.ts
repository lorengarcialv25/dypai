import { describe, it, expect } from "bun:test";
import { NODE_DOCS } from "../node-docs";
import { NODE_REGISTRY } from "../registry";
import { generateCatalog } from "../metadata";

describe("Node Documentation Catalog", () => {
  it("publishes documentation and agent guidance for every visible catalog node", async () => {
    const catalog = generateCatalog(await (await import("../registry")).getAllResolvedNodes());
    const actions = catalog.flatMap((category: any) =>
      category.providers.flatMap((provider: any) => provider.actions),
    );

    expect(actions.length).toBeGreaterThan(20);
    for (const action of actions) {
      expect(action.documentation?.summary, `${action.node_type} has no summary`).toBeTruthy();
      expect(action.documentation?.when_to_use?.length, `${action.node_type} has no use cases`).toBeGreaterThanOrEqual(2);
      expect(action.documentation?.example?.description, `${action.node_type} has no example`).toBeTruthy();
      expect(action.documentation?.tips?.length, `${action.node_type} has no tips`).toBeGreaterThanOrEqual(1);
      expect(action.agent_hints?.runtime_shape, `${action.node_type} has no runtime shape`).toBeTruthy();
      expect(action.agent_hints?.placeholder_patterns?.length, `${action.node_type} has no placeholder guidance`).toBeGreaterThanOrEqual(1);
      expect(action.agent_hints?.copy_examples?.length, `${action.node_type} has no copy examples`).toBeGreaterThanOrEqual(1);
      expect(action.agent_hints?.avoid?.length, `${action.node_type} has no avoid guidance`).toBeGreaterThanOrEqual(1);
    }
  });

  it("every doc entry has required fields", () => {
    for (const [nodeType, doc] of Object.entries(NODE_DOCS)) {
      expect(doc.summary).toBeTruthy();
      expect(doc.summary.length).toBeGreaterThan(10);
      expect(doc.when_to_use.length).toBeGreaterThanOrEqual(2);
      expect(doc.output).toBeTruthy();
      if (doc.tips) {
        expect(doc.tips.length).toBeGreaterThanOrEqual(1);
      }
    }
  });

  it("doc keys match valid node types", () => {
    const registeredTypes = new Set(NODE_REGISTRY.keys());
    for (const nodeType of Object.keys(NODE_DOCS)) {
      expect(registeredTypes.has(nodeType)).toBe(true);
    }
  });

  it("related nodes reference valid node types", () => {
    const registeredTypes = new Set(NODE_REGISTRY.keys());
    for (const [nodeType, doc] of Object.entries(NODE_DOCS)) {
      if (doc.related) {
        for (const rel of doc.related) {
          expect(registeredTypes.has(rel)).toBe(true);
        }
      }
    }
  });

  it("generateCatalog includes documentation in actions", async () => {
    // Use logic node (visible in catalog; webhook_trigger is hidden in V1)
    const { LogicNode } = await import("../logic");
    const mockRegistry = new Map([["logic", LogicNode]]);

    const catalog = generateCatalog(mockRegistry);
    expect(catalog.length).toBeGreaterThan(0);

    const logicCategory = catalog.find((c: any) => c.name === "Logic");
    expect(logicCategory).toBeDefined();

    const provider = logicCategory!.providers[0];
    const action = provider.actions[0];

    expect(action.documentation).toBeDefined();
    expect(action.documentation.summary).toContain("conditional");
    expect(action.documentation.when_to_use).toBeArray();
    expect(action.documentation.tips).toBeArray();
    expect(action.documentation.related).toContain("filter");
  });
});
