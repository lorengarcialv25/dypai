/**
 * Tests for core/draft-overlay.ts — Layer 2 ENVIRONMENTS_PLAN.md.
 */

import { describe, it, expect } from "bun:test";
import { materializeDraftAsEndpoint } from "../draft-overlay";

const baseDraft = {
  id: "draft-uuid-1",
  resource_type: "endpoint",
  resource_id: null as string | null,
  resource_name: "create-order",
  payload: {
    name: "create-order",
    method: "POST",
    description: "Creates a new order",
    workflow_code: { nodes: [{ id: "n1" }] },
    input: { type: "object", required: ["product_id"] },
    output: { type: "object" },
    allowed_roles: ["authenticated"],
    execution_config: {
      triggers: { http_api: { auth_mode: "jwt" } },
    },
    is_active: true,
    is_tool: false,
    tool_description: null,
    group_id: null,
  },
  pending_deletion: false,
  base_version_id: null,
  created_by: "user-1",
  created_at: "2026-04-19T00:00:00Z",
  updated_at: "2026-04-19T01:00:00Z",
};

describe("materializeDraftAsEndpoint", () => {
  it("returns a shape execution.ts can consume (create draft, no live row)", () => {
    const ep = materializeDraftAsEndpoint(baseDraft);

    expect(ep.id).toBe(`draft:${baseDraft.id}`);
    expect(ep.name).toBe("create-order");
    expect(ep.method).toBe("POST");
    expect(ep.workflow_code).toEqual({ nodes: [{ id: "n1" }] });
    expect(ep.execution_config.triggers.http_api.auth_mode).toBe("jwt");
    expect(ep.is_active).toBe(true);
    expect(ep.is_tool).toBe(false);
    expect(ep.allowed_roles).toEqual(["authenticated"]);
    expect(ep.__draft__).toBe(true);
    expect(ep.__draft_id__).toBe(baseDraft.id);
    expect(ep.__draft_action__).toBe("create");
  });

  it("uses live UUID when the draft is an update (preserves cross-references)", () => {
    const live = {
      id: "live-endpoint-uuid",
      name: "create-order",
      created_at: "2025-01-01T00:00:00Z",
      created_by: "user-original",
      method: "GET",
      workflow_code: { nodes: [] },
    };
    const draft = { ...baseDraft, resource_id: "live-endpoint-uuid" };

    const ep = materializeDraftAsEndpoint(draft, live);

    expect(ep.id).toBe("live-endpoint-uuid");
    expect(ep.method).toBe("POST");
    expect(ep.created_at).toBe(live.created_at);
    expect(ep.created_by).toBe(live.created_by);
    expect(ep.__draft_action__).toBe("update");
  });

  it("parses payload when stored as a JSON string (postgres.js edge case)", () => {
    const draft = { ...baseDraft, payload: JSON.stringify(baseDraft.payload) };
    const ep = materializeDraftAsEndpoint(draft);
    expect(ep.method).toBe("POST");
    expect(ep.workflow_code).toEqual({ nodes: [{ id: "n1" }] });
  });

  it("merges workflow fields from draft payload", () => {
    const draft = {
      ...baseDraft,
      payload: {
        ...baseDraft.payload,
        workflow: { version: "workflow-ir.v1", name: "create-order" },
        workflow_source: { kind: "flow-ts", file: "dypai/flows/create-order.flow.ts" },
        workflow_registry_versions: { "dypai.db": "1" },
      },
    };
    const ep = materializeDraftAsEndpoint(draft);
    expect(ep.workflow?.name).toBe("create-order");
    expect(ep.workflow_source?.file).toContain("create-order.flow.ts");
    expect(ep.workflow_registry_versions).toEqual({ "dypai.db": "1" });
  });

  it("falls back to safe defaults when payload is empty/missing", () => {
    const draft = {
      ...baseDraft,
      payload: { name: "minimal" },
      resource_name: "minimal",
    };
    const ep = materializeDraftAsEndpoint(draft);
    expect(ep.name).toBe("minimal");
    expect(ep.method).toBe("GET");
    expect(ep.is_active).toBe(true);
    expect(ep.is_tool).toBe(false);
    expect(ep.allowed_roles).toEqual([]);
    expect(ep.execution_config).toEqual({});
    expect(ep.workflow_registry_versions).toEqual({});
  });
});
