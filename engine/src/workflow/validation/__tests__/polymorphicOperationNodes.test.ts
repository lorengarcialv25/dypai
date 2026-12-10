import { describe, expect, it } from "bun:test";
import { getAllResolvedNodes } from "../../nodes/registry";
import { listOperationParameters } from "../../nodes/operationOptions";
import { parametersToJsonSchema } from "../../nodes/jsonSchema";
import { validateNode } from "../nodeValidator";

const PLACEHOLDER_CREDENTIAL = "00000000-0000-4000-8000-000000000099";

function selectorValuesFromShow(show: Record<string, unknown[]> | undefined): Record<string, string> {
  if (!show) return {};
  const out: Record<string, string> = {};
  for (const [key, values] of Object.entries(show)) {
    if (Array.isArray(values) && values.length > 0) {
      out[key] = String(values[0]);
    }
  }
  return out;
}

describe("polymorphic operation nodes — registry coverage", () => {
  it("accepts the first operation of every resource branch on multi-selector nodes", async () => {
    const registry = await getAllResolvedNodes();
    const failures: string[] = [];

    for (const [nodeType, nodeDef] of registry.entries()) {
      if (nodeType.includes(".")) continue;

      const opParams = listOperationParameters(nodeDef);
      if (opParams.length <= 1) continue;

      for (const opParam of opParams) {
        const operation = opParam.options?.[0]?.value;
        if (typeof operation !== "string" || operation.length === 0) continue;

        const selectors = selectorValuesFromShow(opParam.displayOptions?.show);
        const parameters: Record<string, unknown> = {
          ...selectors,
          operation,
        };

        if (nodeDef.parameters.some((p) => p.name === "credential_id")) {
          parameters.credential_id = PLACEHOLDER_CREDENTIAL;
        }

        const errors = validateNode(
          { id: `${nodeType}-branch`, node_type: nodeType, parameters },
          nodeDef,
          new Set([`${nodeType}-branch`]),
          new Set(),
        );

        const invalidOp = errors.find((e) => e.error === "invalid_operation");
        if (invalidOp) {
          failures.push(
            `${nodeType} resource=${JSON.stringify(selectors)} operation=${operation} → ${invalidOp.detail}`,
          );
        }
      }
    }

    expect(failures).toEqual([]);
  });

  it("merges operation enums in catalog schemas for every multi-selector node", async () => {
    const registry = await getAllResolvedNodes();
    const failures: string[] = [];

    for (const [nodeType, nodeDef] of registry.entries()) {
      if (nodeType.includes(".")) continue;

      const opParams = listOperationParameters(nodeDef);
      if (opParams.length <= 1) continue;

      const declared = new Set(
        opParams.flatMap((p) => (p.options ?? []).map((o) => String(o.value))),
      );
      const schemaEnum = new Set(parametersToJsonSchema(nodeDef.parameters).properties.operation?.enum?.map(String));

      for (const value of declared) {
        if (!schemaEnum.has(value)) {
          failures.push(`${nodeType}: missing '${value}' in input_schema.properties.operation.enum`);
        }
      }
    }

    expect(failures).toEqual([]);
  });
});
