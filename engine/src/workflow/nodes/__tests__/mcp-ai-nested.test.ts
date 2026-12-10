import { expect, it, mock } from "bun:test";
import { aiBillingOriginStorage, currentAIBillingOrigin } from "../../../core/ai-billing-origin";
import { managedAIFunding } from "../ai/managed";

const executeWorkflow = mock(async (_workflow: unknown, _args: unknown, actor: any) => {
  await Promise.resolve();
  return {
    origin: currentAIBillingOrigin(),
    trigger: actor.trigger_source,
    funding: managedAIFunding({ projectId: "published", verticalSlug: "dytrainer", draftMode: false } as any, {
      mode: "exempt",
    }),
  };
});
mock.module("../../orchestrator", () => ({ orchestrator: { executeWorkflow } }));
const { executeToolWorkflow } = await import("../ai/tools");

it("an agent child endpoint keeps MCP funding when its trigger changes to agent_tool", async () => {
  const result = await aiBillingOriginStorage.run("mcp", () => executeToolWorkflow(
    "generate-child",
    { ai_billing_origin: "vertical_included" },
    { id: "child-id", name: "generate-child", workflow_code: { nodes: [], edges: [] } } as any,
    { context: { currentUser: { id: "impersonated-app-admin", trigger_source: "debug" } } } as any,
  ));
  expect(executeWorkflow).toHaveBeenCalledTimes(1);
  expect(result.output).toEqual({ origin: "mcp", trigger: "agent_tool", funding: "creator_wallet" });
  expect(currentAIBillingOrigin()).toBeUndefined();
});
