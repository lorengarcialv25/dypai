import { defineNode } from "../types";
import type { NodeExecutionContext, NodeValidationIssue } from "../types";

// ─── Node Definition ──────────────────────────────────────────────

export const MergeNode = defineNode({
  type: "merge",
  displayName: "Merge",
  description: "Combine data from multiple sources using different strategies: append, join by key, zip, or object merge.",
  icon: "lucide:merge",
  color: "#8b5cf6",
  version: "0.0.1",
  category: "Core",
  callableByAgent: false,

  parameters: [
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      required: true,
      default: "append",
      options: [
        { name: "Append", value: "append", description: "Concatenate arrays into one." },
        { name: "Join by Key", value: "join", description: "Join two arrays by a matching field (like SQL JOIN)." },
        { name: "Zip", value: "zip", description: "Pair items from two arrays by index." },
        { name: "Object Merge", value: "object_merge", description: "Deep merge multiple objects into one." },
      ],
      visibility: "both",
    },

    // ── Inputs ──
    {
      name: "input_a",
      displayName: "Input A",
      type: "json",
      description: "First data source (array or object).",
      typeOptions: { widget: "json_editor" },
      visibility: "both",
    },
    {
      name: "input_b",
      displayName: "Input B",
      type: "json",
      description: "Second data source (array or object).",
      typeOptions: { widget: "json_editor" },
      visibility: "both",
    },

    // ── Join options ──
    {
      name: "join_key_a",
      displayName: "Join Key (Input A)",
      type: "string",
      placeholder: "id",
      description: "Field name in Input A to match on.",
      displayOptions: { show: { operation: ["join"] } },
      visibility: "both",
    },
    {
      name: "join_key_b",
      displayName: "Join Key (Input B)",
      type: "string",
      placeholder: "user_id",
      description: "Field name in Input B to match on.",
      displayOptions: { show: { operation: ["join"] } },
      visibility: "both",
    },
    {
      name: "join_type",
      displayName: "Join Type",
      type: "options",
      default: "inner",
      options: [
        { name: "Inner Join", value: "inner", description: "Only items that match in both." },
        { name: "Left Join", value: "left", description: "All from A, matched from B." },
        { name: "Outer Join", value: "outer", description: "All items from both, matched where possible." },
      ],
      displayOptions: { show: { operation: ["join"] } },
      visibility: "both",
    },

    // ── Object merge priority ──
    {
      name: "merge_priority",
      displayName: "Priority",
      type: "options",
      default: "b_wins",
      options: [
        { name: "Input B overwrites A", value: "b_wins" },
        { name: "Input A overwrites B", value: "a_wins" },
      ],
      displayOptions: { show: { operation: ["object_merge"] } },
      visibility: "both",
    },
  ],

  validate: (params: Record<string, any>): NodeValidationIssue[] => {
    const issues: NodeValidationIssue[] = [];
    const { operation, join_key_a } = params;

    // ── join: requiere join_key_a ─────────────────────────────────────────────
    if (operation === "join") {
      const hasPlaceholder = typeof join_key_a === "string" && join_key_a.includes("${");
      if (!join_key_a && !hasPlaceholder) {
        issues.push({
          error: "parameter_missing",
          detail: "'Join Key (Input A)' es obligatorio para operation=join. Ej: id",
        });
      }
    }

    return issues;
  },

  run: async (ctx: NodeExecutionContext) => {
    const { operation, input_a, input_b } = ctx.input;

    switch (operation) {
      case "append": {
        const a = toArray(input_a);
        const b = toArray(input_b);
        return [...a, ...b];
      }

      case "join": {
        const a = toArray(input_a);
        const b = toArray(input_b);
        const keyA = ctx.input.join_key_a;
        const keyB = ctx.input.join_key_b || keyA;
        const joinType = ctx.input.join_type || "inner";

        if (!keyA) throw new Error("Join Key (Input A) is required.");

        // Build lookup from B
        const bMap = new Map<string, any[]>();
        for (const item of b) {
          const key = String(getField(item, keyB) ?? "");
          if (!bMap.has(key)) bMap.set(key, []);
          bMap.get(key)!.push(item);
        }

        const results: any[] = [];
        const matchedBKeys = new Set<string>();

        for (const itemA of a) {
          const key = String(getField(itemA, keyA) ?? "");
          const matchesB = bMap.get(key);

          if (matchesB && matchesB.length > 0) {
            matchedBKeys.add(key);
            for (const itemB of matchesB) {
              results.push({ ...itemA, ...itemB });
            }
          } else if (joinType === "left" || joinType === "outer") {
            results.push({ ...itemA });
          }
        }

        // Outer join: add unmatched B items
        if (joinType === "outer") {
          for (const itemB of b) {
            const key = String(getField(itemB, keyB) ?? "");
            if (!matchedBKeys.has(key)) {
              results.push({ ...itemB });
            }
          }
        }

        return results;
      }

      case "zip": {
        const a = toArray(input_a);
        const b = toArray(input_b);
        const maxLen = Math.max(a.length, b.length);
        const results: any[] = [];

        for (let i = 0; i < maxLen; i++) {
          results.push({
            a: i < a.length ? a[i] : null,
            b: i < b.length ? b[i] : null,
            index: i,
          });
        }

        return results;
      }

      case "object_merge": {
        const a = typeof input_a === "object" && !Array.isArray(input_a) ? input_a : {};
        const b = typeof input_b === "object" && !Array.isArray(input_b) ? input_b : {};

        if (ctx.input.merge_priority === "a_wins") {
          return deepMerge(b, a);
        }
        return deepMerge(a, b);
      }

      default:
        throw new Error(`Unknown Merge operation: ${operation}`);
    }
  },
});

// ─── Helpers ──────────────────────────────────────────────────────

function toArray(value: any): any[] {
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

function getField(obj: any, path: string): any {
  if (!path || obj == null) return undefined;
  const parts = path.split(".");
  let current = obj;
  for (const part of parts) {
    if (current == null) return undefined;
    current = current[part];
  }
  return current;
}

function deepMerge(target: any, source: any): any {
  const result = { ...target };
  for (const [key, value] of Object.entries(source)) {
    if (
      value && typeof value === "object" && !Array.isArray(value) &&
      result[key] && typeof result[key] === "object" && !Array.isArray(result[key])
    ) {
      result[key] = deepMerge(result[key], value);
    } else {
      result[key] = value;
    }
  }
  return result;
}
