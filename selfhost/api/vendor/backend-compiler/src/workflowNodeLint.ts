import { findFreeCodeIdentifiers } from "@dypai-ai/flow";
import { jsTimeoutDiagnostics } from "./jsTimeoutDiagnostics";
import type { WorkflowIR, WorkflowStepIR } from "@dypai-ai/workflow-core";

export type WorkflowNodeLintDiagnostic = {
  severity: "error" | "warn";
  rule: string;
  loc?: string;
  message: string;
  fix_hint?: string;
};

export type WorkflowNodeLintContext = {
  file: string;
  endpoint?: string;
};

const STATIC_BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

export const AUTH_USER_UUID_CAST_RE =
  /(?<![A-Za-z_]):user_id\s*::\s*uuid\b|(?<![A-Za-z_]):current_user_id\s*::\s*uuid\b|\$\{current_user_id\}\s*::\s*uuid\b/i;

const FLOW_STORAGE_BUCKET_RES = [
  /\bstorage\.(?:upload|download|signedUrl|delete|read)\(\s*\{[^}]*\bbucket:\s*["']([a-z0-9][a-z0-9-]{1,61}[a-z0-9])["']/g,
  /\bstorage\.(?:upload|read|list|getUrl|delete)\(\s*["']([a-z0-9][a-z0-9-]{1,61}[a-z0-9])["']/g,
];

const JS_DATA_DOT_FIELD_RE = /\bdata\s*\.\s*([A-Za-z_$][A-Za-z0-9_$]*)/g;
const JS_DATA_OPTIONAL_DOT_FIELD_RE = /\bdata\s*\?\.\s*([A-Za-z_$][A-Za-z0-9_$]*)/g;
const JS_DATA_BRACKET_FIELD_RE = /\bdata\s*\[\s*["']([^"']+)["']\s*\]/g;
const JS_DATA_OPTIONAL_BRACKET_FIELD_RE = /\bdata\s*\?\.\s*\[\s*["']([^"']+)["']\s*\]/g;
const JS_DATA_DESTRUCTURE_ASSIGN_RE = /\b(?:const|let|var)\s*\{([^}]+)\}\s*=\s*data\b/g;
const JS_MAIN_DESTRUCTURED_FIRST_ARG_RE = /\bmain\s*\(\s*\{([^}]+)\}/g;

const AGENT_KNOWN_PARAMETERS = new Set([
  "provider",
  "credential_id",
  "model",
  "system_prompt",
  "prompt",
  "messages",
  "max_output_tokens",
  "tool_ids",
  "max_iterations",
  "temperature",
  "tool_timeout",
  "memory_mode",
  "session_id",
  "memory_window",
  "memory_max_tokens",
  "output_schema",
  "active_workspace_id",
  // Engine-side agent params added Jun 2026 — kept in sync with the agent node
  // in dypai-engine (server tools, managed web search, temporal context, knowledge).
  // Before this, valid flows using them got a misleading "unknown parameter /
  // the engine ignores it" warning even though the engine executes them.
  "server_tools",
  "web_search",
  "web_search_engine",
  "web_search_max_results",
  "inject_temporal_context",
  "temporal_timezone",
  "knowledge",
]);

const AGENT_PARAMETER_HINTS: Record<string, string> = {
  reasoning_effort:
    "DYPAI agent nodes do not support reasoning_effort yet. Use timeout(seconds), max_iterations/tool_timeout, a smaller prompt, or choose a model that fits the endpoint budget.",
};

function getString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function getObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function getArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function nodeParam(node: Record<string, unknown>, key: string): unknown {
  const parameters = getObject(node.parameters);
  return node[key] ?? parameters?.[key];
}

function endpointNodeType(node: Record<string, unknown>): string {
  return getString(node.type || node.node_type);
}

function schemaPropertyNames(schema: unknown): string[] {
  const objectSchema = getObject(schema);
  const properties = getObject(objectSchema?.properties);
  return properties ? Object.keys(properties) : [];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(getObject(value));
}

function isRefLike(value: unknown): value is { kind: string; value?: unknown; stepId?: string } {
  return Boolean(value && typeof value === "object" && "kind" in (value as Record<string, unknown>));
}

function resolveStaticString(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (isRefLike(value) && value.kind === "literal" && typeof value.value === "string") {
    return value.value;
  }
  return null;
}

function storagePathWired(
  node: Record<string, unknown>,
  priorNodes: Record<string, unknown>[],
): boolean {
  for (const key of ["file_path", "file_id"] as const) {
    const value = getString(nodeParam(node, key));
    if (!value.trim()) continue;
    if (/\$\{(?:nodes|vars|input)\./.test(value)) return true;
    if (!value.includes("${")) return true;
  }
  return priorNodes.some((prior) => endpointNodeType(prior) === "dypai_database");
}

function irStoragePathWired(config: Record<string, unknown>, priorSteps: WorkflowStepIR[]): boolean {
  for (const key of ["path", "file_path", "fileId", "file_id"] as const) {
    const value = config[key];
    if (isRefLike(value)) {
      if (value.kind === "step" || value.kind === "input" || value.kind === "currentUserId") return true;
      if (value.kind === "literal" && String(value.value ?? "").trim()) return true;
      continue;
    }
    if (typeof value === "string" && value.trim()) return true;
  }
  return priorSteps.some((step) => step.node === "dypai.db" && step.operation === "query");
}

function validateAdaptedStorageNode(
  node: Record<string, unknown>,
  ctx: { loc: string; id: string; priorNodes: Record<string, unknown>[] },
): WorkflowNodeLintDiagnostic[] {
  const diagnostics: WorkflowNodeLintDiagnostic[] = [];
  const { loc, id, priorNodes } = ctx;
  const target = id || "(no id)";
  const bucket = getString(nodeParam(node, "bucket"));
  if (!bucket) {
    diagnostics.push({
      severity: "error",
      rule: "storage_missing_bucket",
      loc,
      message: `dypai_storage node '${target}' is missing bucket.`,
      fix_hint: "Set bucket to your project bucket name (e.g. patient-files). Prefer the Flow helpers, e.g. storage.upload({ bucket, path: ref.input(\"file_path\") }).",
    });
  }

  const op = getString(nodeParam(node, "operation"));
  if (op === "download" || op === "delete") {
    if (!storagePathWired(node, priorNodes)) {
      diagnostics.push({
        severity: "warn",
        rule: "storage_path_lookup_recommended",
        loc,
        message: `dypai_storage '${op}' on '${target}' has no file_path/file_id — add a db lookup with user_id filter first.`,
        fix_hint: "Pattern: db.query (ownership) → storage.download/delete. Delete order: lookup → R2 → DB row.",
      });
    }
  }

  return diagnostics;
}

function validateIrStorageStep(
  step: WorkflowStepIR,
  priorSteps: WorkflowStepIR[],
): WorkflowNodeLintDiagnostic[] {
  const diagnostics: WorkflowNodeLintDiagnostic[] = [];
  const loc = step.source?.stepId || step.id;
  const bucket = resolveStaticString(step.config.bucket);
  if (bucket !== null && !bucket.trim()) {
    diagnostics.push({
      severity: "error",
      rule: "storage_missing_bucket",
      loc,
      message: `storage step '${step.id}' is missing bucket.`,
      fix_hint: "Use storage.upload({ bucket: \"my-bucket\", ... }) with a literal bucket name.",
    });
  } else if (step.config.bucket !== undefined && bucket === null) {
    // Dynamic bucket via ref — skip missing-bucket error.
  } else if (step.config.bucket === undefined) {
    diagnostics.push({
      severity: "error",
      rule: "storage_missing_bucket",
      loc,
      message: `storage step '${step.id}' is missing bucket.`,
      fix_hint: "Use storage.upload({ bucket: \"my-bucket\", ... }) with a literal bucket name.",
    });
  }

  const op = step.operation;
  if (op === "download" || op === "delete") {
    if (!irStoragePathWired(step.config, priorSteps)) {
      diagnostics.push({
        severity: "warn",
        rule: "storage_path_lookup_recommended",
        loc,
        message: `storage '${op}' step '${step.id}' has no path — add a db.query ownership lookup first.`,
        fix_hint: "Pattern: db.query (ownership) → storage.download/delete with path from lookup.",
      });
    }
  }

  return diagnostics;
}

function validateAdaptedAgentNode(
  node: Record<string, unknown>,
  ctx: { loc: string; id: string },
): WorkflowNodeLintDiagnostic[] {
  const parameters = getObject(node.parameters);
  if (!parameters) return [];

  const unknownKeys = Object.keys(parameters)
    .filter((key) => !key.startsWith("_") && !AGENT_KNOWN_PARAMETERS.has(key))
    .sort();
  if (unknownKeys.length === 0) return [];

  const target = ctx.id || "(no id)";
  const hint = unknownKeys
    .map((key) => AGENT_PARAMETER_HINTS[key])
    .find(Boolean);

  return [{
    severity: "warn",
    rule: "agent_unknown_parameters",
    loc: ctx.loc,
    message: `agent node '${target}' has unknown parameter${unknownKeys.length === 1 ? "" : "s"}: ${unknownKeys.join(", ")}. The engine ignores unknown agent parameters.`,
    fix_hint: hint || "Remove the unknown key or implement runtime/compiler support before relying on it.",
  }];
}

function legacyJavascriptCodeConfig(step: WorkflowStepIR): Record<string, unknown> | null {
  if (step.node !== "legacy.workflow") return null;
  const legacyNode = getObject(step.config.legacyNode);
  if (!legacyNode) return null;
  const type = endpointNodeType(legacyNode);
  return type === "javascript_code" ? legacyNode : null;
}

function collectDataFieldReads(code: string, requestFields: Set<string>): string[] {
  const reads = new Set<string>();

  JS_DATA_DOT_FIELD_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = JS_DATA_DOT_FIELD_RE.exec(code)) !== null) {
    const field = match[1];
    if (field && requestFields.has(field)) reads.add(field);
  }

  JS_DATA_OPTIONAL_DOT_FIELD_RE.lastIndex = 0;
  while ((match = JS_DATA_OPTIONAL_DOT_FIELD_RE.exec(code)) !== null) {
    const field = match[1];
    if (field && requestFields.has(field)) reads.add(field);
  }

  JS_DATA_BRACKET_FIELD_RE.lastIndex = 0;
  while ((match = JS_DATA_BRACKET_FIELD_RE.exec(code)) !== null) {
    const field = match[1];
    if (field && requestFields.has(field)) reads.add(field);
  }

  JS_DATA_OPTIONAL_BRACKET_FIELD_RE.lastIndex = 0;
  while ((match = JS_DATA_OPTIONAL_BRACKET_FIELD_RE.exec(code)) !== null) {
    const field = match[1];
    if (field && requestFields.has(field)) reads.add(field);
  }

  for (const re of [JS_DATA_DESTRUCTURE_ASSIGN_RE, JS_MAIN_DESTRUCTURED_FIRST_ARG_RE]) {
    re.lastIndex = 0;
    while ((match = re.exec(code)) !== null) {
      for (const field of collectObjectPatternFields(match[1] || "")) {
        if (requestFields.has(field)) reads.add(field);
      }
    }
  }

  return [...reads].sort();
}

function collectObjectPatternFields(pattern: string): string[] {
  const fields = new Set<string>();
  for (const rawPart of pattern.split(",")) {
    const part = rawPart.trim();
    if (!part || part.startsWith("...")) continue;
    const lhs = part.split(":")[0]?.split("=")[0]?.trim() || "";
    const quoted = /^["']([^"']+)["']$/.exec(lhs);
    const field = quoted?.[1] || lhs;
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(field)) fields.add(field);
  }
  return [...fields];
}

function inputDataHasField(inputData: unknown, field: string): boolean {
  return isPlainObject(inputData) && Object.prototype.hasOwnProperty.call(inputData, field);
}

function lintIrJavascriptCodeDataInput(
  step: WorkflowStepIR,
  priorSteps: WorkflowStepIR[],
  inputFields: Set<string>,
): WorkflowNodeLintDiagnostic[] {
  if (inputFields.size === 0) return [];

  const legacyNode = legacyJavascriptCodeConfig(step);
  if (!legacyNode) return [];

  const code = getString(nodeParam(legacyNode, "code"));
  if (!code.trim()) return [];

  // The compiled typed code() helper wraps the body in
  //   async function main({ input, automation, nodes, user, env, db, http, dypai, storage, now }) { ... }
  // Those destructured names are the FIXED ctx fields, not legacy data.<field>
  // reads, so an endpoint whose request field collides with a ctx name (e.g.
  // `input`, `user`, `now`) would otherwise be flagged with a blocking error.
  // Typed code reads ctx.input and never a bare `data`, so there is nothing
  // ambiguous to lint here. Mirrors the __flowFn__ guard in
  // lintIrJavascriptCodeRawString.
  if (code.includes("__flowFn__")) return [];

  const inputData = nodeParam(legacyNode, "input_data");
  const unsafeReads = collectDataFieldReads(code, inputFields)
    .filter((field) => !inputDataHasField(inputData, field));
  if (unsafeReads.length === 0) return [];

  const loc = step.source?.stepId || step.id;
  const fieldList = unsafeReads.map((field) => `data.${field}`).join(", ");
  const isAfterPriorStep = priorSteps.length > 0;
  return [{
    severity: isAfterPriorStep ? "error" : "warn",
    rule: "javascript_code_ambiguous_data_input",
    loc,
    message: `javascript_code step '${loc}' reads ${fieldList}, but ${unsafeReads.length === 1 ? "that is an endpoint input field" : "those are endpoint input fields"} and 'data' means the node input/previous step output unless input_data is explicitly bound.`,
    fix_hint: "Use the typed Flow code((ctx) => ...) helper and read ctx.input.<field>, or read input.<field> in raw JS. If you intentionally want legacy data.<field>, bind it explicitly with input_data.",
  }];
}

const JS_NODE_RUNTIME_GLOBALS = new Set([
  "fetch",
  "Headers",
  "Request",
  "Response",
  "AbortController",
  "AbortSignal",
  "Blob",
  "FormData",
  "File",
  "Buffer",
  "process",
  "require",
  "module",
  "exports",
]);

function lintIrJavascriptCodeFreeIdentifiers(step: WorkflowStepIR): WorkflowNodeLintDiagnostic[] {
  const legacyNode = legacyJavascriptCodeConfig(step);
  if (!legacyNode) return [];

  const code = getString(nodeParam(legacyNode, "code"));
  if (!code.trim()) return [];
  // Typed code() already validated fn.toString() before wrapping __flowFn__.
  if (code.includes("__flowFn__")) return [];
  // CF/bundled nodes may declare real ESM imports; the VM path cannot.
  if (/^\s*(?:import|export)\b/m.test(code)) return [];

  const free = findFreeCodeIdentifiers(code)
    .filter((name) => !JS_NODE_RUNTIME_GLOBALS.has(name));
  if (free.length === 0) return [];

  const loc = step.source?.stepId || step.id;
  return [{
    severity: "error",
    rule: "javascript_code_free_identifiers",
    loc,
    message: `javascript_code step '${loc}' references identifiers the JS VM cannot see (${free.join(", ")}). Module helpers and imports are not in the node.`,
    fix_hint: "Inline the helper in this javascript_code string, or use code((ctx) => ...) which rejects free identifiers at authoring time. The VM does not support import/require.",
  }];
}

function lintIrJavascriptCodeRawString(step: WorkflowStepIR): WorkflowNodeLintDiagnostic[] {
  const legacyNode = legacyJavascriptCodeConfig(step);
  if (!legacyNode) return [];

  const code = getString(nodeParam(legacyNode, "code"));
  if (!code.trim()) return [];
  if (code.includes("__flowFn__")) return [];
  if (/\bfunction\s+main\s*\(\s*\{[^}]*\binput\b/.test(code)) return [];

  const loc = step.source?.stepId || step.id;
  return [{
    severity: "warn",
    rule: "javascript_code_raw_string",
    loc,
    message: `javascript_code step '${loc}' uses raw string JavaScript. Prefer the typed Flow code((ctx) => ...) helper for new custom JS.`,
    fix_hint: "Use code((ctx) => { ... }) and read request fields via ctx.input plus previous step outputs via ctx.nodes. The JS VM cannot import modules — inline helpers, or interpolate a JS string at compile time.",
  }];
}

export function authUserIdSqlCastDiagnostics(
  loc: string,
  sql: string,
): WorkflowNodeLintDiagnostic[] {
  if (!sql || !AUTH_USER_UUID_CAST_RE.test(sql)) return [];
  return [{
    severity: "error",
    rule: "auth_user_id_uuid_cast",
    loc,
    message: 'SQL casts auth user_id to UUID, but auth."user".id is TEXT — runtime error: operator does not exist: text = uuid.',
    fix_hint: "Use :user_id or ${current_user_id} without ::uuid. Business ids may still use ::uuid.",
  }];
}

// Functions whose result type Postgres resolves from its arguments. When every
// argument is an untyped placeholder there is nothing to resolve from, so
// Postgres falls back to text — and writing text into a numeric/date/uuid column
// is rejected at runtime with a message that names neither the placeholder nor
// the function. One concrete argument (a literal, a column, a cast) is enough
// for Postgres to infer correctly, which is why we only flag the all-bare case.
const TYPE_INFERRING_SQL_FUNCTIONS = ["COALESCE", "GREATEST", "LEAST", "NULLIF"];
// `${input.peso}` (flow placeholders) and `:peso` (named params). A trailing
// `::type` means the author already told Postgres the type.
const BARE_PLACEHOLDER_RE = /^(?:\$\{[^}]+\}|:[A-Za-z_][A-Za-z0-9_]*)$/;

/** Extract the balanced parenthesised group starting at `open`, or null. */
function readBalancedGroup(sql: string, open: number): { body: string; end: number } | null {
  let depth = 0;
  for (let i = open; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return { body: sql.slice(open + 1, i), end: i };
    }
  }
  return null;
}

/** Split on commas that sit at depth 0 of the argument list. */
function splitTopLevelArgs(body: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      args.push(body.slice(start, i));
      start = i + 1;
    }
  }
  args.push(body.slice(start));
  return args;
}

/** Strip SQL line and block comments so commented-out code never trips the rule. */
function stripSqlComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ");
}

export function untypedParamInFunctionDiagnostics(
  loc: string,
  sql: string,
): WorkflowNodeLintDiagnostic[] {
  if (!sql) return [];
  const cleaned = stripSqlComments(sql);
  const diagnostics: WorkflowNodeLintDiagnostic[] = [];
  const seen = new Set<string>();

  for (const fn of TYPE_INFERRING_SQL_FUNCTIONS) {
    const re = new RegExp(`\\b${fn}\\s*\\(`, "gi");
    let m: RegExpExecArray | null;
    while ((m = re.exec(cleaned)) !== null) {
      const group = readBalancedGroup(cleaned, m.index + m[0].length - 1);
      if (!group) continue;
      const args = splitTopLevelArgs(group.body).map((a) => a.trim()).filter(Boolean);
      if (args.length < 2) continue;
      if (!args.every((a) => BARE_PLACEHOLDER_RE.test(a))) continue;

      const snippet = `${fn.toUpperCase()}(${args.join(", ")})`;
      if (seen.has(snippet)) continue;
      seen.add(snippet);

      diagnostics.push({
        severity: "warn",
        rule: "sql_untyped_param_in_function",
        loc,
        message:
          `Every argument of ${snippet} is an untyped parameter, so Postgres resolves the ` +
          `expression to text. Writing it into a non-text column fails at runtime with ` +
          `'column "..." is of type X but expression is of type text'.`,
        fix_hint:
          `Cast each parameter to the column's type, e.g. ` +
          `${fn.toUpperCase()}(${args.map((a) => `${a}::numeric`).join(", ")}). ` +
          `Ignore this if the target column is text.`,
      });
    }
  }

  return diagnostics;
}

export function lintAdaptedWorkflowNodes(
  workflowCode: Record<string, unknown>,
  _ctx: WorkflowNodeLintContext,
): WorkflowNodeLintDiagnostic[] {
  const nodes = getArray(workflowCode.nodes).filter((node): node is Record<string, unknown> => Boolean(getObject(node)));
  const diagnostics: WorkflowNodeLintDiagnostic[] = [];

  for (const [index, node] of nodes.entries()) {
    const id = getString(node.id);
    const type = endpointNodeType(node);
    const loc = `workflow.nodes[${id || index}]`;
    if (type === "javascript_code") diagnostics.push(...jsTimeoutDiagnostics(nodeParam(node, "timeout_ms"), loc + ".timeout_ms"));

    if (type === "dypai_storage") {
      diagnostics.push(...validateAdaptedStorageNode(node, {
        loc,
        id,
        priorNodes: nodes.slice(0, index),
      }));
    }

    if (type === "dypai_database") {
      const sql = getString(nodeParam(node, "query"));
      if (sql) {
        diagnostics.push(...authUserIdSqlCastDiagnostics(loc, sql));
        diagnostics.push(...untypedParamInFunctionDiagnostics(loc, sql));
      }
    }

    if (type === "agent") {
      diagnostics.push(...validateAdaptedAgentNode(node, { loc, id }));
    }
  }

  return diagnostics;
}

export function lintWorkflowIr(
  workflow: WorkflowIR,
  _ctx: WorkflowNodeLintContext,
): WorkflowNodeLintDiagnostic[] {
  const diagnostics: WorkflowNodeLintDiagnostic[] = [];
  const inputFields = new Set(schemaPropertyNames(workflow.inputSchema));

  for (const [index, step] of workflow.steps.entries()) {
    const priorSteps = workflow.steps.slice(0, index);

    if (step.node === "dypai.storage") {
      diagnostics.push(...validateIrStorageStep(step, priorSteps));
    }

    if (step.node === "dypai.db" && step.operation === "query") {
      const sql = getString(step.config.sql);
      const loc = step.source?.stepId || step.id;
      if (sql) {
        diagnostics.push(...authUserIdSqlCastDiagnostics(loc, sql));
        diagnostics.push(...untypedParamInFunctionDiagnostics(loc, sql));
      }
    }

    diagnostics.push(...lintIrJavascriptCodeDataInput(step, priorSteps, inputFields));
    diagnostics.push(...lintIrJavascriptCodeFreeIdentifiers(step));
    diagnostics.push(...lintIrJavascriptCodeRawString(step));
  }

  return diagnostics;
}

export function collectStaticStorageBucketsFromIr(workflow: WorkflowIR): string[] {
  const buckets = new Set<string>();
  for (const step of workflow.steps) {
    if (step.node !== "dypai.storage") continue;
    const bucket = resolveStaticString(step.config.bucket);
    if (bucket && STATIC_BUCKET_RE.test(bucket)) buckets.add(bucket);
  }
  return [...buckets];
}

export function collectStaticStorageBucketsFromFlowSource(source: string): string[] {
  const buckets = new Set<string>();
  for (const re of FLOW_STORAGE_BUCKET_RES) {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(source)) !== null) {
      if (match[1] && STATIC_BUCKET_RE.test(match[1])) buckets.add(match[1]);
    }
  }
  return [...buckets];
}

export function workflowNodeLintToBackend(
  diagnostic: WorkflowNodeLintDiagnostic,
  ctx: WorkflowNodeLintContext,
): {
  severity: "error" | "warn";
  rule: string;
  endpoint?: string;
  file?: string;
  loc?: string;
  message: string;
  fix_hint?: string;
} {
  return {
    severity: diagnostic.severity,
    rule: diagnostic.rule,
    endpoint: ctx.endpoint,
    file: ctx.file,
    loc: diagnostic.loc,
    message: diagnostic.message,
    fix_hint: diagnostic.fix_hint,
  };
}
