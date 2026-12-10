import { describe, expect, it } from "bun:test";
import { validateWorkflowCode } from "../workflowValidator";

function workflowWithAuthMode(auth_mode: string) {
  return {
    nodes: [
      {
        id: "handler",
        node_type: "javascript_code",
        parameters: {
          code: "function main(data) { return { ok: true, data }; }",
          input_data: {},
          timeout_ms: 5000,
          env_vars: [],
        },
        return: true,
      },
    ],
    edges: [],
    execution_config: {
      triggers: {
        http_api: {
          enabled: true,
          auth_mode,
        },
      },
    },
  };
}

describe("workflow validator node placeholders", () => {
  it("does not parse JavaScript template literals inside raw code parameters", async () => {
    const result = await validateWorkflowCode({
      nodes: [
        {
          id: "solve",
          node_type: "javascript_code",
          parameters: {
            code: "function main() { const leaving = 'x'; return `${leaving}`; }",
            input_data: {
              requested: "${input.requested}",
            },
            timeout_ms: 5000,
            env_vars: [],
          },
          return: true,
        },
      ],
      edges: [],
      execution_config: {
        triggers: {
          http_api: {
            enabled: true,
            auth_mode: "jwt",
          },
        },
      },
    });

    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it("accepts bracket-indexed nodes.* references when the base node exists", async () => {
    const result = await validateWorkflowCode({
      nodes: [
        {
          id: "create_payment",
          node_type: "javascript_code",
          parameters: {
            code: "function main() { return { id: 'pay_1' }; }",
            input_data: {},
            timeout_ms: 5000,
            env_vars: [],
          },
        },
        {
          id: "respond",
          node_type: "javascript_code",
          parameters: {
            code: "function main() { return { ok: true }; }",
            input_data: {
              payment_id: "${nodes.create_payment[0].id}",
            },
            timeout_ms: 5000,
            env_vars: [],
          },
          return: true,
        },
      ],
      edges: [{ source: "create_payment", target: "respond" }],
      execution_config: {
        triggers: {
          http_api: {
            enabled: true,
            auth_mode: "jwt",
          },
        },
      },
    });

    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it("accepts dypai_storage operation bound from an input placeholder", async () => {
    const result = await validateWorkflowCode({
      nodes: [
        {
          id: "storage",
          node_type: "dypai_storage",
          parameters: {
            operation: "${input.operation}",
            bucket: "product-images",
            file_path: "${input.file_path}",
          },
          return: true,
        },
      ],
      edges: [],
      execution_config: {
        triggers: {
          http_api: {
            enabled: true,
            auth_mode: "jwt",
          },
        },
      },
    });

    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });
});

describe("workflow validator javascript_code footgun", () => {
  it("rejects reading request fields from data when predecessors exist and input_data is empty", async () => {
    const result = await validateWorkflowCode({
      metadata: {
        input_schema: {
          type: "object",
          properties: { date: { type: "string" } },
        },
      },
      nodes: [
        {
          id: "rooms",
          node_type: "javascript_code",
          parameters: {
            code: "function main() { return { rooms: [] }; }",
            input_data: {},
            timeout_ms: 5000,
            env_vars: [],
          },
        },
        {
          id: "bookings",
          node_type: "javascript_code",
          parameters: {
            code: "function main() { return { bookings: [] }; }",
            input_data: {},
            timeout_ms: 5000,
            env_vars: [],
          },
        },
        {
          id: "compute",
          node_type: "javascript_code",
          parameters: {
            code: `function main(data) {
              const dateStr = data.date;
              return { date: dateStr };
            }`,
            input_data: {},
            timeout_ms: 5000,
            env_vars: [],
          },
          return: true,
        },
      ],
      edges: [
        { source: "rooms", target: "bookings" },
        { source: "bookings", target: "compute" },
      ],
      execution_config: {
        triggers: {
          http_api: { enabled: true, auth_mode: "public" },
        },
      },
    });

    expect(result.valid).toBe(false);
    expect(result.errors.some((err) => err.node_id === "compute" && err.detail.includes("data.date"))).toBe(true);
    expect(result.errors.some((err) => err.detail.includes("input.date"))).toBe(true);
  });

  it("accepts reading request fields via input when predecessors exist", async () => {
    const result = await validateWorkflowCode({
      metadata: {
        input_schema: {
          type: "object",
          properties: { date: { type: "string" } },
        },
      },
      nodes: [
        {
          id: "rooms",
          node_type: "javascript_code",
          parameters: {
            code: "function main() { return { rooms: [] }; }",
            input_data: {},
            timeout_ms: 5000,
            env_vars: [],
          },
        },
        {
          id: "compute",
          node_type: "javascript_code",
          parameters: {
            code: `function main(data, { input, nodes }) {
              return { date: input.date, rooms: nodes.rooms };
            }`,
            input_data: {},
            timeout_ms: 5000,
            env_vars: [],
          },
          return: true,
        },
      ],
      edges: [{ source: "rooms", target: "compute" }],
      execution_config: {
        triggers: {
          http_api: { enabled: true, auth_mode: "public" },
        },
      },
    });

    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it("accepts data.* when field is not part of endpoint input schema", async () => {
    const result = await validateWorkflowCode({
      metadata: {
        input_schema: {
          type: "object",
          properties: { date: { type: "string" } },
        },
      },
      nodes: [
        {
          id: "fetch",
          node_type: "javascript_code",
          parameters: {
            code: "function main() { return { items: [1, 2] }; }",
            input_data: {},
            timeout_ms: 5000,
            env_vars: [],
          },
        },
        {
          id: "compute",
          node_type: "javascript_code",
          parameters: {
            code: `function main(data) { return { total: data.items.length }; }`,
            input_data: {},
            timeout_ms: 5000,
            env_vars: [],
          },
          return: true,
        },
      ],
      edges: [{ source: "fetch", target: "compute" }],
      execution_config: {
        triggers: {
          http_api: { enabled: true, auth_mode: "public" },
        },
      },
    });

    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it("accepts explicit input_data mapping for request fields", async () => {
    const result = await validateWorkflowCode({
      metadata: {
        input_schema: {
          type: "object",
          properties: { date: { type: "string" } },
        },
      },
      nodes: [
        {
          id: "rooms",
          node_type: "javascript_code",
          parameters: {
            code: "function main() { return { rooms: [] }; }",
            input_data: {},
            timeout_ms: 5000,
            env_vars: [],
          },
        },
        {
          id: "compute",
          node_type: "javascript_code",
          parameters: {
            code: `function main(data) { return { date: data.date }; }`,
            input_data: { date: "${input.date}" },
            timeout_ms: 5000,
            env_vars: [],
          },
          return: true,
        },
      ],
      edges: [{ source: "rooms", target: "compute" }],
      execution_config: {
        triggers: {
          http_api: { enabled: true, auth_mode: "public" },
        },
      },
    });

    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });
});

describe("workflow validator HTTP auth modes", () => {
  it("accepts public HTTP API endpoints", async () => {
    const result = await validateWorkflowCode(workflowWithAuthMode("public"));
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it("rejects unknown HTTP API auth modes", async () => {
    const result = await validateWorkflowCode(workflowWithAuthMode("none"));
    expect(result.valid).toBe(false);
    expect(result.errors.some((err) => err.detail.includes("Invalid auth_mode 'none'"))).toBe(true);
  });
});
