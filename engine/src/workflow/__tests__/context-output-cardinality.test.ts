import { describe, expect, it } from "bun:test";
import { WorkflowContext } from "../context";

describe("WorkflowContext output cardinality", () => {
  it("keeps database arrays intact while allowing direct field access for single-row outputs", () => {
    const context = new WorkflowContext({}, { id: "user_1" });
    const rows = [{ total_events: 360, total_value: 10333.44 }];

    context.addStepResult("kpis_current", rows, "kpis", { cardinality: "single" });

    expect(context.resolvePlaceholders("${nodes.kpis_current}")).toEqual(rows);
    expect(context.resolvePlaceholders("${nodes.kpis_current[0].total_events}")).toBe(360);
    expect(context.resolvePlaceholders("${nodes.kpis_current.total_events}")).toBe(360);
    expect(context.resolvePlaceholders("${vars.kpis.total_value}")).toBe(10333.44);
    expect(context.resolvePlaceholders("${kpis.total_events}")).toBe(360);
  });

  it("does not unwrap many-row outputs", () => {
    const context = new WorkflowContext({}, { id: "user_1" });
    const rows = [{ total: 1 }, { total: 2 }];

    context.addStepResult("timeseries", rows, undefined, { cardinality: "many" });

    expect(context.resolvePlaceholders("${nodes.timeseries}")).toEqual(rows);
    expect(context.resolvePlaceholders("${vars.timeseries}")).toEqual(rows);
    expect(context.resolvePlaceholders("${nodes.timeseries[0].total}")).toBe(1);
    expect(context.resolvePlaceholders("${nodes.timeseries.total}")).toBeUndefined();
  });

  it("exposes node ids as vars aliases even when variable is omitted", () => {
    const context = new WorkflowContext({}, { id: "user_1" });
    const rows = [{ id: "txn_1", amount: 20 }];

    context.addStepResult("fetch", rows, undefined, { cardinality: "many" });

    expect(context.resolvePlaceholders("${vars.fetch}")).toEqual(rows);
    expect(context.resolvePlaceholders("${vars.fetch[0].id}")).toBe("txn_1");
  });

  it("getRuntimeValue resolves cross-step paths with cardinality unwrapping (SQL placeholder path)", () => {
    // Field regression: ${vars.cliente.id} inside SQL became literal NULL
    // because the SQL placeholder layer had no access to step results. The SQL
    // layer now resolves through getRuntimeValue, which must behave exactly
    // like template placeholders, including single-row unwrapping.
    const context = new WorkflowContext({ fecha: "2026-06-12" }, { id: "user_1" });
    context.addStepResult(
      "cliente",
      [{ id: "5e5e5e5e-0000-4000-8000-000000000085" }],
      undefined,
      { cardinality: "single" },
    );
    context.addStepResult("lista", [{ id: "a" }, { id: "b" }], undefined, { cardinality: "many" });

    expect(context.getRuntimeValue("vars.cliente.id")).toBe("5e5e5e5e-0000-4000-8000-000000000085");
    expect(context.getRuntimeValue("nodes.cliente.id")).toBe("5e5e5e5e-0000-4000-8000-000000000085");
    expect(context.getRuntimeValue("vars.lista[0].id")).toBe("a");
    expect(context.getRuntimeValue("vars.lista.id")).toBeUndefined();
    expect(context.getRuntimeValue("vars.no_existe.id")).toBeUndefined();
    expect(context.getRuntimeValue("input.fecha")).toBe("2026-06-12");
  });

  it("supports single-row direct access inside Nunjucks expressions", () => {
    const context = new WorkflowContext(
      { quantity: 2 },
      { id: "user_1" },
    );
    context.addStepResult("get_product", [{ stock: 5, price: 12 }], undefined, { cardinality: "single" });

    expect(context.resolvePlaceholders("${nodes.get_product.stock >= input.quantity}")).toBe("true");
    expect(context.resolvePlaceholders("${nodes.get_product.price * input.quantity}")).toBe("24");
  });
});
