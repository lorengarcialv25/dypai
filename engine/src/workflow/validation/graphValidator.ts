/**
 * graphValidator.ts
 *
 * Responsabilidad única: validar la TOPOLOGÍA del grafo de workflow.
 * No sabe nada de parámetros ni de nodos concretos — solo estructura de grafo.
 *
 * Detecta:
 *  - IDs de nodo duplicados
 *  - Edges que referencian nodos inexistentes
 *  - Ciclos (DFS)
 *  - Nodos completamente aislados (sin edges y no son entry point único)
 *  - source_handle inválidos en nodos de lógica condicional
 */

import type { WorkflowValidationError } from "./workflowValidator";
import { normalizeNodeTypeAndParameters } from "../nodeTypeNormalizer";

export interface NodeRaw {
  id: string;
  node_type: string;
  parameters?: Record<string, any>;
  disabled?: boolean;
}

export interface EdgeRaw {
  source: string;
  target: string;
  source_handle?: string;
}

export interface GraphValidationResult {
  errors: WorkflowValidationError[];
  /** Orden topológico BFS de los nodos (excluyendo deshabilitados). Vacío si hay ciclos. */
  topologicalOrder: string[];
  /** IDs de nodos con in_degree=0 (entry points) */
  entryPoints: string[];
}

// ─── Detección de ciclos ───────────────────────────────────────────────────────

function detectCycles(
  nodeIds: Set<string>,
  adj: Map<string, string[]>
): string[][] {
  const visited = new Set<string>();
  const inStack = new Set<string>();
  const cycles: string[][] = [];

  function dfs(nodeId: string, path: string[]) {
    visited.add(nodeId);
    inStack.add(nodeId);
    path.push(nodeId);

    for (const neighbor of adj.get(nodeId) || []) {
      if (!nodeIds.has(neighbor)) continue;
      if (!visited.has(neighbor)) {
        dfs(neighbor, path);
      } else if (inStack.has(neighbor)) {
        // Encontramos un ciclo — extraemos el segmento cíclico
        const cycleStart = path.indexOf(neighbor);
        cycles.push([...path.slice(cycleStart), neighbor]);
      }
    }

    path.pop();
    inStack.delete(nodeId);
  }

  for (const nodeId of nodeIds) {
    if (!visited.has(nodeId)) {
      dfs(nodeId, []);
    }
  }

  return cycles;
}

// ─── Orden topológico BFS (Kahn's algorithm) ──────────────────────────────────

function topologicalSort(
  nodes: NodeRaw[],
  adj: Map<string, string[]>,
  inDegree: Map<string, number>
): string[] {
  const queue: string[] = [];
  const order: string[] = [];

  for (const [nodeId, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(nodeId);
  }

  while (queue.length > 0) {
    const nodeId = queue.shift()!;
    order.push(nodeId);

    for (const neighbor of adj.get(nodeId) || []) {
      const newDeg = (inDegree.get(neighbor) ?? 1) - 1;
      inDegree.set(neighbor, newDeg);
      if (newDeg <= 0) queue.push(neighbor);
    }
  }

  return order;
}

// ─── Validación de source_handle ──────────────────────────────────────────────

function isConditionalNode(node: NodeRaw): boolean {
  const normalized = normalizeNodeTypeAndParameters(node.node_type, node.parameters);
  return normalized.node_type === "logic" && (normalized.operation === "if" || normalized.operation === "branch");
}

function validateEdgeHandles(
  nodes: NodeRaw[],
  edges: EdgeRaw[],
  errors: WorkflowValidationError[]
) {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));

  for (const edge of edges) {
    const sourceNode = nodeMap.get(edge.source);
    if (!sourceNode || !edge.source_handle) continue;

    if (!isConditionalNode(sourceNode)) continue;

    const normalized = normalizeNodeTypeAndParameters(sourceNode.node_type, sourceNode.parameters);
    const op = normalized.operation;
    const mode = normalized.mode;

    if (op === "if" || (op === "branch" && mode === "if_else")) {
      const validHandles = new Set(["true", "false"]);
      if (!validHandles.has(edge.source_handle)) {
        errors.push({
          node_id: edge.source,
          node_type: sourceNode.node_type,
          error: "invalid_edge",
          detail: `source_handle '${edge.source_handle}' inválido para nodo if/else. Válidos: true, false.`,
        });
      }
    } else if (op === "branch" && mode === "switch") {
      const cases: any[] = normalized.parameters?.cases || [];
      const validHandles = new Set([
        ...cases.map((_, i) => `case_${i}`),
        "default",
      ]);
      if (!validHandles.has(edge.source_handle)) {
        errors.push({
          node_id: edge.source,
          node_type: sourceNode.node_type,
          error: "invalid_edge",
          detail: `source_handle '${edge.source_handle}' inválido para nodo switch. Válidos: ${[...validHandles].join(", ")}.`,
        });
      }
    }
  }
}

function validateLegacyNodeTypes(
  nodes: NodeRaw[],
  errors: WorkflowValidationError[]
) {
  for (const node of nodes) {
    const normalized = normalizeNodeTypeAndParameters(node.node_type, node.parameters);
    if (!normalized.is_legacy) continue;
    errors.push({
      node_id: node.id,
      node_type: node.node_type,
      error: "invalid_structure",
      detail:
        `Legacy node_type '${node.node_type}' is not supported. ` +
        `Use canonical format: node_type='logic' with parameters.operation/mode.`,
    });
  }
}

// ─── Función principal ─────────────────────────────────────────────────────────

export function validateGraph(
  nodes: NodeRaw[],
  edges: EdgeRaw[]
): GraphValidationResult {
  const errors: WorkflowValidationError[] = [];

  // 1. Detectar IDs duplicados
  const nodeIdCount = new Map<string, number>();
  for (const node of nodes) {
    const count = nodeIdCount.get(node.id) ?? 0;
    nodeIdCount.set(node.id, count + 1);
  }
  for (const [id, count] of nodeIdCount.entries()) {
    if (count > 1) {
      errors.push({
        node_id: id,
        node_type: "",
        error: "invalid_structure",
        detail: `ID de nodo duplicado: '${id}'. Cada nodo debe tener un ID único.`,
      });
    }
  }

  const nodeIds = new Set(nodes.map((n) => n.id));

  // 2. Validar que edges referencien nodos existentes
  for (const edge of edges) {
    if (edge.source && !nodeIds.has(edge.source)) {
      errors.push({
        node_id: edge.source,
        node_type: "",
        error: "invalid_edge",
        detail: `Edge source '${edge.source}' no existe en los nodos del workflow.`,
      });
    }
    if (edge.target && !nodeIds.has(edge.target)) {
      errors.push({
        node_id: edge.target,
        node_type: "",
        error: "invalid_edge",
        detail: `Edge target '${edge.target}' no existe en los nodos del workflow.`,
      });
    }
  }

  // 3. Construir grafo de adyacencia e in-degree
  const adj = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  for (const node of nodes) {
    adj.set(node.id, []);
    inDegree.set(node.id, 0);
  }
  for (const edge of edges) {
    if (nodeIds.has(edge.source) && nodeIds.has(edge.target)) {
      adj.get(edge.source)!.push(edge.target);
      inDegree.set(edge.target, (inDegree.get(edge.target) ?? 0) + 1);
    }
  }

  // 4. Detectar ciclos
  const cycles = detectCycles(nodeIds, adj);
  for (const cycle of cycles) {
    const cycleStr = cycle.join(" → ");
    errors.push({
      node_id: cycle[0],
      node_type: "",
      error: "invalid_structure",
      detail: `Ciclo detectado en el grafo: ${cycleStr}. Los workflows no pueden tener dependencias circulares.`,
    });
  }

  // 5. Calcular entry points (nodos con in_degree=0)
  const entryPoints = [...inDegree.entries()]
    .filter(([, deg]) => deg === 0)
    .map(([id]) => id);

  // 6. Detectar nodos completamente aislados (sin edges) cuando hay más de 1 nodo
  if (nodes.length > 1) {
    for (const node of nodes) {
      if (node.disabled) continue;
      const hasOutgoing = (adj.get(node.id)?.length ?? 0) > 0;
      const hasIncoming = (inDegree.get(node.id) ?? 0) > 0;
      if (!hasOutgoing && !hasIncoming) {
        errors.push({
          node_id: node.id,
          node_type: node.node_type,
          error: "invalid_structure",
          detail: `Nodo '${node.id}' (${node.node_type}) está aislado — no tiene conexiones entrantes ni salientes. Conéctalo al workflow o elimínalo.`,
        });
      }
    }
  }

  // 7. Validar source_handle en nodos condicionales
  validateEdgeHandles(nodes, edges, errors);
  // 8. Rechazar node_type legacy (migración cerrada)
  validateLegacyNodeTypes(nodes, errors);

  // 9. Calcular orden topológico (solo si no hay ciclos)
  let topologicalOrder: string[] = [];
  if (cycles.length === 0) {
    // Clonar inDegree para no mutar el original
    const inDegreeCopy = new Map(inDegree);
    topologicalOrder = topologicalSort(nodes, adj, inDegreeCopy);
  }

  return { errors, topologicalOrder, entryPoints };
}
