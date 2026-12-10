import type { NodeExecutionContext } from "../types";

/**
 * Creates a mock NodeExecutionContext for testing nodes
 * without requiring DB, Redis, or other services.
 *
 * Uses plain objects (Record<string, any>) for nodesResults, nodesInputs,
 * and nodesByVar — matching WorkflowContext which uses Record<string, any> = {},
 * not Map. Tests that used Map were masking the production bug where
 * Object.keys / Object.values were needed but Map.size was being called.
 */
export function mockContext(
  input: Record<string, any> = {},
  options: {
    credentials?: Record<string, any>;
    initialData?: Record<string, any>;
    nodesResults?: Record<string, any>;
  } = {}
): NodeExecutionContext {
  const nodesResults: Record<string, any> = options.nodesResults ?? {};
  const nodesInputs: Record<string, any> = {};
  const nodesByVar: Record<string, any> = {};

  return {
    input,
    credentials: options.credentials ?? {},
    sql: null as any, // Not needed for unit tests
    context: {
      initialData: options.initialData ?? {},
      currentUser: { id: "test-user", email: "test@test.com" },
      nodesResults,
      nodesInputs,
      nodesByVar,
      resolvePlaceholders: (str: string) => str,
      addStepResult: (nodeId: string, result: any) => {
        nodesResults[nodeId] = result;
      },
      getExecutionSnapshot: () => ({}),
    } as any,
  };
}
