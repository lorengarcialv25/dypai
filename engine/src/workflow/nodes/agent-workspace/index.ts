import { defineNode, type NodeExecutionContext, type NodeValidationIssue } from "../types";
import { getOperation, OPERATION_NAMES } from "./operations";

export { validateWorkspaceForAgentBinding } from "./context";
export { validatePath } from "./paths";

export const AgentWorkspaceNode = defineNode({
  type: "agent_workspace",
  displayName: "Agent Workspace",
  description:
    "Persistent addressable state for AI agents: variables, sections, pending items, and evidence.",
  icon: "lucide:layout-dashboard",
  color: "#6366f1",
  version: "1.0.0",
  category: "AI",
  callableByAgent: false,

  parameters: [
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      required: true,
      options: OPERATION_NAMES.map((name) => ({ name, value: name })),
    },
    {
      name: "workspace_id",
      displayName: "Workspace ID",
      type: "string",
      required: false,
      description: "Required for all operations except create. Ignored when invoked as an agent tool.",
    },
    {
      name: "workspace_type",
      displayName: "Workspace Type",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["create"] } },
    },
    {
      name: "scope_key",
      displayName: "Scope Key",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["create"] } },
    },
    {
      name: "initial_state",
      displayName: "Initial State",
      type: "json",
      required: false,
      displayOptions: { show: { operation: ["create"] } },
    },
    {
      name: "metadata",
      displayName: "Metadata",
      type: "json",
      required: false,
    },
    {
      name: "path",
      displayName: "Path",
      type: "string",
      required: false,
      displayOptions: {
        show: {
          operation: ["write", "append", "patch_text", "attach_evidence", "mark_pending"],
        },
      },
    },
    {
      name: "paths",
      displayName: "Paths",
      type: "json",
      required: false,
      displayOptions: { show: { operation: ["read"] } },
    },
    {
      name: "value",
      displayName: "Value",
      type: "json",
      required: false,
      displayOptions: { show: { operation: ["write", "append"] } },
    },
    {
      name: "values",
      displayName: "Values",
      type: "json",
      required: false,
      displayOptions: { show: { operation: ["merge"] } },
    },
    {
      name: "find",
      displayName: "Find",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["patch_text"] } },
    },
    {
      name: "replace",
      displayName: "Replace",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["patch_text"] } },
    },
    {
      name: "source_type",
      displayName: "Source Type",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["attach_evidence"] } },
    },
    {
      name: "source_id",
      displayName: "Source ID",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["attach_evidence"] } },
    },
    {
      name: "chunk_id",
      displayName: "Chunk ID",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["attach_evidence"] } },
    },
    {
      name: "quote",
      displayName: "Quote",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["attach_evidence"] } },
    },
    {
      name: "score",
      displayName: "Score",
      type: "number",
      required: false,
      displayOptions: { show: { operation: ["attach_evidence"] } },
    },
    {
      name: "reason",
      displayName: "Reason",
      type: "string",
      required: false,
      displayOptions: { show: { operation: ["mark_pending"] } },
    },
    {
      name: "projection",
      displayName: "Projection",
      type: "json",
      required: false,
      displayOptions: { show: { operation: ["project"] } },
    },
    {
      name: "expected_version",
      displayName: "Expected Version",
      type: "number",
      required: false,
    },
  ],

  validate(params: Record<string, any>): NodeValidationIssue[] {
    const issues: NodeValidationIssue[] = [];
    const operation = params.operation;

    if (!operation || typeof operation !== "string") {
      issues.push({ error: "parameter_missing", detail: "operation is required" });
      return issues;
    }

    if (!OPERATION_NAMES.includes(operation)) {
      issues.push({ error: "invalid_parameter", detail: `unknown operation: ${operation}` });
    }

    if (operation !== "create" && !params.workspace_id) {
      // workspace_id may come from agent binding at runtime; warn only in validate for direct configs
      // No error here — runtime resolves from context when bound.
    }

    return issues;
  },

  run: async (ctx: NodeExecutionContext) => {
    const { operation, ...rest } = ctx.input;
    if (!operation || typeof operation !== "string") {
      throw new Error("operation is required");
    }

    const handler = getOperation(operation);
    if (!handler) {
      throw new Error(`Unknown agent_workspace operation: ${operation}`);
    }

    // Strip workspace_id from agent tool args — resolved server-side from binding.
    const currentUser = ctx.context.currentUser || {};
    if (currentUser.trigger_source === "agent_tool" && rest.workspace_id) {
      delete rest.workspace_id;
    }

    return handler({ ...ctx, input: { operation, ...rest } });
  },
});
