import { describe, expect, it } from "bun:test";
import { WorkflowContext } from "../context";
import { GraphScheduler } from "../graphScheduler";

// Regression test for the fan-in / diamond bug: a convergence node downstream of
// an if/branch used to keep inDegree>0 (the not-taken branch never resolved its
// edge) and was silently never executed. It must now run via its taken path.
function diamond(condition: string) {
  return {
    nodes: [
      { id: "cond", node_type: "logic", parameters: { operation: "if", mode: "expression", condition } },
      { id: "a", node_type: "set_fields", parameters: { operation: "compose", fields: { branch: "true" } } },
      { id: "b", node_type: "set_fields", parameters: { operation: "compose", fields: { branch: "false" } } },
      { id: "merge", node_type: "set_fields", parameters: { operation: "compose", fields: { merged: "yes" } } },
    ],
    edges: [
      { source: "cond", target: "a", source_handle: "true" },
      { source: "cond", target: "b", source_handle: "false" },
      { source: "a", target: "merge" },
      { source: "b", target: "merge" },
    ],
  };
}

const newCtx = () => new WorkflowContext({}, { id: "u1", role: "authenticated" }, {});

describe("GraphScheduler — fan-in after branch (diamond)", () => {
  it("runs the convergence node when the TRUE branch is taken", async () => {
    const ctx = newCtx();
    await new GraphScheduler(diamond("1 === 1"), ctx).run();

    expect(ctx.nodesResults.a).toBeDefined();      // taken branch ran
    expect(ctx.nodesResults.b).toBeUndefined();    // not-taken branch skipped
    expect(ctx.nodesResults.merge).toBeDefined();  // convergence ran (the fix)
  });

  it("runs the convergence node when the FALSE branch is taken", async () => {
    const ctx = newCtx();
    await new GraphScheduler(diamond("1 === 2"), ctx).run();

    expect(ctx.nodesResults.b).toBeDefined();      // taken branch ran
    expect(ctx.nodesResults.a).toBeUndefined();    // not-taken branch skipped
    expect(ctx.nodesResults.merge).toBeDefined();  // convergence ran (the fix)
  });

  it("does not run nodes reachable only through the not-taken branch", async () => {
    const ctx = newCtx();
    const graph = diamond("1 === 1");
    // Extra node hanging off the false branch only — must stay skipped.
    graph.nodes.push({ id: "b_only", node_type: "set_fields", parameters: { operation: "compose", fields: { x: "1" } } });
    graph.edges.push({ source: "b", target: "b_only" });
    await new GraphScheduler(graph, ctx).run();

    expect(ctx.nodesResults.b_only).toBeUndefined();
    expect(ctx.nodesResults.merge).toBeDefined();
  });
});
