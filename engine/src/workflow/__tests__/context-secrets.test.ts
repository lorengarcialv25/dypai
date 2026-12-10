import { describe, expect, it } from "bun:test";
import { WorkflowContext } from "../context";

describe("WorkflowContext — project secrets in ${ } expressions", () => {
  it("resolves ${secrets.X} to the project secret value (exact placeholder)", () => {
    const context = new WorkflowContext({}, { id: "u1" });
    context.projectSecrets = { API_KEY: "sk-123" };

    expect(context.resolvePlaceholders("${secrets.API_KEY}")).toBe("sk-123");
  });

  it("interpolates secrets inside a larger string (e.g. an auth header)", () => {
    const context = new WorkflowContext({}, { id: "u1" });
    context.projectSecrets = { API_KEY: "sk-123" };

    expect(context.resolvePlaceholders("Bearer ${secrets.API_KEY}")).toBe("Bearer sk-123");
  });

  it("returns undefined for a secret that is not set", () => {
    const context = new WorkflowContext({}, { id: "u1" });
    context.projectSecrets = { API_KEY: "sk-123" };

    expect(context.resolvePlaceholders("${secrets.NOPE}")).toBeUndefined();
  });

  it("defaults to an empty secrets map (no crash when none loaded)", () => {
    const context = new WorkflowContext({}, { id: "u1" });
    // projectSecrets defaults to {} — referencing a missing key is undefined, not an error.
    expect(context.resolvePlaceholders("${secrets.ANY}")).toBeUndefined();
  });

  // ── Regresión backward-compat ──────────────────────────────────────────
  // Un flow antiguo con un NODO llamado `secrets` debe seguir resolviendo a ese
  // nodo, NO al mapa de secretos inyectado. Las variables de nodo tienen precedencia.
  it("gives an existing node variable named `secrets` precedence over the injected map", () => {
    const context = new WorkflowContext({}, { id: "u1" });
    context.projectSecrets = { value: "from-secrets-map" };
    context.addStepResult("node_1", { value: "from-node" }, "secrets", { cardinality: "single" });

    expect(context.resolvePlaceholders("${secrets.value}")).toBe("from-node");
  });
});
