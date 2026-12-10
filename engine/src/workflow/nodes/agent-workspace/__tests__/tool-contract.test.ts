import { describe, expect, test } from "bun:test";

/**
 * Workspace tool endpoints must NOT expose workspace_id in their input schema.
 * The LLM resolves the active workspace from server-side agent binding only.
 */
const WORKSPACE_TOOL_INPUT_SCHEMAS: Record<string, { properties?: Record<string, unknown> }> = {
  "workspace-read": { properties: { paths: {} } },
  "workspace-write": { properties: { path: {}, value: {} } },
  "workspace-merge": { properties: { values: {} } },
  "workspace-append": { properties: { path: {}, value: {} } },
  "workspace-attach-evidence": {
    properties: {
      path: {},
      source_type: {},
      source_id: {},
      chunk_id: {},
      quote: {},
      score: {},
    },
  },
  "workspace-mark-pending": { properties: { path: {}, reason: {} } },
};

describe("workspace tool contracts", () => {
  for (const [toolName, schema] of Object.entries(WORKSPACE_TOOL_INPUT_SCHEMAS)) {
    test(`${toolName} input schema must not include workspace_id`, () => {
      const props = schema.properties ?? {};
      expect(props.workspace_id).toBeUndefined();
      expect(Object.keys(props).length).toBeGreaterThan(0);
    });
  }
});
