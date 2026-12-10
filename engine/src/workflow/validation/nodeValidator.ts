/**
 * nodeValidator.ts
 *
 * Responsabilidad única: validar los PARÁMETROS de un nodo concreto.
 * 100% genérico — sin hardcode por tipo de nodo.
 *
 * Lógica:
 *  1. Validar operación (si el nodo tiene parámetro "operation")
 *  2. Resolver parámetros activos según displayOptions (show/hide)
 *  3. Validar required en parámetros activos
 *  4. Validar tipos básicos (options, number, boolean, credentialsSelect)
 *  5. Validar namespaces de placeholders + forward-references
 */

import type { DypaiNodeDefinition, DypaiParameter, NodeValidationIssue } from "../nodes/types";
import {
  getOperationOptionValuesForParams,
  parameterApplies,
} from "../nodes/operationOptions";
import type { WorkflowValidationError } from "./workflowValidator";
import { validateJavaScriptCodeNode } from "./javascriptCodeValidator";

export type NodeValidationContext = {
  inputProperties: Set<string>;
  allNodeIds: Set<string>;
  executedNodeIds: Set<string>;
};

// ─── Utilidades de placeholders ───────────────────────────────────────────────

function collectTemplateExpressions(value: any, out: string[] = []): string[] {
  if (typeof value === "string") {
    const regex = /\$\{([^}]+)\}/g;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(value)) !== null) {
      out.push((match[1] || "").trim());
    }
    return out;
  }
  if (Array.isArray(value)) {
    for (const v of value) collectTemplateExpressions(v, out);
    return out;
  }
  if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectTemplateExpressions(v, out);
    return out;
  }
  return out;
}

/** nodes.foo.bar and nodes.foo[0].bar both reference workflow node id `foo`. */
function referencedNodeIdFromNodesExpression(expr: string): string | null {
  const match = /^nodes\.([A-Za-z_][A-Za-z0-9_-]*)/.exec(expr);
  return match?.[1] ?? null;
}

function containsPlaceholder(value: any): boolean {
  if (typeof value === "string") return value.includes("${");
  if (Array.isArray(value)) return value.some(containsPlaceholder);
  if (value && typeof value === "object") {
    return Object.values(value).some(containsPlaceholder);
  }
  return false;
}

function allowEmptyForParam(paramDef: DypaiParameter, params: Record<string, any>): boolean {
  const allowEmptyWhen = paramDef.allowEmptyWhen;
  if (!allowEmptyWhen || typeof allowEmptyWhen !== "object") return false;
  for (const [condKey, condValues] of Object.entries(allowEmptyWhen)) {
    if (!Array.isArray(condValues)) continue;
    if (!condValues.includes(params[condKey])) return false;
  }
  return true;
}

// ─── Validación de operación ──────────────────────────────────────────────────

function validateOperation(
  nodeId: string,
  nodeType: string,
  nodeDef: DypaiNodeDefinition,
  params: Record<string, any>,
  errors: WorkflowValidationError[]
): boolean {
  const validOps = getOperationOptionValuesForParams(nodeDef, params);
  if (validOps.length === 0) return true; // Este nodo no tiene operaciones

  const operation = params.operation;

  if (!operation && operation !== 0) {
    errors.push({
      node_id: nodeId,
      node_type: nodeType,
      error: "parameter_missing",
      detail: `Falta 'operation'. Disponibles: ${validOps.join(", ")}`,
    });
    return false; // Sin operación no podemos evaluar displayOptions
  }

  // Runtime resolves placeholders like ${input.operation} at execution time.
  // Match validateParamType behavior: enum values with placeholders cannot be
  // validated statically, but literal typos must still fail below.
  if (containsPlaceholder(operation)) {
    return true;
  }

  if (validOps.length > 0 && !validOps.includes(operation)) {
    errors.push({
      node_id: nodeId,
      node_type: nodeType,
      error: "invalid_operation",
      detail: `Operación '${operation}' no existe en '${nodeType}'. Válidas: ${validOps.join(", ")}`,
    });
    return false;
  }

  return true;
}

// ─── Validación de tipo básico ────────────────────────────────────────────────

function validateParamType(
  nodeId: string,
  nodeType: string,
  paramDef: DypaiParameter,
  value: any,
  errors: WorkflowValidationError[]
) {
  // Si el parámetro tiene skipValidation → no validar tipo
  if ((paramDef as any).skipValidation) return;

  // Si el valor contiene un placeholder → no podemos validar el tipo en compile-time
  if (containsPlaceholder(value)) return;

  const type = (paramDef as any).validateType || paramDef.type;

  switch (type) {
    case "options": {
      const validValues = (paramDef.options || []).map((o) => o.value);
      if (validValues.length > 0 && !validValues.includes(value)) {
        errors.push({
          node_id: nodeId,
          node_type: nodeType,
          error: "invalid_parameter",
          detail: `Valor inválido '${value}' para '${paramDef.name}' (${paramDef.displayName}). Permitidos: ${validValues.join(", ")}`,
        });
      }
      break;
    }
    case "multiOptions": {
      const validValues = new Set((paramDef.options || []).map((o) => o.value));
      const selectedValues = Array.isArray(value) ? value : [value];
      const invalidValues = selectedValues.filter((entry) => !validValues.has(entry));
      if (validValues.size > 0 && invalidValues.length > 0) {
        errors.push({
          node_id: nodeId,
          node_type: nodeType,
          error: "invalid_parameter",
          detail: `Valor inválido '${invalidValues.join(", ")}' para '${paramDef.name}' (${paramDef.displayName}). Permitidos: ${Array.from(validValues).join(", ")}`,
        });
      }
      break;
    }
    case "number": {
      const num = Number(value);
      if (value !== null && value !== undefined && value !== "" && isNaN(num)) {
        errors.push({
          node_id: nodeId,
          node_type: nodeType,
          error: "invalid_parameter",
          detail: `'${paramDef.name}' (${paramDef.displayName}) debe ser un número, se recibió: '${value}'`,
        });
      }
      break;
    }
    case "boolean": {
      if (typeof value !== "boolean" && value !== "true" && value !== "false") {
        errors.push({
          node_id: nodeId,
          node_type: nodeType,
          error: "invalid_parameter",
          detail: `'${paramDef.name}' (${paramDef.displayName}) debe ser true o false, se recibió: '${value}'`,
        });
      }
      break;
    }
    case "credentialsSelect": {
      if (typeof value !== "string" || value.trim() === "") {
        errors.push({
          node_id: nodeId,
          node_type: nodeType,
          error: "invalid_parameter",
          detail: `'${paramDef.name}' debe ser un ID de credencial válido (string UUID). Crea la credencial primero en el panel de credenciales.`,
        });
      }
      break;
    }
    // "string", "json", "collection", "filter_list" → no validamos tipo en compile-time
  }
}

// ─── Validación de placeholders ───────────────────────────────────────────────

function validatePlaceholders(
  nodeId: string,
  nodeType: string,
  nodeDef: DypaiNodeDefinition,
  params: Record<string, any>,
  allNodeIds: Set<string>,
  executedNodeIds: Set<string>,
  errors: WorkflowValidationError[]
) {
  const allowedExact = new Set(["current_user_id", "record_id"]);
  const allowedPrefixes = ["input.", "nodes.", "vars.", "user.", "current_user."];

  const rawParameterNames = new Set(
    nodeDef.parameters
      .filter((parameter) => parameter.renderMode === "raw")
      .map((parameter) => parameter.name),
  );
  const templateParameters = Object.fromEntries(
    Object.entries(params).filter(([name]) => !rawParameterNames.has(name)),
  );
  const expressions = collectTemplateExpressions(templateParameters);

  for (const expr of expressions) {
    // Validar namespace
    const validNamespace =
      allowedExact.has(expr) ||
      allowedPrefixes.some((prefix) => expr.startsWith(prefix));

    if (!validNamespace) {
      errors.push({
        node_id: nodeId,
        node_type: nodeType,
        error: "invalid_placeholder",
        detail:
          `Placeholder inválido '\${${expr}}'. ` +
          `Usa namespaces explícitos: input.*, nodes.<node_id>.*, vars.<alias>.*, user.*, current_user.*, current_user_id, record_id.`,
      });
      continue;
    }

    // Validar referencias a nodes.*
    if (expr.startsWith("nodes.")) {
      const referencedNodeId = referencedNodeIdFromNodesExpression(expr);

      if (!referencedNodeId) continue;

      // ¿El nodo referenciado existe en el grafo?
      if (!allNodeIds.has(referencedNodeId)) {
        errors.push({
          node_id: nodeId,
          node_type: nodeType,
          error: "invalid_placeholder",
          detail: `'\${${expr}}' referencia el nodo '${referencedNodeId}' que no existe en el workflow. IDs disponibles: ${[...allNodeIds].join(", ")}`,
        });
        continue;
      }

      // ¿El nodo referenciado ya ha ejecutado (está antes en el grafo)?
      if (!executedNodeIds.has(referencedNodeId)) {
        errors.push({
          node_id: nodeId,
          node_type: nodeType,
          error: "invalid_placeholder",
          detail:
            `'\${${expr}}' referencia el nodo '${referencedNodeId}' que no ha ejecutado todavía en este punto del workflow. ` +
            `Solo puedes referenciar nodos que están antes en el flujo de ejecución.`,
        });
      }
    }
  }
}

// ─── Función principal ─────────────────────────────────────────────────────────

export function validateNode(
  node: { id: string; node_type: string; parameters?: Record<string, any> },
  nodeDef: DypaiNodeDefinition,
  allNodeIds: Set<string>,
  executedNodeIds: Set<string>,
  workflowContext?: NodeValidationContext,
): WorkflowValidationError[] {
  const errors: WorkflowValidationError[] = [];
  const nodeId = node.id;
  const nodeType = node.node_type;
  const params = node.parameters || {};

  // PASO 1 — Validar operación
  const operationValid = validateOperation(nodeId, nodeType, nodeDef, params, errors);
  if (!operationValid) {
    // Sin operación válida no podemos evaluar displayOptions correctamente
    // Aún así validamos placeholders
    validatePlaceholders(nodeId, nodeType, nodeDef, params, allNodeIds, executedNodeIds, errors);
    return errors;
  }

  // PASO 2+3+4 — Resolver parámetros activos y validarlos
  for (const paramDef of nodeDef.parameters) {
    // ¿Este parámetro aplica para la configuración actual?
    if (!parameterApplies(paramDef, params)) continue;

    const value = params[paramDef.name];
    const isEmpty = value === undefined || value === null || value === "";

    // PASO 3 — Validar required
    if (paramDef.required && isEmpty) {
      // Si tiene default, no es error
      if (paramDef.default !== undefined) continue;
      errors.push({
        node_id: nodeId,
        node_type: nodeType,
        error: "parameter_missing",
        detail: `Falta '${paramDef.name}' (${paramDef.displayName || paramDef.name}).${paramDef.description ? ` ${paramDef.description}` : ""}`,
      });
      continue;
    }

    // PASO 4 — Validar tipo (solo si el valor existe)
    if (!isEmpty) {
      validateParamType(nodeId, nodeType, paramDef, value, errors);
    }

    // PASO 4b — Validación semántica genérica: colecciones vacías
    if (paramDef.validateNonEmpty && !allowEmptyForParam(paramDef, params)) {
      const isEmptyObject =
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        Object.keys(value).length === 0;
      const isEmptyArray = Array.isArray(value) && value.length === 0;
      if (isEmptyObject || isEmptyArray) {
        errors.push({
          node_id: nodeId,
          node_type: nodeType,
          error: "invalid_parameter",
          detail: `'${paramDef.name}' (${paramDef.displayName || paramDef.name}) no puede estar vacío para la configuración actual.`,
        });
      }
    }
  }

  // PASO 5 — Validar placeholders (namespaces + forward-references)
  validatePlaceholders(nodeId, nodeType, nodeDef, params, allNodeIds, executedNodeIds, errors);

  // PASO 6 — Validación semántica específica del nodo
  if (typeof nodeDef.validate === "function") {
    const issues: NodeValidationIssue[] = nodeDef.validate(params);
    for (const issue of issues) {
      errors.push({ node_id: nodeId, node_type: nodeType, ...issue });
    }
  }

  // PASO 7 — javascript_code agent-first checks (build-time only)
  if (nodeType === "javascript_code") {
    const ctx = workflowContext ?? {
      inputProperties: new Set<string>(),
      allNodeIds,
      executedNodeIds,
    };
    errors.push(
      ...validateJavaScriptCodeNode(nodeId, params, {
        hasPredecessors: executedNodeIds.size > 0,
        inputProperties: ctx.inputProperties,
        executedNodeIds,
        allNodeIds: ctx.allNodeIds,
      }),
    );
  }

  return errors;
}
