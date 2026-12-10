/**
 * Machine-readable placeholder guidance for agents and validators.
 * Synced into node_catalog.ui_hints.agent_hints via generateCatalog().
 */

import type { NodeOutputSchema } from "./nodes/jsonSchema";
import type { DypaiParameter } from "./nodes/types";

export type PlaceholderPattern = {
  when: string;
  template: string;
};

export type NodeAgentHints = {
  runtime_shape: string;
  cardinality_default?: "single" | "many" | "zero_or_one";
  placeholder_patterns: PlaceholderPattern[];
  copy_examples: string[];
  avoid: string[];
  search_keywords?: string[];
};

export type NodeAgentHintsSource = {
  displayName?: string;
  description?: string;
  parameters?: DypaiParameter[];
  output_schema?: NodeOutputSchema;
};

export const NODE_AGENT_HINTS: Record<string, NodeAgentHints> = {
  dypai_database: {
    runtime_shape: "array_of_rows",
    cardinality_default: "many",
    placeholder_patterns: [
      {
        when: "single row (INSERT ... RETURNING, LIMIT 1, insert not bulk, upsert)",
        template: "${nodes.<node_id>.<column>}",
      },
      {
        when: "multiple rows (SELECT list, UPDATE/DELETE without LIMIT 1)",
        template: "${nodes.<node_id>[0].<column>} or process ${nodes.<node_id>} in javascript_code",
      },
    ],
    copy_examples: [
      "${nodes.create_payment.id}",
      "${nodes.get_patient.email}",
      "${nodes.list[0].total}",
    ],
    avoid: [
      "${nodes.<id>.rows[0].id}",
      "${nodes.<id>.count} as row field access",
    ],
    search_keywords: ["sql", "database", "insert returning", "limit 1", "rows"],
  },

  stripe: {
    runtime_shape: "integration_object",
    cardinality_default: "single",
    placeholder_patterns: [
      {
        when: "checkout session",
        template: "${nodes.<node_id>.output.metadata.url}",
      },
      {
        when: "checkout / portal session id",
        template: "${nodes.<node_id>.output.metadata.id}",
      },
    ],
    copy_examples: [
      "${nodes.checkout.output.metadata.url}",
      "${nodes.checkout.output.metadata.id}",
      "${nodes.portal.output.metadata.url}",
    ],
    avoid: [
      "${nodes.checkout.url}",
      "${nodes.checkout.id}",
      "${nodes.checkout.session_id}",
    ],
    search_keywords: ["stripe", "checkout", "payment", "metadata", "url", "portal"],
  },

  dypai_storage: {
    runtime_shape: "integration_object",
    cardinality_default: "single",
    placeholder_patterns: [
      { when: "uploaded file path", template: "${nodes.<node_id>.storage_path}" },
      { when: "signed URL", template: "${nodes.<node_id>.signed_url}" },
    ],
    copy_examples: [
      "${nodes.upload.storage_path}",
      "${nodes.upload.signed_url}",
    ],
    avoid: ["${nodes.upload.url}"],
    search_keywords: ["storage", "upload", "signed url", "file"],
  },

  agent: {
    runtime_shape: "integration_object",
    cardinality_default: "single",
    placeholder_patterns: [
      { when: "text reply", template: "${nodes.<node_id>.content}" },
      { when: "structured output", template: "${nodes.<node_id>.object.<field>}" },
    ],
    copy_examples: ["${nodes.assistant.content}", "${nodes.assistant.object.answer}"],
    avoid: ["${nodes.agent.text}"],
    search_keywords: ["agent", "llm", "content", "object"],
  },

  http_request: {
    runtime_shape: "integration_object",
    cardinality_default: "single",
    placeholder_patterns: [
      { when: "response body field", template: "${nodes.<node_id>.body.<field>}" },
    ],
    copy_examples: ["${nodes.api.body.id}"],
    avoid: ["Do not read response fields directly; the HTTP response body is under ${nodes.<id>.body}."],
    search_keywords: ["http", "api", "request"],
  },

  gmail: {
    runtime_shape: "integration_object",
    cardinality_default: "single",
    placeholder_patterns: [
      {
        when: "message id returned by search_messages",
        template: "${nodes.<node_id>.messages[0].id}",
      },
      {
        when: "plain-text body returned by get_message",
        template: "${nodes.<node_id>.text}",
      },
      {
        when: "sent message id returned by send_email",
        template: "${nodes.<node_id>.id}",
      },
    ],
    copy_examples: [
      "${nodes.search_inbox.messages[0].id}",
      "${nodes.read_message.text}",
      "${nodes.send_reply.id}",
    ],
    avoid: [
      "Use Gmail for Gmail API search/read/send; use email_smtp only for generic SMTP sending.",
      "Do not read a search result as ${nodes.<id>.id}; search_messages returns messages[].",
    ],
    search_keywords: [
      "gmail",
      "google mail",
      "inbox",
      "search email",
      "read email",
      "send email oauth",
    ],
  },

  google_drive: {
    runtime_shape: "integration_object",
    cardinality_default: "single",
    placeholder_patterns: [
      {
        when: "file id returned by list_files",
        template: "${nodes.<node_id>.files[0].id}",
      },
      {
        when: "downloaded file contents",
        template: "${nodes.<node_id>.content_base64}",
      },
      {
        when: "uploaded file id",
        template: "${nodes.<node_id>.id}",
      },
    ],
    copy_examples: [
      "${nodes.list_drive_files.files[0].id}",
      "${nodes.download_file.content_base64}",
      "${nodes.upload_file.web_view_link}",
    ],
    avoid: [
      "upload_file expects content_base64, not raw binary or a local filesystem path.",
      "Do not read a list result as ${nodes.<id>.id}; list_files returns files[].",
    ],
    search_keywords: [
      "google drive",
      "drive files",
      "list files",
      "upload file",
      "download file",
      "shared drive",
      "google docs export",
    ],
  },

  javascript_code: {
    runtime_shape: "custom",
    placeholder_patterns: [
      {
        when: "request field after DB/API steps",
        template: "Use input.date (or ctx.input.date in code()) — NOT data.date",
      },
      {
        when: "previous step output",
        template: "Use nodes.<step_id> or ctx.nodes.<step_id>",
      },
      {
        when: "inside code / code_file only — not workflow template fields",
        template: "Use ctx.input / ctx.nodes in JavaScript or code(fn), not ${input.*} in .code strings",
      },
    ],
    copy_examples: [
      "input.date",
      "nodes.fetch_orders",
      "ctx.input.date in code((ctx) => ...)",
    ],
    avoid: [
      "data.date when earlier steps exist (data = previous output, not request)",
      "${input.email} inside raw javascript_code.code strings",
      "${where.join(' AND ')} inside workflow YAML strings",
    ],
    search_keywords: ["javascript", "code", "input", "nodes", "data legacy", "code()"],
  },
};

function operationKeywords(parameters: DypaiParameter[] | undefined): string[] {
  const keywords: string[] = [];
  for (const parameter of parameters ?? []) {
    if (parameter.name !== "operation" || parameter.type !== "options") continue;
    for (const option of parameter.options ?? []) {
      if (option.value != null) keywords.push(String(option.value));
      if (option.name) keywords.push(String(option.name));
    }
  }
  return [...new Set(keywords)];
}

function outputPropertyNames(schema: NodeOutputSchema | undefined): string[] {
  if (!schema) return [];
  if (schema.type === "object") return Object.keys(schema.properties ?? {});
  return Object.keys(schema.items?.properties ?? {});
}

function deriveNodeAgentHints(nodeType: string, source: NodeAgentHintsSource): NodeAgentHints {
  const schema = source.output_schema;
  const isMany = schema?.type === "array";
  const fields = outputPropertyNames(schema);
  const copyFields = fields.slice(0, 3);
  const copyExamples = isMany
    ? copyFields.length > 0
      ? copyFields.map((field) => `\${nodes.<node_id>[0].${field}}`)
      : ["${nodes.<node_id>[0].<field>}", "${nodes.<node_id>}"]
    : copyFields.length > 0
      ? copyFields.map((field) => `\${nodes.<node_id>.${field}}`)
      : ["${nodes.<node_id>}"];

  const placeholder_patterns = isMany
    ? [
        { when: "first item field", template: "${nodes.<node_id>[0].<field>}" },
        { when: "all returned items", template: "${nodes.<node_id>}" },
      ]
    : [{ when: "documented result field", template: "${nodes.<node_id>.<field>}" }];

  return {
    runtime_shape: isMany ? "array_of_rows" : "integration_object",
    cardinality_default: schema?.cardinality ?? (isMany ? "many" : "single"),
    placeholder_patterns,
    copy_examples: copyExamples,
    avoid: [
      "Do not invent result fields that are absent from output_schema.",
      "Do not invent operation names or parameters; use input_schema and its operation enum.",
    ],
    search_keywords: [
      nodeType,
      source.displayName ?? "",
      source.description ?? "",
      ...operationKeywords(source.parameters),
    ].filter(Boolean),
  };
}

export function getNodeAgentHints(
  nodeType: string,
  source?: NodeAgentHintsSource,
): NodeAgentHints | undefined {
  const explicit = NODE_AGENT_HINTS[nodeType];
  if (explicit) return explicit;
  return source ? deriveNodeAgentHints(nodeType, source) : undefined;
}

export function buildAgentHintsSearchText(nodeType: string, hints: NodeAgentHints): string {
  const parts = [
    nodeType,
    hints.runtime_shape,
    ...(hints.search_keywords || []),
    ...hints.copy_examples,
    ...hints.avoid,
    ...hints.placeholder_patterns.map((p) => `${p.when} ${p.template}`),
  ];
  return parts.join(" ");
}
