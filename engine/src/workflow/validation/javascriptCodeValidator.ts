/**
 * javascriptCodeValidator.ts
 *
 * Build-time checks for javascript_code nodes — catches the common footgun where
 * code reads request fields from `data` after previous nodes have run.
 */

import type { WorkflowValidationError } from "./workflowValidator";

const DATA_FIELD_READ =
  /\bdata\s*(?:\?\.)?\.\s*([a-zA-Z_][a-zA-Z0-9_]*)|\bdata\s*\[\s*["']([a-zA-Z_][a-zA-Z0-9_]*)["']\s*\]/g;

const INPUT_FIELD_READ =
  /\binput\s*(?:\?\.)?\.\s*([a-zA-Z_][a-zA-Z0-9_]*)|\binput\s*\[\s*["']([a-zA-Z_][a-zA-Z0-9_]*)["']\s*\]/g;

const NODES_FIELD_READ =
  /\bnodes\s*(?:\?\.)?\.\s*([a-zA-Z_][a-zA-Z0-9_-]*)|\bnodes\s*\[\s*["']([a-zA-Z_][a-zA-Z0-9_-]*)["']\s*\]/g;

function collectTemplateExpressions(value: unknown, out: string[] = []): string[] {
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
  }
  return out;
}

function schemaPropertyNames(schema: unknown): Set<string> {
  const names = new Set<string>();
  if (!schema || typeof schema !== "object") return names;
  const props = (schema as Record<string, unknown>).properties;
  if (props && typeof props === "object" && !Array.isArray(props)) {
    for (const key of Object.keys(props)) names.add(key);
  }
  return names;
}

/** Collect endpoint input field names from workflow_code metadata or ${input.*} placeholders. */
export function extractWorkflowInputProperties(workflowCode: Record<string, unknown>): Set<string> {
  const names = new Set<string>();

  const metadata = workflowCode.metadata;
  if (metadata && typeof metadata === "object") {
    for (const key of schemaPropertyNames((metadata as Record<string, unknown>).input_schema)) {
      names.add(key);
    }
  }

  for (const key of schemaPropertyNames(workflowCode.input_schema)) {
    names.add(key);
  }

  const nodes = Array.isArray(workflowCode.nodes) ? workflowCode.nodes : [];
  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    const params = (node as Record<string, unknown>).parameters;
    for (const expr of collectTemplateExpressions(params)) {
      const match = /^input\.([a-zA-Z_][a-zA-Z0-9_]*)/.exec(expr);
      if (match?.[1]) names.add(match[1]);
    }
  }

  return names;
}

function collectRegexMatches(code: string, regex: RegExp): Set<string> {
  const matches = new Set<string>();
  regex.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(code)) !== null) {
    const field = match[1] || match[2];
    if (field) matches.add(field);
  }
  return matches;
}

function isInputDataEmpty(inputData: unknown): boolean {
  if (inputData === undefined || inputData === null) return true;
  if (typeof inputData === "object" && !Array.isArray(inputData)) {
    return Object.keys(inputData).length === 0;
  }
  return false;
}

export function validateJavaScriptCodeNode(
  nodeId: string,
  params: Record<string, unknown>,
  context: {
    hasPredecessors: boolean;
    inputProperties: Set<string>;
    executedNodeIds: Set<string>;
    allNodeIds: Set<string>;
  },
): WorkflowValidationError[] {
  const errors: WorkflowValidationError[] = [];
  const code = typeof params.code === "string" ? params.code : "";
  if (!code.trim()) return errors;

  const dataFields = collectRegexMatches(code, DATA_FIELD_READ);
  const inputFields = collectRegexMatches(code, INPUT_FIELD_READ);
  const nodeRefs = collectRegexMatches(code, NODES_FIELD_READ);

  // Footgun: reading request fields from `data` when predecessors exist and input_data is empty.
  if (context.hasPredecessors && isInputDataEmpty(params.input_data) && dataFields.size > 0) {
    const requestLikeFields =
      context.inputProperties.size > 0
        ? [...dataFields].filter((field) => context.inputProperties.has(field))
        : [];

    if (context.inputProperties.size > 0) {
      for (const field of requestLikeFields) {
        if (inputFields.has(field)) continue;
        errors.push({
          node_id: nodeId,
          node_type: "javascript_code",
          error: "invalid_parameter",
          detail:
            `El nodo lee \`data.${field}\`, pero \`data\` es el output del nodo previo, no el request. ` +
            `Usa \`input.${field}\` (request original) o define input_data: { ${field}: "\${input.${field}}" }.`,
        });
      }
    } else if (dataFields.size > 0 && inputFields.size === 0 && nodeRefs.size === 0) {
      // No input schema available — conservative warning as non-blocking detail in error field
      // Plan: degrade to warning; WorkflowValidationError only has error severity, so skip blocking.
    }
  }

  // Optional: warn when code references unknown or not-yet-executed nodes (build-time only).
  for (const refId of nodeRefs) {
    if (!context.allNodeIds.has(refId)) {
      errors.push({
        node_id: nodeId,
        node_type: "javascript_code",
        error: "invalid_parameter",
        detail:
          `El código referencia \`nodes.${refId}\`, pero no existe un nodo con id '${refId}' en el workflow. ` +
          `IDs disponibles: ${[...context.allNodeIds].join(", ")}.`,
      });
      continue;
    }
    if (!context.executedNodeIds.has(refId)) {
      errors.push({
        node_id: nodeId,
        node_type: "javascript_code",
        error: "invalid_parameter",
        detail:
          `El código referencia \`nodes.${refId}\`, pero ese nodo no ha ejecutado todavía en este punto. ` +
          `Solo puedes leer outputs de nodos anteriores en el flujo.`,
      });
    }
  }

  return errors;
}
