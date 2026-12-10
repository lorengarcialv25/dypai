import { describe, expect, it } from "bun:test";
import { WorkflowContext } from "../context";
import { evaluateLogicCondition } from "../nodes/logic/actions/condition";

/**
 * Regresión: las condiciones de `if` / `branch` se evalúan como JavaScript con
 * scope vacío, así que el valor tiene que entrar como LITERAL. Cuando entraba
 * como texto plano, cualquier ruta, uuid o id externo rompía el parseo; el
 * evaluador falla cerrado y devolvía `false`, así que los guards denegaban en
 * silencio y las ramas `.when()` no se ejecutaban nunca.
 */
function contextoCon(vars: Record<string, any>) {
  const context = new WorkflowContext({}, { id: "u1" });
  for (const [name, value] of Object.entries(vars)) {
    context.nodesByVar[name] = value;
    context.nodesResults[name] = value;
  }
  return context;
}

const NOT_EMPTY = (path: string) =>
  `\${${path}} !== undefined && \${${path}} !== null && String(\${${path}}).trim() !== ""`;

describe("resolveExpressionPlaceholders", () => {
  it("entrecomilla los textos: una ruta ya no rompe la expresión", () => {
    const context = contextoCon({ doc: { storage_path: "library-docs/affd85d6-5d2f.png" } });
    const expr = context.resolveExpressionPlaceholders(NOT_EMPTY("vars.doc.storage_path"));

    expect(expr).toContain('"library-docs/affd85d6-5d2f.png"');
    expect(evaluateLogicCondition(expr)).toBe(true);
  });

  it("un uuid tampoco (antes se evaluaba como aritmética con identificadores)", () => {
    const context = contextoCon({ lookup: { id: "550e8400-e29b-41d4-a716-446655440000" } });

    expect(evaluateLogicCondition(context.resolveExpressionPlaceholders(NOT_EMPTY("vars.lookup.id")))).toBe(true);
  });

  it("ni un id externo tipo Stripe", () => {
    const context = contextoCon({ lookup: { stripe_customer_id: "cus_ABC123" } });

    expect(
      evaluateLogicCondition(context.resolveExpressionPlaceholders(NOT_EMPTY("vars.lookup.stripe_customer_id"))),
    ).toBe(true);
  });

  it("un valor ausente sigue dando falso (fail closed)", () => {
    const context = contextoCon({ doc: {} });

    expect(evaluateLogicCondition(context.resolveExpressionPlaceholders(NOT_EMPTY("vars.doc.storage_path")))).toBe(
      false,
    );
  });

  it("una cadena vacía sigue dando falso", () => {
    const context = contextoCon({ doc: { storage_path: "" } });

    expect(evaluateLogicCondition(context.resolveExpressionPlaceholders(NOT_EMPTY("vars.doc.storage_path")))).toBe(
      false,
    );
  });

  it("números y booleanos siguen yendo desnudos, sin comillas", () => {
    const context = contextoCon({ plan: { creditos: 90, activo: true } });

    expect(context.resolveExpressionPlaceholders("${vars.plan.creditos} > 50")).toBe("90 > 50");
    expect(evaluateLogicCondition(context.resolveExpressionPlaceholders("${vars.plan.creditos} > 50"))).toBe(true);
    expect(context.resolveExpressionPlaceholders("${vars.plan.activo} === true")).toBe("true === true");
  });

  it("respeta las comillas que ya puso el autor en vez de duplicarlas", () => {
    const context = contextoCon({ cliente: { estado: "activa" } });
    const expr = context.resolveExpressionPlaceholders('"${vars.cliente.estado}" === "activa"');

    expect(expr).toBe('"activa" === "activa"');
    expect(evaluateLogicCondition(expr)).toBe(true);
  });

  it("compara textos correctamente (antes era imposible)", () => {
    const context = contextoCon({ cliente: { estado: "pausada" } });

    expect(
      evaluateLogicCondition(context.resolveExpressionPlaceholders('${vars.cliente.estado} === "activa"')),
    ).toBe(false);
  });

  it("deja intactas las expresiones sin placeholders", () => {
    const context = contextoCon({});

    expect(context.resolveExpressionPlaceholders("2 > 1")).toBe("2 > 1");
  });

  it("un texto con comillas dentro no rompe la expresión", () => {
    const context = contextoCon({ nota: { texto: 'dijo "hola" y se fue' } });

    expect(evaluateLogicCondition(context.resolveExpressionPlaceholders(NOT_EMPTY("vars.nota.texto")))).toBe(true);
  });
});
