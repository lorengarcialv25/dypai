/**
 * workflowValidator.ts
 *
 * Orquestador principal de validación de workflows.
 * Coordina validación de grafo (topología) + validación de nodos (parámetros).
 *
 * API pública backward-compatible con la versión anterior.
 */

import { NODE_REGISTRY, resolveNode } from "../nodes/registry";
import { validateGraph } from "./graphValidator";
import { validateNode } from "./nodeValidator";
import { extractWorkflowInputProperties } from "./javascriptCodeValidator";

// ─── Tipos públicos (backward-compatible) ─────────────────────────────────────

export type WorkflowValidationError = {
  node_id: string;
  node_type: string;
  error: string;
  detail: string;
};

export type WorkflowValidationResult = {
  valid: boolean;
  errors: WorkflowValidationError[];
  nodes_validated: number;
};

type WorkflowNode = {
  id: string;
  node_type: string;
  parameters?: Record<string, any>;
  disabled?: boolean;
};

// ─── Sugerencias de node_type por Levenshtein ─────────────────────────────────

function levenshteinDist(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, (_, i) =>
    Array.from({ length: n + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0))
  );
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] =
        a[i - 1] === b[j - 1]
          ? dp[i - 1][j - 1]
          : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[m][n];
}

function suggestNodeTypes(nodeType: string, availableTypes: string[]): string[] {
  return availableTypes
    .filter(
      (t) =>
        t.includes(nodeType) ||
        nodeType.includes(t) ||
        levenshteinDist(t, nodeType) <= 3
    )
    .slice(0, 5);
}

// ─── Status code (backward-compatible) ───────────────────────────────────────

const hasStructuralErrors = (errors: WorkflowValidationError[]): boolean =>
  errors.some((e) => e.error === "invalid_structure");

export function getWorkflowValidationStatusCode(
  result: WorkflowValidationResult
): 200 | 400 {
  return result.valid ? 200 : 400;
}

// ─── Función principal ────────────────────────────────────────────────────────

export async function validateWorkflowCode(
  workflow_code: any
): Promise<WorkflowValidationResult> {
  const errors: WorkflowValidationError[] = [];

  // 1. Validar estructura básica
  if (!workflow_code || !Array.isArray(workflow_code.nodes)) {
    return {
      valid: false,
      errors: [
        {
          node_id: "",
          node_type: "",
          error: "invalid_structure",
          detail: "workflow_code debe contener un array 'nodes'.",
        },
      ],
      nodes_validated: 0,
    };
  }

  const nodes = workflow_code.nodes as WorkflowNode[];
  const edges = workflow_code.edges || [];

  // Validar que cada nodo tenga id y node_type antes de continuar
  for (const node of nodes) {
    if (!node?.id) {
      errors.push({
        node_id: "unknown",
        node_type: "",
        error: "invalid_structure",
        detail: "Un nodo no tiene campo 'id'. Todos los nodos deben tener un ID único.",
      });
    }
    if (!node?.node_type) {
      errors.push({
        node_id: node?.id || "unknown",
        node_type: "",
        error: "invalid_structure",
        detail: `Nodo '${node?.id || "unknown"}': falta el campo 'node_type'.`,
      });
    }
  }

  if (hasStructuralErrors(errors)) {
    return { valid: false, errors, nodes_validated: 0 };
  }

  // 1b. Validate execution_config.triggers
  const execConfig = workflow_code.execution_config;
  if (execConfig && typeof execConfig === "object") {
    const triggers = execConfig.triggers;
    if (triggers && typeof triggers === "object") {
      const VALID_TRIGGERS = ["http_api", "webhook", "schedule"];
      const invalidTriggers = Object.keys(triggers).filter((t) => !VALID_TRIGGERS.includes(t));
      if (invalidTriggers.length > 0) {
        errors.push({
          node_id: "_execution_config",
          node_type: "trigger",
          error: "invalid_parameter",
          detail: `Invalid trigger type(s): ${invalidTriggers.join(", ")}. Valid triggers: ${VALID_TRIGGERS.join(", ")}. There is no 'manual' trigger.`,
        });
      }

      // Ensure at least one trigger is enabled
      const hasEnabled = VALID_TRIGGERS.some(
        (t) => triggers[t] && triggers[t].enabled === true
      );
      if (!hasEnabled && invalidTriggers.length === 0) {
        errors.push({
          node_id: "_execution_config",
          node_type: "trigger",
          error: "parameter_missing",
          detail: `No trigger is enabled. At least one trigger must be enabled (http_api, webhook, or schedule).`,
        });
      }

      // 1c. Validate http_api auth_mode
      if (triggers.http_api && triggers.http_api.enabled === true) {
        const authMode = triggers.http_api.auth_mode;
        const VALID_AUTH_MODES = ["jwt", "api_key", "service_role", "public"];
        if (!authMode) {
          errors.push({
            node_id: "_execution_config",
            node_type: "trigger",
            error: "parameter_missing",
            detail: `HTTP API trigger is enabled but 'auth_mode' is missing. Required: ${VALID_AUTH_MODES.join(", ")}.`,
          });
        } else if (!VALID_AUTH_MODES.includes(authMode)) {
          errors.push({
            node_id: "_execution_config",
            node_type: "trigger",
            error: "invalid_parameter",
            detail: `Invalid auth_mode '${authMode}' for HTTP API. Valid modes: ${VALID_AUTH_MODES.join(", ")}.`,
          });
        }
      }
    }
  }

  // 2. Validar topología del grafo
  const graphResult = validateGraph(nodes, edges);
  errors.push(...graphResult.errors);

  // Si hay ciclos u otros errores estructurales de grafo no podemos continuar
  if (hasStructuralErrors(errors)) {
    return { valid: false, errors, nodes_validated: 0 };
  }

  // 3. Determinar orden de ejecución topológico
  // Si el grafo tiene orden calculado lo usamos; si no (grafo sin edges, 1 nodo), usamos orden original
  const executionOrder =
    graphResult.topologicalOrder.length > 0
      ? graphResult.topologicalOrder
      : nodes.map((n) => n.id);

  const availableTypes = Array.from(NODE_REGISTRY.keys());
  const allNodeIds = new Set<string>(nodes.map((n) => n.id));
  const executedNodeIds = new Set<string>(); // nodos que "ya ejecutaron" en el dry-run
  const nodeMap = new Map<string, WorkflowNode>(nodes.map((n) => [n.id, n]));
  const inputProperties = extractWorkflowInputProperties(
    workflow_code && typeof workflow_code === "object"
      ? (workflow_code as Record<string, unknown>)
      : {},
  );
  const nodeValidationContext = {
    inputProperties,
    allNodeIds,
    executedNodeIds,
  };

  let nodesValidated = 0;

  // 4. Validar cada nodo en orden topológico
  for (const nodeId of executionOrder) {
    const node = nodeMap.get(nodeId);
    if (!node) continue;

    // Los nodos deshabilitados se marcan como ejecutados pero no se validan
    if (node.disabled) {
      executedNodeIds.add(nodeId);
      continue;
    }

    const nodeType: string = node.node_type;

    // 4a. Rechazar node_types falsos que son solo visuales del canvas
    const FAKE_NODE_TYPES = ["trigger_http", "start_trigger", "endpoint_input", "manual_trigger", "http_trigger"];
    if (FAKE_NODE_TYPES.includes(nodeType)) {
      errors.push({
        node_id: nodeId,
        node_type: nodeType,
        error: "unknown_node_type",
        detail: `'${nodeType}' is NOT a real node — it does not exist in the engine. `
          + `HTTP API triggers are configured in execution_config.triggers.http_api, NOT as a node. `
          + `Remove this node from the nodes array. Real trigger nodes: webhook_trigger, schedule_trigger, telegram_trigger.`,
      });
      executedNodeIds.add(nodeId);
      continue;
    }

    // 4b. Resolver nodo del registry
    const nodeDef = await resolveNode(nodeType);
    if (!nodeDef) {
      const similar = suggestNodeTypes(nodeType, availableTypes);
      errors.push({
        node_id: nodeId,
        node_type: nodeType,
        error: "unknown_node_type",
        detail: `No existe el node_type '${nodeType}'.${
          similar.length
            ? ` ¿Quisiste decir: ${similar.join(", ")}?`
            : ` Disponibles: ${availableTypes.join(", ")}`
        }`,
      });
      // Marcamos como ejecutado para no generar errores en cascada en nodos posteriores
      executedNodeIds.add(nodeId);
      continue;
    }

    // 4b. Validar parámetros del nodo (genérico, sin hardcode por tipo de nodo)
    const nodeErrors = validateNode(node, nodeDef, allNodeIds, executedNodeIds, nodeValidationContext);
    errors.push(...nodeErrors);

    // 4c. Marcar como ejecutado para que nodos posteriores puedan referenciarlo
    executedNodeIds.add(nodeId);
    nodesValidated++;
  }

  return {
    valid: errors.length === 0,
    errors,
    nodes_validated: nodesValidated,
  };
}
