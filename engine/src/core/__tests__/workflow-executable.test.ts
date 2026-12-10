import { describe, expect, it } from "bun:test";
import { createBookingWorkflowIR } from "@dypai-ai/workflow-core";
import {
  enrichEndpointWithExecutable,
  ensureEndpointExecutable,
  getEndpointExecutableWorkflow,
  hashWorkflow,
  resolveEndpointExecutable,
} from "../workflow-executable";

const legacyWorkflow = {
  schema_version: "2.0",
  nodes: [{ id: "legacy-node" }],
  edges: [],
};

describe("workflow-executable", () => {
  it("never feeds versioned query IR to an adapter that could drop its ABI", () => {
    const workflow = { ...createBookingWorkflowIR, steps: [{ id: "q", node: "dypai.db", operation: "query", version: 1, config: { sql: "SELECT 1", outputCardinality: "single", resultContractVersion: 2 } }] } as any;
    expect(() => resolveEndpointExecutable({ workflow })).toThrow("DB_RESULT_CONTRACT_REQUIRES_COMPILED_WORKFLOW");
    const compiled = { ...legacyWorkflow, nodes: [{ id: "q", node_type: "dypai_database", parameters: { operation: "query", output_cardinality: "single", result_contract_version: 2 } }] };
    expect(resolveEndpointExecutable({ workflow, workflow_code: compiled }).workflow).toEqual(compiled);
  });
  it("carries the IR's expectations into the executable even through a stale adapter (DYP-266)", () => {
    const expectations = {
      version: 1,
      rules: [{ id: "never", message: "always false", source: "() => false", predicate: { op: "literal", value: false } }],
    };
    const workflow = { ...createBookingWorkflowIR, expectations } as typeof createBookingWorkflowIR;

    const result = resolveEndpointExecutable({ workflow });

    expect(result.source).toBe("canonical");
    expect(result.adapter_ok).toBe(true);
    expect((result.workflow as { expectations?: unknown }).expectations).toEqual(expectations);
    expect(getEndpointExecutableWorkflow({ workflow }).expectations).toEqual(expectations);

    const plain = resolveEndpointExecutable({ workflow: createBookingWorkflowIR });
    expect("expectations" in plain.workflow).toBe(false);
  });

  it("uses legacy workflow_code when workflow is absent", () => {
    const result = resolveEndpointExecutable({ workflow_code: legacyWorkflow });
    expect(result.source).toBe("legacy");
    expect(result.workflow_hash).toBeNull();
    expect(result.workflow).toEqual(legacyWorkflow);
  });

  it("uses precompiled workflow_code when compiled hash matches workflow IR", () => {
    const workflow = createBookingWorkflowIR;
    const workflowHash = hashWorkflow(workflow);
    const precompiled = {
      schema_version: "2.0",
      nodes: [{ id: "precompiled-node" }],
      edges: [],
      metadata: { compiled_from_workflow_hash: workflowHash },
    };

    const result = resolveEndpointExecutable({
      workflow,
      workflow_code: precompiled,
    });

    expect(result.source).toBe("legacy");
    expect(result.adapter_ok).toBe(true);
    expect(result.workflow).toEqual(precompiled);
  });

  it("keeps stored workflow_code when stored workflow_code hash is stale", () => {
    const workflow = createBookingWorkflowIR;
    const stale = {
      schema_version: "2.0",
      nodes: [{ id: "stale-node" }],
      edges: [],
      metadata: { compiled_from_workflow_hash: "deadbeef" },
    };

    const result = resolveEndpointExecutable({
      workflow,
      workflow_code: stale,
    });

    expect(result.source).toBe("legacy");
    expect(result.adapter_ok).toBe(true);
    expect(result.workflow).toEqual(stale);
  });

  it("compiles valid workflow to executable workflow_code", () => {
    const result = resolveEndpointExecutable({ workflow: createBookingWorkflowIR });
    expect(result.source).toBe("canonical");
    expect(result.adapter_ok).toBe(true);
    expect(result.workflow_hash).toBe(hashWorkflow(createBookingWorkflowIR));
    expect(result.workflow.nodes?.length).toBeGreaterThan(0);
  });

  it("uses workflow_code even when stored workflow IR is invalid", () => {
    const invalidWorkflow = { version: "workflow-ir.v1", name: "bad name!!!" };
    const result = resolveEndpointExecutable({
      workflow: invalidWorkflow,
      workflow_code: legacyWorkflow,
    });
    expect(result.source).toBe("legacy");
    expect(result.adapter_ok).toBe(true);
    expect(result.workflow).toEqual(legacyWorkflow);
    expect(result.diagnostics).toEqual([]);
  });

  it("reuses cached executable metadata when workflow hash matches", () => {
    const enriched = enrichEndpointWithExecutable({ workflow: createBookingWorkflowIR });
    const cached = ensureEndpointExecutable({
      workflow: createBookingWorkflowIR,
      __executable_cache_key: enriched.__executable_cache_key,
      __executable_workflow: enriched.__executable_workflow,
      __executable_source: "canonical",
      __executable_workflow_hash: enriched.__executable_workflow_hash,
    });
    expect(cached).toBe(cached);
    expect(getEndpointExecutableWorkflow(cached)).toEqual(enriched.__executable_workflow);
  });

  it("refreshes cached executable when workflow_code changes with the same workflow IR", () => {
    const first = enrichEndpointWithExecutable({
      workflow: createBookingWorkflowIR,
      workflow_code: {
        schema_version: "2.0",
        nodes: [{ id: "first-code" }],
        edges: [],
      },
    });
    const secondCode = {
      schema_version: "2.0",
      nodes: [{ id: "second-code" }],
      edges: [],
    };
    const second = ensureEndpointExecutable({
      ...first,
      workflow_code: secondCode,
    });

    expect(second.__executable_workflow).toEqual(secondCode);
    expect(second.__executable_workflow).not.toEqual(first.__executable_workflow);
  });

  it("recompiles when workflow hash changes and no workflow_code exists", () => {
    const first = enrichEndpointWithExecutable({ workflow: createBookingWorkflowIR });
    const changedWorkflow = {
      ...createBookingWorkflowIR,
      description: "changed",
    };
    const second = ensureEndpointExecutable({
      ...first,
      workflow: changedWorkflow,
    });
    expect(second.__executable_workflow_hash).toBe(hashWorkflow(changedWorkflow));
    expect(second.__executable_workflow_hash).not.toBe(first.__executable_workflow_hash);
  });
});
