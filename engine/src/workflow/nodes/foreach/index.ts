import { defineNode } from "../types";
import type { NodeExecutionContext, NodeValidationIssue } from "../types";
import { evaluateExpression } from "../../../core/sandbox";

// ─── Node Definition ──────────────────────────────────────────────

export const ForEachNode = defineNode({
  type: "foreach",
  displayName: "ForEach / Loop",
  description: "Iterate over an array, executing the loop body for each item. Returns the collected results.",
  icon: "lucide:repeat",
  color: "#8b5cf6",
  version: "0.0.1",
  category: "Logic",
  callableByAgent: false,

  parameters: [
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      required: true,
      default: "foreach",
      options: [
        { name: "For Each", value: "foreach", description: "Iterate over each item in an array." },
        { name: "Map", value: "map", description: "Transform each item and return the new array." },
        { name: "Generate Range", value: "range", description: "Generate a numeric sequence." },
        { name: "Batch Split", value: "batch", description: "Split an array into batches of N items." },
      ],
      visibility: "both",
    },

    // ── ForEach / Map ──
    {
      name: "items",
      displayName: "Items",
      type: "json",
      description: "Array to iterate over. Can reference previous node output with ${...} placeholders.",
      typeOptions: { widget: "json_editor" },
      displayOptions: { show: { operation: ["foreach", "map", "batch"] } },
      visibility: "both",
    },

    // ── Map: expression ──
    {
      name: "expression",
      displayName: "Map Expression",
      type: "string",
      description: "JavaScript-like expression applied to each item. Use 'item' for current value and 'index' for position. E.g.: { ...item, processed: true }",
      placeholder: "{ ...item, processed: true }",
      typeOptions: { widget: "code_editor", language: "javascript", rows: 5 },
      renderMode: "raw",
      displayOptions: { show: { operation: ["map"] } },
      visibility: "both",
    },

    // ── Range ──
    {
      name: "range_start",
      displayName: "Start",
      type: "number",
      default: 0,
      displayOptions: { show: { operation: ["range"] } },
      visibility: "both",
    },
    {
      name: "range_end",
      displayName: "End (exclusive)",
      type: "number",
      default: 10,
      displayOptions: { show: { operation: ["range"] } },
      visibility: "both",
    },
    {
      name: "range_step",
      displayName: "Step",
      type: "number",
      default: 1,
      displayOptions: { show: { operation: ["range"] } },
      visibility: "both",
    },

    // ── Batch ──
    {
      name: "batch_size",
      displayName: "Batch Size",
      type: "number",
      default: 10,
      description: "Number of items per batch.",
      displayOptions: { show: { operation: ["batch"] } },
      visibility: "both",
    },

    // ── Common options ──
    {
      name: "limit",
      displayName: "Max Iterations",
      type: "number",
      default: 1000,
      description: "Safety limit to prevent infinite loops.",
      visibility: "both",
    },
  ],

  validate: (params: Record<string, any>): NodeValidationIssue[] => {
    const issues: NodeValidationIssue[] = [];
    const { operation, range_step, batch_size, limit } = params;

    // ── range: step no puede ser 0 (loop infinito) ────────────────────────────
    if (operation === "range") {
      const step = range_step ?? 1;
      const hasPlaceholder = typeof range_step === "string" && range_step.includes("${");
      if (!hasPlaceholder && step === 0) {
        issues.push({
          error: "invalid_parameter",
          detail: "'Step' no puede ser 0 — causaría un bucle infinito.",
        });
      }
    }

    // ── batch: batch_size debe ser > 0 ───────────────────────────────────────
    if (operation === "batch") {
      const size = batch_size ?? 10;
      const hasPlaceholder = typeof batch_size === "string" && batch_size.includes("${");
      if (!hasPlaceholder && typeof size === "number" && size <= 0) {
        issues.push({
          error: "invalid_parameter",
          detail: "'Batch Size' debe ser mayor que 0.",
        });
      }
    }

    // ── limit: entre 1 y 10000 ────────────────────────────────────────────────
    if (limit !== undefined && limit !== null) {
      const hasPlaceholder = typeof limit === "string" && limit.includes("${");
      if (!hasPlaceholder && typeof limit === "number" && (limit < 1 || limit > 10000)) {
        issues.push({
          error: "invalid_parameter",
          detail: "'Max Iterations' debe estar entre 1 y 10000.",
        });
      }
    }

    return issues;
  },

  run: async (ctx: NodeExecutionContext) => {
    const { operation, items, expression, limit: maxIterations } = ctx.input;
    const safeLimit = Math.min(Math.max(maxIterations || 1000, 1), 10000);

    switch (operation) {
      // ── ForEach: return items as-is with index metadata ──
      case "foreach": {
        const arr = resolveArray(items);
        const results: any[] = [];

        for (let i = 0; i < Math.min(arr.length, safeLimit); i++) {
          results.push({
            item: arr[i],
            index: i,
            is_first: i === 0,
            is_last: i === arr.length - 1,
          });
        }

        return { items: results, total: arr.length, processed: results.length };
      }

      // ── Map: transform each item with a simple expression ──
      case "map": {
        const arr = resolveArray(items);
        if (!expression) return { items: arr, total: arr.length };

        const results: any[] = [];
        for (let i = 0; i < Math.min(arr.length, safeLimit); i++) {
          const item = arr[i];
          const index = i;

          try {
            // Simple key extraction / transformation
            const transformed = evaluateMapExpression(expression, item, index);
            results.push(transformed);
          } catch (err: any) {
            results.push({ __error: err.message, __index: i, __original: item });
          }
        }

        return { items: results, total: arr.length, processed: results.length };
      }

      // ── Range: generate numeric array ──
      case "range": {
        const start = ctx.input.range_start ?? 0;
        const end = ctx.input.range_end ?? 10;
        const step = ctx.input.range_step ?? 1;

        if (step === 0) throw new Error("Step cannot be zero.");

        const items: number[] = [];
        if (step > 0) {
          for (let i = start; i < end && items.length < safeLimit; i += step) {
            items.push(i);
          }
        } else {
          for (let i = start; i > end && items.length < safeLimit; i += step) {
            items.push(i);
          }
        }

        return { items, total: items.length };
      }

      // ── Batch: split array into chunks ──
      case "batch": {
        const arr = resolveArray(items);
        const batchSize = Math.max(ctx.input.batch_size || 10, 1);
        const batches: any[][] = [];

        for (let i = 0; i < arr.length; i += batchSize) {
          batches.push(arr.slice(i, i + batchSize));
        }

        return { batches, total_items: arr.length, total_batches: batches.length, batch_size: batchSize };
      }

      default:
        throw new Error(`Unknown ForEach operation: ${operation}`);
    }
  },
});

// ─── Helpers ──────────────────────────────────────────────────────

function resolveArray(value: any): any[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed;
    } catch { /* ignore */ }
  }
  if (value != null) return [value];
  return [];
}

function evaluateMapExpression(expr: string, item: any, index: number): any {
  // Simple dot-path extraction: "item.name", "item.id" — fast path, no sandbox needed
  const dotPathMatch = expr.match(/^item\.(\w+(?:\.\w+)*)$/);
  if (dotPathMatch) {
    const parts = dotPathMatch[1].split(".");
    let current = item;
    for (const part of parts) {
      if (current == null) return undefined;
      current = current[part];
    }
    return current;
  }

  // Sandboxed expression evaluation (Level 1 security)
  return evaluateExpression(
    expr,
    { item, index },
    ["item", "index"],
    [item, index],
  );
}
