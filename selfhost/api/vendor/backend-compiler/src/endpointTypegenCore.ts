import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { parse } from "yaml";

export type JsonSchema = Record<string, unknown>;

export type EndpointContract = {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  input: JsonSchema;
  output: JsonSchema;
  auth_mode?: string;
  trigger_type?: "http_api" | "webhook" | "schedule";
  file: string;
};

export type ParsedEndpoint = {
  name: string;
  typeName: string;
  contract: EndpointContract;
};

export type EndpointTypegenDiagnostic = {
  severity?: "error" | "warn" | string;
  rule?: string;
  endpoint?: string;
  file?: string;
  loc?: string;
  message: string;
  fix_hint?: string;
};

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const MAX_RENDERED_DIAGNOSTICS = 20;

function isFrontendCallableEndpoint(endpoint: ParsedEndpoint): boolean {
  return !endpoint.contract.trigger_type || endpoint.contract.trigger_type === "http_api";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asSchema(value: unknown): JsonSchema | null {
  return isRecord(value) ? value : null;
}

function hasNullType(schema: JsonSchema): boolean {
  return schema.nullable === true || (Array.isArray(schema.type) && schema.type.includes("null"));
}

function schemaTypes(schema: JsonSchema): string[] {
  if (Array.isArray(schema.type)) return schema.type.filter((item): item is string => typeof item === "string" && item !== "null");
  return typeof schema.type === "string" ? [schema.type] : [];
}

function literal(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return JSON.stringify(value);
  return "unknown";
}

function indent(text: string, spaces = 2): string {
  const prefix = " ".repeat(spaces);
  return text.split("\n").map((line) => (line ? prefix + line : line)).join("\n");
}

function oneLineComment(value: unknown): string {
  return String(value ?? "")
    .replace(/\r?\n+/g, " ")
    .replace(/\*\//g, "* /")
    .trim();
}

function propertyKey(key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
}

export function safeTypeName(endpointName: string, suffix: "Input" | "Output"): string {
  const base = endpointName
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
  const normalized = base || "Endpoint";
  return `${/^[0-9]/.test(normalized) ? "Endpoint" : ""}${normalized}${suffix}`;
}

function schemaToType(schema: JsonSchema | undefined, fallback = "unknown"): string {
  if (!schema) return fallback;

  const enumValues = Array.isArray(schema.enum) ? schema.enum : undefined;
  if (enumValues?.length) {
    const union = enumValues.map(literal).join(" | ");
    return hasNullType(schema) && !enumValues.includes(null) ? `${union} | null` : union;
  }

  const unionSchemas = Array.isArray(schema.oneOf)
    ? schema.oneOf
    : Array.isArray(schema.anyOf)
      ? schema.anyOf
      : undefined;
  if (unionSchemas?.length) {
    const union = unionSchemas
      .filter(isRecord)
      .map((item) => schemaToType(item))
      .join(" | ");
    return hasNullType(schema) ? `${union || fallback} | null` : union || fallback;
  }

  const types = schemaTypes(schema);
  const primary = types[0];
  let rendered: string;
  switch (primary) {
    case "string":
      rendered = "string";
      break;
    case "integer":
    case "number":
      rendered = "number";
      break;
    case "boolean":
      rendered = "boolean";
      break;
    case "array": {
      const itemSchema = asSchema(schema.items);
      const itemType = schemaToType(itemSchema ?? undefined);
      rendered = `Array<${itemType}>`;
      break;
    }
    case "object": {
      const properties = isRecord(schema.properties) ? schema.properties : {};
      const required = new Set(Array.isArray(schema.required) ? schema.required.filter((item): item is string => typeof item === "string") : []);
      const lines: string[] = [];
      for (const [key, rawValue] of Object.entries(properties)) {
        const propSchema = asSchema(rawValue);
        const optional = required.has(key) ? "" : "?";
        lines.push(`${propertyKey(key)}${optional}: ${schemaToType(propSchema ?? undefined)};`);
      }
      const additional = schema.additionalProperties;
      if (isRecord(additional)) {
        lines.push(`[key: string]: ${schemaToType(additional)};`);
      } else if (additional === true) {
        lines.push("[key: string]: unknown;");
      }
      // A property-less object schema (s.object({}), or an output inferred from .return()
      // without an explicit .output()) means "an object whose shape we don't know" — render
      // it as a usable Record<string, unknown>, not Record<string, never> which accepts no
      // keys and makes the real runtime data unusable (and breaks tsc on field access).
      rendered = lines.length ? `{\n${indent(lines.join("\n"))}\n}` : "Record<string, unknown>";
      break;
    }
    case undefined:
      rendered = fallback;
      break;
    default:
      rendered = "unknown";
  }
  return hasNullType(schema) ? `${rendered} | null` : rendered;
}

async function walk(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await walk(full));
    else if (/\.ya?ml$/i.test(entry.name)) files.push(full);
  }
  return files;
}

function validateObjectSchema(endpointName: string, key: "input" | "output", value: unknown): JsonSchema {
  const schema = asSchema(value);
  if (!schema) throw new Error(`${endpointName}: missing ${key} schema`);
  if (!schemaTypes(schema).includes("object")) {
    throw new Error(`${endpointName}: ${key} schema must declare type: object`);
  }
  if (schema.required != null && !Array.isArray(schema.required)) {
    throw new Error(`${endpointName}: ${key}.required must be an array when present`);
  }
  if (schema.properties != null && !isRecord(schema.properties)) {
    throw new Error(`${endpointName}: ${key}.properties must be an object when present`);
  }
  if (isRecord(schema.properties) && Object.keys(schema.properties).length > 0 && !Array.isArray(schema.required)) {
    throw new Error(`${endpointName}: ${key}.required must be an explicit array when ${key}.properties is not empty; use required: [] when no fields are required`);
  }
  for (const propertyName of Object.keys(isRecord(schema.properties) ? schema.properties : {})) {
    if (propertyName.includes("{") || propertyName.includes("}") || propertyName.includes(":")) {
      throw new Error(`${endpointName}: ${key}.properties contains suspicious key ${JSON.stringify(propertyName)}; check YAML inline object spacing`);
    }
  }
  return schema;
}

function triggerInfo(doc: Record<string, unknown>): Pick<EndpointContract, "auth_mode" | "trigger_type"> {
  const trigger = isRecord(doc.trigger) ? doc.trigger : {};
  if (isRecord(trigger.http_api)) {
    const authMode = typeof trigger.http_api.auth_mode === "string" ? trigger.http_api.auth_mode : undefined;
    return { trigger_type: "http_api", auth_mode: authMode };
  }
  if (isRecord(trigger.webhook)) return { trigger_type: "webhook" };
  if (isRecord(trigger.schedule)) return { trigger_type: "schedule" };
  return {};
}

function normalizeContractSchema(schema: JsonSchema): JsonSchema {
  if (!isRecord(schema)) return schema;
  const normalized = { ...schema };
  if (
    isRecord(normalized.properties)
    && Object.keys(normalized.properties).length > 0
    && !Array.isArray(normalized.required)
  ) {
    normalized.required = [];
  }
  return normalized;
}

export function parseEndpointFromEffectiveContract(contract: {
  name: string;
  file: string;
  method: string;
  input: JsonSchema;
  output: JsonSchema;
  auth_mode?: string;
  trigger_type?: EndpointContract["trigger_type"];
}): ParsedEndpoint {
  const method = contract.method.toUpperCase();
  if (!METHODS.has(method)) {
    throw new Error(`${contract.name}: missing or invalid method; expected GET, POST, PUT, PATCH, or DELETE`);
  }

  return {
    name: contract.name,
    typeName: safeTypeName(contract.name, "Input").slice(0, -"Input".length),
    contract: {
      method: method as EndpointContract["method"],
      input: validateObjectSchema(contract.name, "input", normalizeContractSchema(contract.input)),
      output: validateObjectSchema(contract.name, "output", normalizeContractSchema(contract.output)),
      file: contract.file,
      auth_mode: contract.auth_mode,
      trigger_type: contract.trigger_type,
    },
  };
}

export function parseEndpointFromYaml(root: string, filePath: string, raw: string): ParsedEndpoint {
  const doc = parse(raw) as unknown;
  if (!isRecord(doc)) throw new Error(`${relative(root, filePath)}: YAML root must be an object`);

  const endpointName = typeof doc.name === "string" && doc.name.trim()
    ? doc.name.trim()
    : basename(filePath).replace(/\.ya?ml$/i, "");
  const expectedName = basename(filePath).replace(/\.ya?ml$/i, "");
  if (endpointName !== expectedName) {
    throw new Error(`${relative(root, filePath)}: name must match file basename (${expectedName})`);
  }

  const method = typeof doc.method === "string" ? doc.method.toUpperCase() : "";
  if (!METHODS.has(method)) {
    throw new Error(`${endpointName}: missing or invalid method; expected GET, POST, PUT, PATCH, or DELETE`);
  }

  return {
    name: endpointName,
    typeName: safeTypeName(endpointName, "Input").slice(0, -"Input".length),
    contract: {
      method: method as EndpointContract["method"],
      input: validateObjectSchema(endpointName, "input", doc.input),
      output: validateObjectSchema(endpointName, "output", doc.output),
      file: relative(root, filePath).replace(/\\/g, "/"),
      ...triggerInfo(doc),
    },
  };
}

export function renderEndpointTypes(
  endpoints: ParsedEndpoint[],
  options: { diagnostics?: EndpointTypegenDiagnostic[] } = {},
): string {
  const diagnostics = (options.diagnostics || [])
    .filter((item) => item?.severity === "error" || item?.severity === "warn")
    .filter((item) => typeof item.message === "string" && item.message.trim());

  const lines: string[] = [
    "/* eslint-disable */",
    "// Generated by DYPAI. Do not edit by hand.",
    "// Source of truth: WorkflowIR from dypai/flows/*.flow.ts (Flow wins over legacy YAML).",
    "",
  ];

  if (diagnostics.length > 0) {
    const errors = diagnostics.filter((item) => item.severity === "error").length;
    const warnings = diagnostics.filter((item) => item.severity === "warn").length;
    lines.push("/*");
    lines.push(" * TYPEGEN WARNING");
    lines.push(` * Backend validation found ${errors} error(s) and ${warnings} warning(s) while generating this file.`);
    lines.push(" * Endpoints with backend errors may be missing from EndpointContracts or may fail at publish/runtime.");
    lines.push(" * Run dypai_validate for the full actionable report before trusting frontend call sites.");
    for (const diagnostic of diagnostics.slice(0, MAX_RENDERED_DIAGNOSTICS)) {
      const target = diagnostic.endpoint || diagnostic.file || "backend";
      const loc = diagnostic.loc ? `:${diagnostic.loc}` : "";
      const rule = diagnostic.rule ? ` [${diagnostic.rule}]` : "";
      lines.push(` * - ${diagnostic.severity?.toUpperCase() || "WARN"} ${oneLineComment(target)}${oneLineComment(loc)}${rule}: ${oneLineComment(diagnostic.message)}`);
    }
    if (diagnostics.length > MAX_RENDERED_DIAGNOSTICS) {
      lines.push(` * - ... ${diagnostics.length - MAX_RENDERED_DIAGNOSTICS} more diagnostic(s).`);
    }
    lines.push(" */");
    lines.push("");
  }

  for (const endpoint of endpoints) {
    lines.push(`export type ${endpoint.typeName}Input = ${schemaToType(endpoint.contract.input)};`);
    lines.push("");
    lines.push(`export type ${endpoint.typeName}Output = ${schemaToType(endpoint.contract.output)};`);
    lines.push("");
  }

  lines.push("export type EndpointContracts = {");
  for (const endpoint of endpoints) {
    lines.push(`  ${JSON.stringify(endpoint.name)}: {`);
    lines.push(`    method: ${JSON.stringify(endpoint.contract.method)};`);
    lines.push(`    input: ${endpoint.typeName}Input;`);
    lines.push(`    output: ${endpoint.typeName}Output;`);
    lines.push("  };");
  }
  lines.push("};");
  lines.push("");
  return lines.join("\n");
}

export function buildEndpointArtifacts(
  endpoints: ParsedEndpoint[],
  options: { diagnostics?: EndpointTypegenDiagnostic[] } = {},
) {
  const sorted = [...endpoints]
    .filter(isFrontendCallableEndpoint)
    .sort((a, b) => a.name.localeCompare(b.name));
  const contractJson = Object.fromEntries(
    sorted.map((endpoint) => [endpoint.name, endpoint.contract]),
  );
  return {
    endpoints: sorted,
    typesContent: renderEndpointTypes(sorted, { diagnostics: options.diagnostics }),
    contractJsonContent: `${JSON.stringify(contractJson, null, 2)}\n`,
    contractMap: contractJson,
  };
}

export async function parseEndpointsFromYamlEntries(
  root: string,
  entries: Array<{ path: string; content: string }>,
): Promise<ParsedEndpoint[]> {
  const parsed = await Promise.all(
    entries.map((entry) => parseEndpointFromYaml(root, entry.path, entry.content)),
  );
  return parsed.sort((a, b) => a.name.localeCompare(b.name));
}

export async function generateEndpointTypesAtRoot(root: string) {
  const endpointsDir = join(root, "dypai", "endpoints");
  const outDir = join(root, "dypai", "types");
  const files = (await walk(endpointsDir)).sort();
  const endpoints = files.length
    ? await Promise.all(files.map(async (file) => parseEndpointFromYaml(root, file, await readFile(file, "utf8"))))
    : [];
  endpoints.sort((a, b) => a.name.localeCompare(b.name));
  const { typesContent, contractJsonContent } = buildEndpointArtifacts(endpoints);
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, "endpoints.gen.ts"), typesContent, "utf8");
  await writeFile(join(outDir, "endpoints.contract.json"), contractJsonContent, "utf8");
  return { endpointCount: endpoints.length, typesPath: join(outDir, "endpoints.gen.ts"), contractPath: join(outDir, "endpoints.contract.json") };
}
