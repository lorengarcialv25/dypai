import * as actions from "./actions";
import type { NodeExecutionContext, NodeValidationIssue } from "../types";

const logicActions = Object.entries(actions)
  .filter(([name, action]) => name.endsWith("Node") && typeof action === "object")
  .map(([_, action]) => action as any);

export const LogicNode = {
  type: "logic",
  displayName: "Lógica",
  description: "Nodos de control de flujo: condicionales, retornos y ramificaciones.",
  icon: "lucide:git-branch",
  version: "1.0.0",
  category: "Logic",
  parameters: [
    {
      name: "operation",
      displayName: "Operación",
      type: "options",
      options: [
        { name: "Si / Si no (If)", value: "if" },
        { name: "Ramificación (Branch/Switch)", value: "branch" },
        { name: "Retornar Respuesta", value: "return_response" },
      ],
      required: true,
    },

    // ── If parameters ──
    {
      name: "mode",
      displayName: "Modo de evaluación",
      type: "options",
      options: [
        { name: "Expresión", value: "expression" },
        { name: "Constructor visual", value: "builder" },
      ],
      default: "expression",
      displayOptions: { show: { operation: ["if"] } },
    },
    {
      name: "condition",
      displayName: "Condición",
      type: "string",
      // The action renders placeholders as JS literals; template rendering here would lose that safety.
      renderMode: "raw",
      description: "Expresión que se evalúa como true/false. Soporta placeholders ${...}.",
      displayOptions: { show: { operation: ["if"] } },
    },
    {
      name: "conditions",
      displayName: "Condiciones",
      type: "json",
      description: "Array de condiciones para el modo constructor visual.",
      displayOptions: { show: { operation: ["if"], mode: ["builder"] } },
    },
    {
      name: "combine",
      displayName: "Combinar",
      type: "options",
      options: [
        { name: "Todas (AND)", value: "all" },
        { name: "Cualquiera (OR)", value: "any" },
      ],
      default: "all",
      displayOptions: { show: { operation: ["if"], mode: ["builder"] } },
    },

    // ── Branch parameters ──
    {
      name: "mode",
      displayName: "Modo",
      type: "options",
      options: [
        { name: "Si/Sino", value: "if_else" },
        { name: "Switch", value: "switch" },
      ],
      default: "if_else",
      displayOptions: { show: { operation: ["branch"] } },
    },
    {
      name: "condition",
      displayName: "Condición",
      type: "string",
      // The action renders placeholders as JS literals; template rendering here would lose that safety.
      renderMode: "raw",
      description: "Expresión que se evalúa como true/false.",
      displayOptions: { show: { operation: ["branch"], mode: ["if_else"] } },
    },
    {
      name: "switch_on",
      displayName: "Variable de switch",
      type: "string",
      description: "Valor que se compara contra los casos definidos.",
      displayOptions: { show: { operation: ["branch"], mode: ["switch"] } },
    },
    {
      name: "cases",
      displayName: "Casos",
      type: "json",
      description: "Array de casos para el switch. Cada caso tiene value o condition.",
      displayOptions: { show: { operation: ["branch"], mode: ["switch"] } },
    },

    // ── Return response parameters ──
    {
      name: "response",
      displayName: "Respuesta",
      type: "json",
      description: "Objeto JSON que se devuelve como respuesta del workflow.",
      displayOptions: { show: { operation: ["return_response"] } },
    },
  ],

  validate: (params: Record<string, any>): NodeValidationIssue[] => {
    const issues: NodeValidationIssue[] = [];
    const { operation, mode, condition, conditions, switch_on, cases } = params;

    // ── if ────────────────────────────────────────────────────────────────────
    if (operation === "if") {
      const resolvedMode = mode || "expression";
      if (resolvedMode === "expression") {
        const hasPlaceholder = typeof condition === "string" && condition.includes("${");
        if (!condition || (typeof condition === "string" && !condition.trim() && !hasPlaceholder)) {
          issues.push({
            error: "parameter_missing",
            detail: "El nodo 'if' en mode=expression requiere una 'condition' no vacía. Ej: ${input.active} === true",
          });
        }
      }
      if (resolvedMode === "builder") {
        const hasPlaceholder = typeof conditions === "string" && conditions.includes("${");
        const isEmpty =
          !conditions ||
          (Array.isArray(conditions) && conditions.length === 0) ||
          (typeof conditions === "string" && !conditions.trim() && !hasPlaceholder);
        if (isEmpty) {
          issues.push({
            error: "parameter_missing",
            detail: "El nodo 'if' en mode=builder requiere al menos una condición en 'conditions'.",
          });
        }
      }
    }

    // ── branch ────────────────────────────────────────────────────────────────
    if (operation === "branch") {
      const resolvedMode = mode || "if_else";
      if (resolvedMode === "if_else") {
        const hasPlaceholder = typeof condition === "string" && condition.includes("${");
        if (!condition || (typeof condition === "string" && !condition.trim() && !hasPlaceholder)) {
          issues.push({
            error: "parameter_missing",
            detail: "El nodo 'branch' en mode=if_else requiere una 'condition' no vacía.",
          });
        }
      }
      if (resolvedMode === "switch") {
        const fieldValue = switch_on || params.field;
        const switchHasPlaceholder = typeof fieldValue === "string" && fieldValue.includes("${");
        if (!fieldValue || (typeof fieldValue === "string" && !fieldValue.trim() && !switchHasPlaceholder)) {
          issues.push({
            error: "parameter_missing",
            detail: "El nodo 'branch' en mode=switch requiere 'switch_on' o 'field' (la variable a comparar).",
          });
        }
        const casesHasPlaceholder = typeof cases === "string" && cases.includes("${");
        const casesEmpty =
          !cases ||
          (Array.isArray(cases) && cases.length === 0) ||
          (typeof cases === "string" && !cases.trim() && !casesHasPlaceholder);
        if (casesEmpty) {
          issues.push({
            error: "parameter_missing",
            detail: "El nodo 'branch' en mode=switch requiere al menos un caso en 'cases'.",
          });
        }
      }
    }

    return issues;
  },

  run: async (ctx: NodeExecutionContext) => {
    const { operation, ...params } = ctx.input;
    const action = logicActions.find(a => a.type === operation);
    
    if (!action) {
      throw new Error(`Operación de lógica no encontrada: ${operation}`);
    }

    return await action.run({ ...ctx, input: params });
  }
};

export * from "./actions";
