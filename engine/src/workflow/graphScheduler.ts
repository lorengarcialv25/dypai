import { WorkflowContext } from "./context";
import { stepExecutor, summarizeResult } from "./stepExecutor";
import { getSettings } from "../core/config";
import { logger } from "../core/logger";
import { userLogWorkflow } from "../core/userLog";
import { normalizeNodeTypeAndParameters } from "./nodeTypeNormalizer";
import { debugEventBus } from "../core/debugEventBus";
import { sanitizeStack } from "../core/sanitize";
import { redactSecrets } from "../core/redact-secrets";
import { enrichEngineError } from "./error-enrichment";

export interface NodeConfig {
  id: string;
  node_type: string;
  parameters: Record<string, any>;
  label?: string;
  variable?: string;
  disabled?: boolean;
  is_return?: boolean;
}

export interface EdgeConfig {
  source: string;
  target: string;
  source_handle?: string;
}

export interface GraphConfig {
  nodes: NodeConfig[];
  edges: EdgeConfig[];
  on_error?: "stop" | "continue";
}

export class GraphScheduler {
  private executedNodes: Set<string> = new Set();
  private skippedNodes: Set<string> = new Set();
  /** Per-node count of incoming edges resolved via an EXECUTED predecessor. */
  private liveCount: Record<string, number> = {};
  private nodeMap: Map<string, NodeConfig>;
  private adj: Map<string, { target: string; edge: EdgeConfig }[]> = new Map();

  constructor(
    private graph: GraphConfig,
    private context: WorkflowContext
  ) {
    this.nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
    
    // Construir mapa de adyacencia
    for (const node of graph.nodes) {
      this.adj.set(node.id, []);
    }
    for (const edge of graph.edges) {
      if (this.adj.has(edge.source)) {
        this.adj.get(edge.source)!.push({ target: edge.target, edge });
      }
    }
  }

  public async run(stopAtNode?: string): Promise<any> {
    const settings = getSettings();
    const maxSteps = Number(settings.MAX_WORKFLOW_STEPS ?? 1000);
    let executedSteps = 0;
    const inDegree: Record<string, number> = {};
    for (const node of this.graph.nodes) inDegree[node.id] = 0;
    for (const edge of this.graph.edges) {
      if (inDegree[edge.target] !== undefined) inDegree[edge.target]++;
    }

    const readyQueue: string[] = this.graph.nodes
      .filter((n) => inDegree[n.id] === 0)
      .map((n) => n.id);

    if (readyQueue.length === 0 && this.graph.nodes.length > 0) {
      const fallbackId = this.graph.nodes[0].id;
      readyQueue.push(fallbackId);
    }

    let lastResult: any = null;

    while (readyQueue.length > 0) {
      this.context.throwIfAborted();

      const nodeId = readyQueue.shift()!;
      if (this.executedNodes.has(nodeId) || this.skippedNodes.has(nodeId)) continue;

      const node = this.nodeMap.get(nodeId);
      if (!node || node.disabled) {
        this.executedNodes.add(nodeId);
        this.propagateCompletion(nodeId, inDegree, readyQueue);
        continue;
      }

      try {
        this.context.throwIfAborted();
        executedSteps += 1;
        if (maxSteps > 0 && executedSteps > maxSteps) {
          userLogWorkflow.stepLimitExceeded(maxSteps);
          throw new Error(`Workflow excedió el límite de ${maxSteps} pasos.`);
        }

        const executionId = this.context.currentUser?.execution_id;
        const nodeLabel = node.label || node.node_type || nodeId;
        if (executionId) {
          void debugEventBus.emit({
            execution_id: executionId,
            type: "node_started",
            node_id: nodeId,
            node_type: node.node_type,
            node_label: nodeLabel,
            msg: `Node '${nodeLabel}' started`,
            payload: {
              node_type: node.node_type,
              node_label: nodeLabel,
            },
          }, { debug: this.context.debug === true });
        }

        const nodeStartedAt = Date.now();
        const result = await this.executeNode(node);
        lastResult = result;
        this.executedNodes.add(nodeId);

        if (executionId) {
          void debugEventBus.emit({
            execution_id: executionId,
            type: "node_completed",
            node_id: nodeId,
            node_type: node.node_type,
            node_label: nodeLabel,
            msg: `Node '${nodeLabel}' completed`,
            payload: {
              node_type: node.node_type,
              node_label: nodeLabel,
              duration_ms: Date.now() - nodeStartedAt,
              ...summarizeResult(result),
            },
          }, { debug: this.context.debug === true });
        }

        // Ejecución parcial: parar después de ejecutar el nodo objetivo
        if (stopAtNode && nodeId === stopAtNode) {
          return result;
        }

        // Control de flujo: stop
        if (result && result.__workflow_control__ === "stop") {
          return result.response || result;
        }

        // Si es nodo de retorno
        if (node.is_return) return result;

        this.scheduleNextNodes(node, result, inDegree, readyQueue);
      } catch (error: any) {
        if (this.context.isAborted()) {
          throw error;
        }

        logger.error(`Workflow error in step ${nodeId}`, error);

        const executionId = this.context.currentUser?.execution_id;
        const nodeLabel = node.label || node.node_type || nodeId;
        if (executionId) {
          const isDebug = this.context.debug === true;
          // Debug-only enrichments: sanitized stack + frozen failure snapshot.
          // Guarded so production paths pay zero cost (no stack sanitization,
          // no deep-clone of nodes_results/nodes_inputs).
          const secrets = this.context.secretSources();
          const safeMessage = redactSecrets(String(error?.message ?? ""), secrets);
          const errorStack = isDebug ? redactSecrets(sanitizeStack(error?.stack), secrets) : undefined;
          // Copia redactada: ni secretos del proyecto ni credenciales
          // resueltas salen en la traza de fallo (DYP-348).
          const failureSnapshot = isDebug
            ? {
                nodes_results: redactSecrets(this.context.nodesResults, this.context.secretSources()),
                nodes_inputs: redactSecrets(this.context.nodesInputs, this.context.secretSources()),
              }
            : undefined;

          // Enrich the raw error with category + actionable fix_hint based on
          // pattern matching (Postgres errors, HTTP errors, agent errors, etc).
          // Always safe — pass-through if no pattern matches.
          const enriched = enrichEngineError(error.message, { nodeType: node.node_type, nodeId });

          void debugEventBus.emit({
            execution_id: executionId,
            type: "node_failed",
            node_id: nodeId,
            node_type: node.node_type,
            node_label: nodeLabel,
            error: safeMessage,
            error_type: error?.name || "Error",
            msg: `Node '${nodeLabel}' failed: ${safeMessage}`,
            payload: {
              node_type: node.node_type,
              node_label: nodeLabel,
            },
            ...(errorStack ? { error_stack: errorStack } : {}),
            ...(enriched.fix_hint ? { fix_hint: enriched.fix_hint } : {}),
            ...(enriched.category ? { error_category: enriched.category } : {}),
            ...(failureSnapshot ? { failure_snapshot: failureSnapshot } : {}),
          }, { debug: this.context.debug === true, secrets });
        }

        if (this.graph.on_error === "stop") throw error;
        this.propagateCompletion(nodeId, inDegree, readyQueue);
      }
    }

    return lastResult;
  }

  private async executeNode(node: NodeConfig): Promise<any> {
    const normalized = normalizeNodeTypeAndParameters(node.node_type, node.parameters);
    if (normalized.is_legacy) {
      throw new Error(
        `Legacy node_type '${node.node_type}' is no longer supported. Use canonical format: node_type='logic' with parameters.operation/mode.`,
      );
    }
    return await stepExecutor.executeStep({
      node_type: normalized.node_type || node.node_type,
      parameters: normalized.parameters || node.parameters,
      id: node.id,
      label: node.label,
      variable: node.variable
    }, this.context);
  }

  private scheduleNextNodes(node: NodeConfig, result: any, inDegree: Record<string, number>, readyQueue: string[]) {
    const edges = this.adj.get(node.id) || [];
    const normalized = normalizeNodeTypeAndParameters(node.node_type, node.parameters);
    const cleanType = normalized.node_type;
    const operation = normalized.operation;
    const mode = normalized.mode;

    if (cleanType === "logic" && (operation === "if" || (operation === "branch" && mode === "if_else"))) {

      const isTrue = result.condition;
      const handle = isTrue ? "true" : "false";

      for (const { target, edge } of edges) {
        const taken = edge.source_handle === handle || (!edge.source_handle && handle === "true");
        // Not-taken branches resolve as a SKIP (not silently dropped) so a
        // downstream fan-in node can still become ready via its taken path.
        this.resolveEdge(target, taken, inDegree, readyQueue);
      }

      this.emitBranchDecided(node, {
        branch_type: "if_else",
        condition_result: !!isTrue,
        path_taken: handle,
      });
    } else if (cleanType === "logic" && operation === "branch" && mode === "switch") {

      const switchValue = result.switch;
      const cases = normalized.parameters?.cases || [];
      let matchedHandle: string | null = null;
      let matchedIndex = -1;

      for (let i = 0; i < cases.length; i++) {
        const c = cases[i];
        if (c.condition) {
          if (this.context.resolvePlaceholders(c.condition) === true) {
            matchedHandle = `case_${i}`;
            matchedIndex = i;
            break;
          }
        } else if (c.value !== undefined) {
          if (String(c.value) === String(switchValue)) {
            matchedHandle = `case_${i}`;
            matchedIndex = i;
            break;
          }
        }
      }

      if (!matchedHandle) matchedHandle = "default";

      for (const { target, edge } of edges) {
        const taken = edge.source_handle === matchedHandle || (!edge.source_handle && matchedHandle === "default");
        this.resolveEdge(target, taken, inDegree, readyQueue);
      }

      this.emitBranchDecided(node, {
        branch_type: "switch",
        switch_value: switchValue,
        matched_case_index: matchedIndex,
        path_taken: matchedHandle,
      });
    } else {
      for (const { target } of edges) {
        this.resolveEdge(target, true, inDegree, readyQueue);
      }
    }
  }

  /**
   * Emits a branch_decided event so the debug trace can reconstruct *why*
   * a specific branch was taken (vs. inferring it from which nodes executed).
   * Guarded by context.debug — zero cost in production.
   */
  private emitBranchDecided(node: NodeConfig, payload: Record<string, any>): void {
    if (this.context.debug !== true) return;
    const executionId = this.context.currentUser?.execution_id;
    if (!executionId) return;
    const nodeLabel = node.label || node.node_type || node.id;
    void debugEventBus.emit({
      execution_id: executionId,
      type: "branch_decided",
      node_id: node.id,
      node_type: node.node_type,
      node_label: nodeLabel,
      msg: `Branch decided at '${nodeLabel}' → ${payload.path_taken}`,
      payload,
    }, { debug: true });
  }

  /**
   * Resolve one incoming edge of `targetId`. `executed=true` means the source
   * ran and this edge is on a taken path; `false` means the source was skipped
   * or this is a not-taken branch edge. A node becomes ready (executes) once ALL
   * its incoming edges are resolved AND at least one was executed; if every
   * incoming edge resolved as a skip, the node itself is skipped and the skip
   * cascades downstream. This is what lets a fan-in / convergence node after an
   * if/branch run via its taken path instead of being silently dropped.
   */
  private resolveEdge(targetId: string, executed: boolean, inDegree: Record<string, number>, readyQueue: string[]) {
    if (inDegree[targetId] === undefined) return;
    inDegree[targetId]--;
    if (executed) this.liveCount[targetId] = (this.liveCount[targetId] || 0) + 1;
    if (inDegree[targetId] > 0) return;
    if (this.executedNodes.has(targetId) || this.skippedNodes.has(targetId)) return;
    if ((this.liveCount[targetId] || 0) > 0) {
      readyQueue.push(targetId);
    } else {
      this.skipNode(targetId, inDegree, readyQueue);
    }
  }

  /** Mark a node as skipped (no taken path reaches it) and cascade the skip. */
  private skipNode(nodeId: string, inDegree: Record<string, number>, readyQueue: string[]) {
    if (this.skippedNodes.has(nodeId) || this.executedNodes.has(nodeId)) return;
    this.skippedNodes.add(nodeId);
    for (const { target } of this.adj.get(nodeId) || []) {
      this.resolveEdge(target, false, inDegree, readyQueue);
    }
  }

  private propagateCompletion(nodeId: string, inDegree: Record<string, number>, readyQueue: string[]) {
    // Disabled nodes and on-error="continue" propagate as a completed (live)
    // step so downstream nodes keep running — preserves prior behavior.
    for (const { target } of this.adj.get(nodeId) || []) {
      this.resolveEdge(target, true, inDegree, readyQueue);
    }
  }
}
