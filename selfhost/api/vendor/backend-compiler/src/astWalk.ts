/**
 * Shared AST walker for acorn trees. Used by compute npm bundling and Flow
 * shared-module import analysis.
 */
export function walkAst(value: unknown, visit: (node: Record<string, any>) => void): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) walkAst(item, visit);
    return;
  }
  const node = value as Record<string, any>;
  if (typeof node.type === "string") visit(node);
  for (const [key, child] of Object.entries(node)) {
    if (key === "start" || key === "end" || key === "loc") continue;
    walkAst(child, visit);
  }
}
