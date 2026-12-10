export interface NormalizedNodeType {
  node_type: string;
  parameters: Record<string, any>;
  operation?: "if" | "branch" | "return_response";
  mode?: "expression" | "builder" | "if_else" | "switch";
  is_legacy: boolean;
}

const LEGACY_PREFIXES = ["core.", "logic."];
const LEGACY_NODE_TYPES = new Set(["if", "branch", "switch", "return_response"]);

export function stripLegacyNodeTypePrefix(nodeType?: string): string {
  if (!nodeType) return "";
  let clean = nodeType;
  for (const prefix of LEGACY_PREFIXES) {
    if (clean.startsWith(prefix)) {
      clean = clean.slice(prefix.length);
    }
  }
  return clean;
}

export function normalizeNodeTypeAndParameters(
  rawNodeType?: string,
  rawParameters?: Record<string, any>,
): NormalizedNodeType {
  const parameters = { ...(rawParameters || {}) };
  const raw = (rawNodeType || "").trim();

  if (raw === "logic") {
    const operation = parameters.operation as NormalizedNodeType["operation"];
    let mode = parameters.mode as NormalizedNodeType["mode"];
    if (operation === "if" && !mode) {
      mode = "expression";
      parameters.mode = mode;
    }
    if (operation === "branch" && !mode) {
      mode = Array.isArray(parameters.cases) && parameters.cases.length > 0 ? "switch" : "if_else";
      parameters.mode = mode;
    }
    return {
      node_type: "logic",
      parameters,
      operation,
      mode,
      is_legacy: false,
    };
  }

  const isLegacy =
    LEGACY_NODE_TYPES.has(raw) ||
    LEGACY_PREFIXES.some((prefix) => raw.startsWith(prefix));

  return {
    node_type: raw,
    parameters,
    is_legacy: isLegacy,
  };
}

export function isConditionalNode(node_type?: string, parameters?: Record<string, any>): boolean {
  const normalized = normalizeNodeTypeAndParameters(node_type, parameters);
  return normalized.node_type === "logic" && (normalized.operation === "if" || normalized.operation === "branch");
}
