import { describe, it, expect, mock, beforeEach } from "bun:test";
import { AIAgentNode } from "../ai/agent";
import type { NodeExecutionContext } from "../types";

/**
 * E2E-style tests for the agent node.
 * These mock the AI SDK's generateText and verify the full flow:
 *   resolve tools → build AI tools → generateText → execute tool workflows → return result
 */

// Mock tool endpoints from DB
const MOCK_TOOL_ENDPOINTS = [
  {
    id: "tool-charge",
    name: "charge_customer",
    description: "Charges a customer",
    tool_description: "Charge an amount in EUR to a customer by email",
    input: {
      type: "object",
      properties: {
        email: { type: "string" },
        amount: { type: "number" },
      },
      required: ["email", "amount"],
    },
    workflow_code: {
      nodes: [{ id: "n1", node_type: "stripe", parameters: {} }],
      edges: [],
    },
    is_active: true,
  },
];

// Mock the Vercel AI SDK
const mockGenerateText = mock(() =>
  Promise.resolve({
    text: "I've charged 50 EUR to test@example.com",
    response: {
      messages: [
        { role: "assistant", content: "I've charged 50 EUR to test@example.com" },
      ],
    },
    usage: {
      promptTokens: 100,
      completionTokens: 30,
      totalTokens: 130,
    },
    steps: [],
  })
);

// Mock the AI SDK module
mock.module("ai", () => ({
  generateText: mockGenerateText,
  streamText: mock(() => ({})),
  jsonSchema: (schema: any) => ({ jsonSchema: schema }),
}));

// Mock provider constructors
mock.module("@ai-sdk/openai", () => ({
  createOpenAI: () => (model: string) => ({ provider: "openai", model }),
}));
mock.module("@ai-sdk/anthropic", () => ({
  createAnthropic: () => (model: string) => ({ provider: "anthropic", model }),
}));
mock.module("@ai-sdk/google", () => ({
  createGoogleGenerativeAI: () => (model: string) => ({ provider: "google", model }),
}));

// Mock orchestrator for tool execution
mock.module("../../../workflow/orchestrator", () => ({
  orchestrator: {
    executeWorkflow: mock(() =>
      Promise.resolve({ charge_id: "ch_123", status: "succeeded" })
    ),
  },
}));

mock.module("../../../../core/config", () => ({
  getSettings: () => ({ PROJECT_ID: "test-project" }),
}));

mock.module("../../../../core/userLog", () => ({
  userLogCredential: { missingApiKey: () => {} },
  userLogAI: { providerError: () => {} },
}));

mock.module("../../../../core/logger", () => ({
  logger: { debug: () => {}, info: () => {}, error: () => {}, warn: () => {} },
}));

function buildMockContext(input: Record<string, any>): NodeExecutionContext {
  return {
    input,
    credentials: { apiKey: "sk-test-key" },
    sql: mock(() => Promise.resolve(MOCK_TOOL_ENDPOINTS)) as any,
    context: {
      initialData: {},
      currentUser: {
        id: "user-1",
        workflow_id: "wf-parent",
        agent_workflow_depth: 0,
        agent_workflow_stack: [],
      },
      nodesResults: {},
      nodesInputs: {},
      nodesByVar: {},
      resolvePlaceholders: (str: string) => str,
      addStepResult: () => {},
      getExecutionSnapshot: () => ({}),
    } as any,
    step: { id: "agent_1", node_type: "agent" },
  };
}

describe("Agent E2E flow", () => {
  beforeEach(() => {
    mockGenerateText.mockClear();
  });

  it("runs agent without tools (simple prompt → response)", async () => {
    const ctx = buildMockContext({
      provider: "openai",
      model: "gpt-4o",
      prompt: "Say hello",
      tool_ids: [],
      max_iterations: 5,
      temperature: 0.7,
      tool_timeout: 30,
    });

    const result = await AIAgentNode.run(ctx);

    expect(result.content).toBe("I've charged 50 EUR to test@example.com");
    expect(result.usage.total_tokens).toBe(130);

    // Verify generateText was called with correct params
    expect(mockGenerateText).toHaveBeenCalledTimes(1);
    const callArgs = mockGenerateText.mock.calls[0][0];
    expect(callArgs.prompt).toBe("Say hello");
    expect(callArgs.stopWhen).toBeDefined(); // Uses stopWhen instead of maxSteps
    expect(callArgs.tools).toBeUndefined();
  });

  it("runs agent with tools (resolves endpoints and passes to SDK)", async () => {
    const ctx = buildMockContext({
      provider: "openai",
      model: "gpt-4o",
      prompt: "Charge 50 EUR to test@example.com",
      tool_ids: ["tool-charge"],
      max_iterations: 5,
      temperature: 0.7,
      tool_timeout: 30,
    });

    const result = await AIAgentNode.run(ctx);

    expect(result.content).toBeTruthy();

    // Verify generateText was called with tools
    expect(mockGenerateText).toHaveBeenCalledTimes(1);
    const callArgs = mockGenerateText.mock.calls[0][0];
    expect(callArgs.stopWhen).toBeDefined(); // Uses stopWhen instead of maxSteps
    expect(callArgs.tools).toBeDefined();
    expect(callArgs.tools.charge_customer).toBeDefined();
    expect(callArgs.tools.charge_customer.description).toBe(
      "Charge an amount in EUR to a customer by email"
    );
  });

  it("throws when API key is missing", async () => {
    const ctx = buildMockContext({
      provider: "openai",
      model: "gpt-4o",
      prompt: "Hello",
      tool_ids: [],
    });
    ctx.credentials = {};

    await expect(AIAgentNode.run(ctx)).rejects.toThrow("API Key no encontrada");
  });

  it("throws when all requested tools are unavailable", async () => {
    const ctx = buildMockContext({
      provider: "openai",
      model: "gpt-4o",
      prompt: "Hello",
      tool_ids: ["nonexistent-tool"],
    });
    // SQL returns empty for nonexistent tools
    ctx.sql = mock(() => Promise.resolve([])) as any;

    await expect(AIAgentNode.run(ctx)).rejects.toThrow(
      "Ninguna de las herramientas configuradas"
    );
  });

  it("validates parameters correctly", () => {
    // Valid params
    expect(AIAgentNode.validate?.({
      provider: "openai",
      prompt: "Hello",
      model: "gpt-4o",
    })).toEqual([]);

    // Invalid: provider-model mismatch
    const mismatch = AIAgentNode.validate?.({
      provider: "openai",
      prompt: "Hello",
      model: "claude-sonnet-4-5",
    });
    expect(mismatch?.length).toBeGreaterThan(0);

    // Invalid: empty prompt
    const empty = AIAgentNode.validate?.({
      provider: "openai",
      prompt: "   ",
      model: "gpt-4o",
    });
    expect(empty?.length).toBeGreaterThan(0);
  });
});
