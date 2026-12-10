import { defineNode } from "../types";
import type { NodeExecutionContext } from "../types";

// ─── Node Definition ──────────────────────────────────────────────

export const SetFieldsNode = defineNode({
  type: "set_fields",
  displayName: "Set / Map Fields",
  description: "Add, rename, remove, or transform fields on data objects without writing code.",
  icon: "lucide:pencil-line",
  color: "#f59e0b",
  version: "0.0.1",
  category: "Core",

  parameters: [
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      required: true,
      default: "set",
      options: [
        { name: "Set / Add Fields", value: "set", description: "Add or overwrite fields with new values." },
        { name: "Compose Object", value: "compose", description: "Build a fresh object from fields, ignoring upstream input." },
        { name: "Rename Fields", value: "rename", description: "Rename field keys." },
        { name: "Remove Fields", value: "remove", description: "Remove specific fields." },
        { name: "Keep Only", value: "keep", description: "Keep only specified fields, remove everything else." },
        { name: "Merge Objects", value: "merge", description: "Deep merge two objects." },
      ],
      visibility: "both",
    },

    // ── Input data ──
    {
      name: "input_data",
      displayName: "Input Data",
      type: "json",
      description: "Source object to transform. If empty, uses the previous node's output.",
      typeOptions: { widget: "json_editor" },
      visibility: "both",
    },

    // ── Set: fields to add/overwrite ──
    {
      name: "fields",
      displayName: "Fields",
      type: "json",
      description: "Key-value pairs to set. E.g.: { \"status\": \"active\", \"count\": 42 }",
      typeOptions: { widget: "json_editor" },
      displayOptions: { show: { operation: ["set", "compose"] } },
      visibility: "both",
    },

    // ── Rename: mapping old → new ──
    {
      name: "rename_map",
      displayName: "Rename Mapping",
      type: "json",
      description: "Mapping of old field names to new names. E.g.: { \"old_name\": \"new_name\" }",
      typeOptions: { widget: "json_editor" },
      displayOptions: { show: { operation: ["rename"] } },
      visibility: "both",
    },

    // ── Remove / Keep: field list ──
    {
      name: "field_list",
      displayName: "Field Names",
      type: "string",
      description: "Comma-separated list of field names. E.g.: password, secret, internal_id",
      placeholder: "field1, field2, field3",
      displayOptions: { show: { operation: ["remove", "keep"] } },
      visibility: "both",
    },

    // ── Merge: second object ──
    {
      name: "merge_object",
      displayName: "Merge With",
      type: "json",
      description: "Object to deep merge into the input data.",
      typeOptions: { widget: "json_editor" },
      displayOptions: { show: { operation: ["merge"] } },
      visibility: "both",
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const { operation } = ctx.input;

    if (operation === "compose") {
      return applyOperation(operation, {}, ctx.input);
    }

    // Resolve input data
    let data = ctx.input.input_data;
    if (!data || (typeof data === "object" && !Array.isArray(data) && Object.keys(data).length === 0)) {
      const nodeResults = ctx.context.nodesResults;
      if (nodeResults && Object.keys(nodeResults).length > 0) {
        data = Object.values(nodeResults).pop() ?? ctx.context.initialData ?? {};
      } else {
        data = ctx.context.initialData ?? {};
      }
    }

    // If data is an array, apply operation to each item
    if (Array.isArray(data)) {
      return data.map((item) => applyOperation(operation, item, ctx.input));
    }

    return applyOperation(operation, data, ctx.input);
  },
});

// ─── Helpers ──────────────────────────────────────────────────────

function applyOperation(operation: string, data: any, input: Record<string, any>): any {
  const obj = typeof data === "object" && data !== null ? { ...data } : {};

  switch (operation) {
    case "set": {
      const fields = input.fields;
      if (fields && typeof fields === "object") {
        for (const [key, value] of Object.entries(fields)) {
          setNestedValue(obj, key, value);
        }
      }
      return obj;
    }

    case "compose": {
      const result: Record<string, any> = {};
      const fields = input.fields;
      if (fields && typeof fields === "object") {
        for (const [key, value] of Object.entries(fields)) {
          setNestedValue(result, key, value);
        }
      }
      return result;
    }

    case "rename": {
      const renameMap = input.rename_map;
      if (renameMap && typeof renameMap === "object") {
        for (const [oldKey, newKey] of Object.entries(renameMap)) {
          if (oldKey in obj && typeof newKey === "string") {
            obj[newKey] = obj[oldKey];
            delete obj[oldKey];
          }
        }
      }
      return obj;
    }

    case "remove": {
      const fieldList = parseFieldList(input.field_list);
      for (const field of fieldList) {
        delete obj[field];
      }
      return obj;
    }

    case "keep": {
      const keepFields = parseFieldList(input.field_list);
      const result: Record<string, any> = {};
      for (const field of keepFields) {
        if (field in obj) result[field] = obj[field];
      }
      return result;
    }

    case "merge": {
      const mergeObj = input.merge_object;
      if (mergeObj && typeof mergeObj === "object") {
        return deepMerge(obj, mergeObj);
      }
      return obj;
    }

    default:
      throw new Error(`Unknown Set Fields operation: ${operation}`);
  }
}

function parseFieldList(value: string | undefined): string[] {
  if (!value) return [];
  return value.split(",").map((s) => s.trim()).filter(Boolean);
}

function setNestedValue(obj: any, path: string, value: any): void {
  // Support dot-paths: "user.name" → obj.user.name = value
  if (!path.includes(".")) {
    obj[path] = value;
    return;
  }

  const parts = path.split(".");
  let current = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!(parts[i] in current) || typeof current[parts[i]] !== "object") {
      current[parts[i]] = {};
    }
    current = current[parts[i]];
  }
  current[parts[parts.length - 1]] = value;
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
