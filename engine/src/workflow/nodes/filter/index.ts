import { defineNode } from "../types";
import type { NodeExecutionContext, NodeValidationIssue } from "../types";
import { evaluateExpression } from "../../../core/sandbox";

// ─── Node Definition ──────────────────────────────────────────────

export const FilterNode = defineNode({
  type: "filter",
  displayName: "Filter",
  description: "Filter arrays of data by conditions. Unlike If/Branch (control flow), this operates on data items.",
  icon: "lucide:filter",
  color: "#06b6d4",
  version: "0.0.1",
  category: "Core",

  parameters: [
    {
      name: "items",
      displayName: "Items",
      type: "json",
      description: "Array of items to filter. If empty, uses the previous node's output.",
      typeOptions: { widget: "json_editor" },
      visibility: "both",
    },
    {
      name: "mode",
      displayName: "Mode",
      type: "options",
      default: "conditions",
      options: [
        { name: "Conditions", value: "conditions", description: "Visual condition builder." },
        { name: "Expression", value: "expression", description: "Custom filter expression." },
      ],
      visibility: "both",
    },

    // ── Conditions mode ──
    {
      name: "conditions",
      displayName: "Conditions",
      type: "json",
      description: "Array of conditions. Each: { field, operator, value }. Operators: eq, neq, gt, gte, lt, lte, contains, not_contains, starts_with, ends_with, is_empty, is_not_empty, exists, not_exists.",
      typeOptions: { widget: "json_editor" },
      displayOptions: { show: { mode: ["conditions"] } },
      visibility: "both",
    },
    {
      name: "combine",
      displayName: "Combine",
      type: "options",
      default: "all",
      options: [
        { name: "All conditions (AND)", value: "all" },
        { name: "Any condition (OR)", value: "any" },
      ],
      displayOptions: { show: { mode: ["conditions"] } },
      visibility: "both",
    },

    // ── Expression mode ──
    {
      name: "expression",
      displayName: "Filter Expression",
      type: "string",
      description: "Expression that returns true to keep the item. Use 'item' for current value. E.g.: item.status === 'active'",
      placeholder: "item.age > 18 && item.active === true",
      typeOptions: { widget: "code_editor", language: "javascript", rows: 3 },
      renderMode: "raw",
      displayOptions: { show: { mode: ["expression"] } },
      visibility: "both",
    },

    // ── Options ──
    {
      name: "return_discarded",
      displayName: "Return Discarded Items",
      type: "boolean",
      default: false,
      description: "Also return items that didn't match in a separate 'discarded' array.",
      visibility: "both",
    },
    {
      name: "limit",
      displayName: "Max Results",
      type: "number",
      default: 0,
      description: "Limit number of matching results. 0 = no limit.",
      visibility: "both",
    },
  ],

  validate: (params: Record<string, any>): NodeValidationIssue[] => {
    const issues: NodeValidationIssue[] = [];
    const { mode, expression } = params;

    // ── expression: requiere expresión no vacía ───────────────────────────────
    if (mode === "expression") {
      const hasPlaceholder = typeof expression === "string" && expression.includes("${");
      if (!expression || (typeof expression === "string" && !expression.trim() && !hasPlaceholder)) {
        issues.push({
          error: "parameter_missing",
          detail: "'Filter Expression' es obligatoria cuando mode=expression. Ej: item.active === true",
        });
      }
    }

    return issues;
  },

  run: async (ctx: NodeExecutionContext) => {
    const { mode, combine, expression, return_discarded, limit } = ctx.input;

    // Resolve items
    let items = ctx.input.items;
    if (!items || (Array.isArray(items) && items.length === 0)) {
      const nodeResults = ctx.context.nodesResults;
      if (nodeResults && Object.keys(nodeResults).length > 0) {
        const lastResult = Object.values(nodeResults).pop();
        items = Array.isArray(lastResult) ? lastResult : lastResult?.items ?? lastResult?.data ?? [];
      }
    }

    const arr = resolveArray(items);
    const kept: any[] = [];
    const discarded: any[] = [];
    const maxResults = limit && limit > 0 ? limit : Infinity;

    for (const item of arr) {
      if (kept.length >= maxResults) {
        discarded.push(item);
        continue;
      }

      let matches: boolean;

      if (mode === "expression" && expression) {
        try {
          matches = !!evaluateExpression(
            expression,
            { item },
            ["item"],
            [item],
          );
        } catch {
          matches = false;
        }
      } else {
        // Conditions mode
        const conditions = resolveConditions(ctx.input.conditions);
        if (conditions.length === 0) {
          matches = true;
        } else {
          const results = conditions.map((c) => evaluateCondition(item, c));
          matches = combine === "any" ? results.some(Boolean) : results.every(Boolean);
        }
      }

      if (matches) {
        kept.push(item);
      } else {
        discarded.push(item);
      }
    }

    if (return_discarded) {
      return { kept, discarded, total: arr.length, kept_count: kept.length, discarded_count: discarded.length };
    }

    return kept;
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

interface FilterCondition {
  field: string;
  operator: string;
  value?: any;
}

function resolveConditions(raw: any): FilterCondition[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    } catch { /* ignore */ }
  }
  return [];
}

function getFieldValue(item: any, field: string): any {
  if (!field || item == null) return undefined;
  const parts = field.split(".");
  let current = item;
  for (const part of parts) {
    if (current == null) return undefined;
    current = current[part];
  }
  return current;
}

function evaluateCondition(item: any, condition: FilterCondition): boolean {
  const fieldValue = getFieldValue(item, condition.field);
  const compareValue = condition.value;

  switch (condition.operator) {
    case "eq":
      return fieldValue == compareValue;
    case "neq":
      return fieldValue != compareValue;
    case "gt":
      return Number(fieldValue) > Number(compareValue);
    case "gte":
      return Number(fieldValue) >= Number(compareValue);
    case "lt":
      return Number(fieldValue) < Number(compareValue);
    case "lte":
      return Number(fieldValue) <= Number(compareValue);
    case "contains":
      return String(fieldValue ?? "").includes(String(compareValue));
    case "not_contains":
      return !String(fieldValue ?? "").includes(String(compareValue));
    case "starts_with":
      return String(fieldValue ?? "").startsWith(String(compareValue));
    case "ends_with":
      return String(fieldValue ?? "").endsWith(String(compareValue));
    case "is_empty":
      return fieldValue == null || fieldValue === "" || (Array.isArray(fieldValue) && fieldValue.length === 0);
    case "is_not_empty":
      return fieldValue != null && fieldValue !== "" && !(Array.isArray(fieldValue) && fieldValue.length === 0);
    case "exists":
      return fieldValue !== undefined;
    case "not_exists":
      return fieldValue === undefined;
    default:
      return false;
  }
}
