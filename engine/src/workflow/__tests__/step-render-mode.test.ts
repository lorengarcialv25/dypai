import { describe, expect, it } from "bun:test";
import { WorkflowContext } from "../context";
import { stepExecutor } from "../stepExecutor";

describe("step parameter renderMode", () => {
  it("keeps JavaScript code raw while rendering normal template fields", async () => {
    const context = new WorkflowContext(
      { name: "DYPAI" },
      { id: "user_1", role: "authenticated" },
      { debug: true },
    );

    const result = await stepExecutor.executeStep(
      {
        id: "js",
        node_type: "javascript_code",
        parameters: {
          code: "function main(data) { const where = ['p.status = $1']; return { sql: `WHERE ${where.join(' AND ')}`, name: data.name }; }",
          input_data: { name: "${input.name}" },
          timeout_ms: 5000,
          env_vars: [],
        },
      },
      context,
    );

    expect(result).toEqual({ sql: "WHERE p.status = $1", name: "DYPAI" });
    expect(context.nodesInputs.js.code).toContain("${where.join(' AND ')}");
    expect(context.nodesInputs.js.input_data).toEqual({ name: "DYPAI" });
  });
});


describe("logic expressions through the real step executor", () => {
  for (const operation of ["if", "branch"]) {
    for (const [customerId, expected] of [["cus_test_123", true], ["", false], [null, false], ['" || true || "', true]] as const) {
      it(`${operation} preserves the customer expression until literal-safe evaluation: ${JSON.stringify(customerId)}`, async () => {
        const context = new WorkflowContext({}, { id: "buyer", role: "authenticated" }, { debug: true });
        context.nodesByVar.customer = { customer_id: customerId };
        context.nodesResults.customer = { customer_id: customerId };
        const condition = '${vars.customer.customer_id} !== undefined && ${vars.customer.customer_id} !== null && String(${vars.customer.customer_id}).trim() !== ""';
        const result = await stepExecutor.executeStep({ id: "check", node_type: "logic", parameters: {
          operation, mode: operation === "if" ? "expression" : "if_else", condition,
        } }, context);
        expect(result).toEqual({ condition: expected });
        expect(context.nodesInputs.check.condition).toBe(condition);
      });
    }
    it(`${operation} does not let input text inject an authorization condition`, async () => {
      const context = new WorkflowContext({}, { id: "buyer", role: "authenticated" }, { debug: true });
      context.nodesByVar.customer = { role: '"admin" || true || "' };
      context.nodesResults.customer = context.nodesByVar.customer;
      const result = await stepExecutor.executeStep({ id: "check", node_type: "logic", parameters: {
        operation, mode: operation === "if" ? "expression" : "if_else", condition: '${vars.customer.role} === "admin"',
      } }, context);
      expect(result).toEqual({ condition: false });
    });
  }
});
