/**
 * Generates grouped authoring capabilities from resolved engine nodes.
 * Output is synced to public.capability_catalog* tables and consumed by workflow-core.
 */

import { parametersToJsonSchema } from "./jsonSchema";
import { getAllOperationOptionValues } from "./operationOptions";
import { resolveNodeOutputSchema } from "./outputSchemas";
import type { DypaiNodeDefinition, DypaiParameter } from "./types";

export type EngineBindingJson = {
  node_type: string;
  operation?: string;
  parameter_map?: Record<string, string>;
  static_parameters?: Record<string, unknown>;
  adapter?: "dypai.db" | "dypai.email";
};

export type CapabilityOperationRecord = {
  id: string;
  group_id: string;
  operation: string;
  name: string;
  description?: string;
  authoring_signature: string;
  input_schema: Record<string, unknown>;
  output_schema?: Record<string, unknown>;
  required_credentials?: string[];
  side_effects?: string[];
  examples?: Record<string, unknown>[];
  engine_binding: EngineBindingJson;
};

export type CapabilityGroupRecord = {
  id: string;
  namespace: string;
  resource: string;
  version: number;
  label: string;
  category: string;
  provider?: string;
  docs?: string;
  operations: CapabilityOperationRecord[];
};

export type CapabilityCatalogRecord = {
  version: "capability-catalog.v1";
  engine_version?: string;
  content_hash?: string;
  synced_at?: string;
  groups: CapabilityGroupRecord[];
};

function asCatalogSchema(schema: object): Record<string, unknown> {
  return schema as unknown as Record<string, unknown>;
}

function optionalCatalogSchema(schema: object | undefined): Record<string, unknown> | undefined {
  return schema ? asCatalogSchema(schema) : undefined;
}

type AuthoringGroupSeed = {
  id: string;
  label: string;
  category: string;
  docs?: string;
  operations: Array<{
    operation: string;
    name: string;
    description?: string;
    authoring_signature: string;
    input_schema: Record<string, unknown>;
    output_schema?: Record<string, unknown>;
    side_effects?: string[];
    engine_binding: EngineBindingJson;
  }>;
};

const AUTHORING_GROUP_SEEDS: AuthoringGroupSeed[] = [
  {
    id: "dypai.db",
    label: "DYPAI Database",
    category: "database",
    docs: "Declarative and SQL database operations backed by Postgres.",
    operations: [
      {
        operation: "query",
        name: "Run SQL query",
        description: "Execute explicit SQL against Postgres.",
        authoring_signature: "dypai.db.query({ sql, params?, resultContractVersion? })",
        input_schema: {
          type: "object",
          required: ["sql"],
          properties: {
            sql: { type: "string" },
            params: { type: "object" },
            // Advertised so a compiler can refuse v2 against an engine that would drop it (DYP-400).
            outputCardinality: { type: "string", enum: ["single", "zero_or_one", "many"] },
            resultContractVersion: { type: "integer", enum: [1, 2] },
          },
        },
        side_effects: ["db.read"],
        engine_binding: { node_type: "dypai_database", operation: "query", adapter: "dypai.db" },
      },
      {
        operation: "insert",
        name: "Insert row",
        authoring_signature: "dypai.db.insert({ table, values, returning? })",
        input_schema: {
          type: "object",
          required: ["table", "values"],
          properties: {
            table: { type: "string" },
            values: { type: "object" },
            returning: { type: "array", items: { type: "string" } },
          },
        },
        side_effects: ["db.write"],
        engine_binding: { node_type: "dypai_database", operation: "query", adapter: "dypai.db" },
      },
      {
        operation: "update",
        name: "Update rows",
        authoring_signature: "dypai.db.update({ table, where, set, returning? })",
        input_schema: {
          type: "object",
          required: ["table", "where", "set"],
          properties: {
            table: { type: "string" },
            where: { type: "object" },
            set: { type: "object" },
            returning: { type: "array", items: { type: "string" } },
          },
        },
        side_effects: ["db.write"],
        engine_binding: { node_type: "dypai_database", operation: "query", adapter: "dypai.db" },
      },
      {
        operation: "list",
        name: "List rows",
        authoring_signature: "dypai.db.list({ table, where?, orderBy?, limit?, offset? })",
        input_schema: {
          type: "object",
          required: ["table"],
          properties: {
            table: { type: "string" },
            where: { type: "object" },
            orderBy: { type: "string" },
            limit: {},
            offset: {},
          },
        },
        side_effects: ["db.read"],
        engine_binding: { node_type: "dypai_database", operation: "query", adapter: "dypai.db" },
      },
    ],
  },
  {
    id: "dypai.email",
    label: "DYPAI Email",
    category: "communications",
    docs: "Send transactional email through configured DYPAI email providers.",
    operations: [
      {
        operation: "send",
        name: "Send email",
        description:
          "Send managed email. Attachments: up to 10, base64 plus body ≤ 35 MB. Retries of the same run send the email once.",
        authoring_signature:
          "dypai.email.send({ to, subject, body, cc?, bcc?, reply_to?, from_name?, attachments? })",
        input_schema: {
          type: "object",
          required: ["to", "subject", "body"],
          properties: {
            to: {},
            subject: { type: "string" },
            body: { type: "string" },
            cc: {},
            bcc: {},
            reply_to: {},
            from_name: { type: "string" },
            attachments: {
              type: "array",
              maxItems: 10,
              description:
                "Each item is { storage: { bucket, path }, filename? } (a file in this project's storage; the output of " +
                "dypai.pdf.renderHtml can be passed as storage) or { filename, content, content_type? } with base64 content. " +
                "Remote URLs ({ path }) are rejected.",
              items: {
                oneOf: [
                  {
                    type: "object",
                    required: ["storage"],
                    additionalProperties: false,
                    properties: {
                      storage: {
                        type: "object",
                        required: ["bucket", "path"],
                        properties: { bucket: { type: "string" }, path: { type: "string" } },
                      },
                      filename: { type: "string" },
                    },
                  },
                  {
                    type: "object",
                    required: ["filename", "content"],
                    additionalProperties: false,
                    properties: {
                      filename: { type: "string" },
                      content: { type: "string", description: "Base64 file content." },
                      content_type: { type: "string" },
                    },
                  },
                ],
              },
            },
          },
        },
        side_effects: ["email.send"],
        engine_binding: { node_type: "dypai_mail", adapter: "dypai.email" },
      },
    ],
  },
];

const STRIPE_GROUP_RULES: Array<{ pattern: RegExp; resource: string }> = [
  { pattern: /checkout|billing_portal/, resource: "checkout" },
  { pattern: /balance/, resource: "balance" },
  { pattern: /product/, resource: "products" },
  { pattern: /price/, resource: "prices" },
  { pattern: /customer/, resource: "customers" },
  { pattern: /payment_intent/, resource: "payment_intents" },
  { pattern: /charge/, resource: "charges" },
  { pattern: /subscription/, resource: "subscriptions" },
  { pattern: /invoice/, resource: "invoices" },
  { pattern: /event/, resource: "events" },
];

function splitCapabilityId(id: string): { namespace: string; resource: string } {
  const dot = id.indexOf(".");
  if (dot <= 0) return { namespace: id, resource: id };
  return { namespace: id.slice(0, dot), resource: id.slice(dot + 1) };
}

function snakeToCamel(value: string): string {
  return value.replace(/_([a-z])/g, (_, char: string) => char.toUpperCase());
}

function buildSignature(groupId: string, operation: string, required: string[]): string {
  const requiredPart = required.length ? required.join(", ") : "";
  const optionalSuffix = required.length ? ", ..." : "...";
  return `${groupId}.${operation}({ ${requiredPart}${optionalSuffix} })`;
}

const EXPLICIT_OPERATION_EXAMPLES: Record<string, Record<string, unknown>> = {
  "gmail.search_messages": {
    credential_id: "<gmail_credential_id>",
    query: "is:unread",
    max_results: 20,
  },
  "gmail.get_message": {
    credential_id: "<gmail_credential_id>",
    message_id: "${nodes.search_inbox.messages[0].id}",
  },
  "gmail.send_email": {
    credential_id: "<gmail_credential_id>",
    to: "user@example.com",
    subject: "Hello",
    text: "Message body",
  },
  "google_drive.list_files": {
    credential_id: "<google_drive_credential_id>",
    query: "name contains 'invoice'",
    page_size: 50,
  },
  "google_drive.upload_file": {
    credential_id: "<google_drive_credential_id>",
    file_name: "report.pdf",
    mime_type: "application/pdf",
    content_base64: "<base64_content>",
  },
  "google_drive.download_file": {
    credential_id: "<google_drive_credential_id>",
    file_id: "${nodes.list_drive_files.files[0].id}",
  },
  "google_calendar.event_create": {
    credential_id: "<google_calendar_credential_id>",
    resource: "event",
    calendar_id: "primary",
    summary: "Customer onboarding call",
    start: "2026-08-13T09:00:00+02:00",
    end: "2026-08-13T09:30:00+02:00",
    timezone: "Europe/Madrid",
    attendees: "customer@example.com",
    send_updates: "all",
  },
  "microsoft_outlook.message_send": {
    credential_id: "<microsoft_outlook_credential_id>",
    resource: "message",
    to: "customer@example.com",
    subject: "Your appointment is confirmed",
    content: "<p>We look forward to seeing you.</p>",
    html: true,
    save_to_sent: true,
  },
  "salesforce.record_create": {
    credential_id: "<salesforce_credential_id>",
    sobject: "Lead",
    data: {
      FirstName: "Ana",
      LastName: "García",
      Company: "Acme",
      Email: "ana@example.com",
    },
  },
  "supabase.row_get_many": {
    credential_id: "<supabase_credential_id>",
    table: "customers",
    schema: "public",
    filters: [{ column: "status", operator: "eq", value: "active" }],
    select: "id,name,email,status",
    order_by: "created_at",
    order_direction: "desc",
    limit: 50,
  },
};

const EXAMPLE_FIELD_PRIORITY = [
  "query",
  "name",
  "title",
  "subject",
  "text",
  "body",
  "content",
  "email",
  "to",
  "url",
  "limit",
];

function exampleValue(name: string, schema: Record<string, any>): unknown {
  if (schema.default !== undefined) return schema.default;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  if (schema.format === "email" || name.includes("email")) return "user@example.com";
  if (schema.format === "uri" || name.endsWith("_url") || name === "url") return "https://example.com";
  if (schema.format === "uuid" || name === "credential_id") return `<${name}>`;
  if (name.endsWith("_id")) return `<${name}>`;
  if (name.includes("base64")) return "<base64_content>";
  if (schema.type === "boolean") return true;
  if (schema.type === "number" || schema.type === "integer") return 1;
  if (schema.type === "array") return [];
  if (schema.type === "object") return {};
  return `<${name}>`;
}

function buildOperationExamples(operation: CapabilityOperationRecord): Record<string, unknown>[] {
  if (operation.examples?.length) return operation.examples;

  const engineOperation = operation.engine_binding.operation ?? operation.operation;
  const explicit = EXPLICIT_OPERATION_EXAMPLES[
    `${operation.engine_binding.node_type}.${engineOperation}`
  ];
  if (explicit) return [explicit];

  const schema = operation.input_schema ?? {};
  const properties = (schema.properties ?? {}) as Record<string, Record<string, any>>;
  const required = Array.isArray(schema.required) ? schema.required.map(String) : [];
  const selected = new Set(required);

  for (const [name, property] of Object.entries(properties)) {
    if (property.default !== undefined) selected.add(name);
  }
  for (const preferred of EXAMPLE_FIELD_PRIORITY) {
    if (preferred in properties) selected.add(preferred);
  }
  for (const name of Object.keys(properties)) {
    if (selected.size >= Math.max(required.length, 6)) break;
    selected.add(name);
  }

  const example: Record<string, unknown> = {};
  for (const name of selected) {
    const property = properties[name];
    if (property) example[name] = exampleValue(name, property);
  }
  return [example];
}

function getOperationOptions(node: DypaiNodeDefinition): Array<{ value: string; label: string }> {
  const values = getAllOperationOptionValues(node);
  if (values.length === 0) return [];

  const labels = new Map<string, string>();
  for (const param of node.parameters) {
    if (param.name !== "operation" || param.type !== "options") continue;
    for (const option of param.options ?? []) {
      if (option?.value == null) continue;
      const value = String(option.value);
      if (!labels.has(value)) {
        labels.set(value, String(option.name || option.value));
      }
    }
  }

  return values.map((value) => ({
    value,
    label: labels.get(value) ?? value,
  }));
}

/**
 * When building a per-operation capability schema, strip `displayOptions.show.operation`
 * so fields that are required for the already-selected operation become top-level
 * `required` instead of remaining behind an `allOf` condition on `operation`
 * (which capability callers never send).
 */
function stripResolvedOperationDisplayOptions(param: DypaiParameter): DypaiParameter {
  const show = param.displayOptions?.show;
  if (!show || !("operation" in show)) return param;

  const { operation: _operation, ...restShow } = show;
  const hide = param.displayOptions?.hide;
  const hasShow = Object.keys(restShow).length > 0;
  const hasHide = Boolean(hide && Object.keys(hide).length > 0);

  if (!hasShow && !hasHide) {
    const { displayOptions: _displayOptions, ...rest } = param;
    return rest as DypaiParameter;
  }

  return {
    ...param,
    displayOptions: {
      ...(hasHide ? { hide } : {}),
      ...(hasShow ? { show: restShow } : {}),
    },
  };
}

function visibleParametersForOperation(node: DypaiNodeDefinition, operationValue: string): DypaiParameter[] {
  return node.parameters
    .filter((param) => {
      if (param.name === "operation") return false;
      const show = param.displayOptions?.show?.operation;
      if (!show) return true;
      return show.includes(operationValue);
    })
    .map(stripResolvedOperationDisplayOptions);
}

function stripeGroupForOperation(engineOperation: string): string {
  const normalized = engineOperation.replace(/^stripe_/, "");
  for (const rule of STRIPE_GROUP_RULES) {
    if (rule.pattern.test(normalized)) return rule.resource;
  }
  return normalized.split("_")[0] || "general";
}

function stripeCapabilityOperationName(engineOperation: string, resource: string): string {
  const normalized = engineOperation.replace(/^stripe_/, "");
  if (resource === "checkout") {
    if (normalized.includes("billing_portal")) return "createBillingPortalSession";
    if (normalized.includes("checkout")) return "createSession";
  }
  const resourcePrefix = resource.replace(".", "_");
  const withoutResource = normalized.startsWith(`${resourcePrefix}_`)
    ? normalized.slice(resourcePrefix.length + 1)
    : normalized.replace(new RegExp(`^${resourcePrefix}`), "").replace(/^_/, "");
  return snakeToCamel(withoutResource || normalized);
}

function stripeCapabilityOperation(
  engineOperation: string,
  label: string,
  node: DypaiNodeDefinition,
): { groupId: string; operation: CapabilityOperationRecord } {
  const resource = stripeGroupForOperation(engineOperation);
  const groupId = `stripe.${resource.replace(/_/g, ".")}`;
  const operation = stripeCapabilityOperationName(engineOperation, resource);
  const visible = visibleParametersForOperation(node, engineOperation);
  const inputSchema = parametersToJsonSchema(visible);
  const required = Array.isArray(inputSchema.required) ? inputSchema.required.map(String) : [];

  return {
    groupId,
    operation: {
      id: `${groupId}.${operation}`,
      group_id: groupId,
      operation,
      name: label,
      description: label,
      authoring_signature: buildSignature(groupId, operation, required),
      input_schema: asCatalogSchema(inputSchema),
      output_schema: optionalCatalogSchema(resolveNodeOutputSchema(node.type, node.output_schema)),
      required_credentials: node.credentials?.required ? [node.credentials.type] : [],
      engine_binding: {
        node_type: node.type,
        operation: engineOperation,
      },
    },
  };
}

function operationSelectorGroups(node: DypaiNodeDefinition, groupId: string, label: string, category: string): CapabilityGroupRecord | null {
  const options = getOperationOptions(node);
  if (!options.length) return null;

  const { namespace, resource } = splitCapabilityId(groupId);
  const operations: CapabilityOperationRecord[] = options.map((option) => {
    const visible = visibleParametersForOperation(node, option.value);
    const inputSchema = parametersToJsonSchema(visible);
    const required = Array.isArray(inputSchema.required) ? inputSchema.required.map(String) : [];
    const operationName = snakeToCamel(option.value);
    return {
      id: `${groupId}.${operationName}`,
      group_id: groupId,
      operation: operationName,
      name: option.label,
      description: option.label,
      authoring_signature: buildSignature(groupId, operationName, required),
      input_schema: asCatalogSchema(inputSchema),
      output_schema: optionalCatalogSchema(resolveNodeOutputSchema(node.type, node.output_schema)),
      required_credentials: node.credentials?.type ? [node.credentials.type] : undefined,
      engine_binding: {
        node_type: node.type,
        operation: option.value,
      },
    };
  });

  return {
    id: groupId,
    namespace,
    resource,
    version: 1,
    label,
    category,
    provider: node.displayName,
    docs: node.description,
    operations,
  };
}

/**
 * The one generic node, and the one the long tail of APIs goes through.
 *
 * This bespoke builder exists to flatten the node's `operation` parameter into
 * a single `request` operation. Being bespoke, it silently stopped copying two
 * fields the generic builder carries — `provider` and `required_credentials` —
 * so `dypai.http.request` was the only credential-taking operation in the whole
 * catalog shipping without its credential type.
 *
 * The agent reads that catalog to decide what a node needs. For a named
 * provider it sees `["slack"]` and asks for `slack`. Here it saw nothing, and a
 * gap that does not announce itself gets a guess instead of a question: a user
 * wiring SerpApi was asked twice for a credential of type `api_key`, which does
 * not exist, and lost five hours to a form that could never be completed.
 *
 * Anything the generic builder copies has to be copied here too.
 */
function httpRequestGroup(node: DypaiNodeDefinition): CapabilityGroupRecord {
  const visible = node.parameters.filter((param) => param.name !== "operation");
  const inputSchema = parametersToJsonSchema(visible);
  const required = Array.isArray(inputSchema.required) ? inputSchema.required.map(String) : [];
  return {
    id: "dypai.http",
    namespace: "dypai",
    resource: "http",
    version: 1,
    label: "HTTP Request",
    category: "core",
    provider: node.displayName,
    docs: node.description,
    operations: [{
      id: "dypai.http.request",
      group_id: "dypai.http",
      operation: "request",
      name: "HTTP request",
      description: node.description,
      authoring_signature: buildSignature("dypai.http", "request", required),
      input_schema: asCatalogSchema(inputSchema),
      output_schema: optionalCatalogSchema(resolveNodeOutputSchema(node.type, node.output_schema)),
      required_credentials: node.credentials?.type ? [node.credentials.type] : undefined,
      side_effects: ["http.response"],
      engine_binding: { node_type: node.type },
    }],
  };
}

/**
 * Catalog facts a node definition cannot express: the authoring category used by
 * workflow-core fixtures and the side effects an operation has.
 */
const CAPABILITY_GROUP_OVERRIDES: Record<string, { category?: string; side_effects?: string[] }> = {
  pdf_render: { category: "documents", side_effects: ["storage.write"] },
};

function nodeTypeToGroupId(nodeType: string): string {
  const map: Record<string, string> = {
    dypai_storage: "dypai.storage",
    dypai_auth: "dypai.auth",
    google_sheets: "google.sheets",
    google_drive: "google.drive",
    gmail: "google.gmail",
    email_smtp: "email.smtp",
    resend: "email.resend",
    telegram: "telegram.messages",
    telegram_trigger: "telegram.webhook",
    pdf_render: "dypai.pdf",
  };
  return map[nodeType] || nodeType.replace(/_/g, ".");
}

function groupsFromAuthoringSeeds(): CapabilityGroupRecord[] {
  return AUTHORING_GROUP_SEEDS.map((seed) => {
    const { namespace, resource } = splitCapabilityId(seed.id);
    return {
      id: seed.id,
      namespace,
      resource,
      version: 1,
      label: seed.label,
      category: seed.category,
      docs: seed.docs,
      operations: seed.operations.map((operation) => ({
        id: `${seed.id}.${operation.operation}`,
        group_id: seed.id,
        operation: operation.operation,
        name: operation.name,
        description: operation.description,
        authoring_signature: operation.authoring_signature,
        input_schema: operation.input_schema,
        output_schema: operation.output_schema,
        side_effects: operation.side_effects,
        engine_binding: operation.engine_binding,
      })),
    };
  });
}

function groupsFromNode(nodeType: string, node: DypaiNodeDefinition): CapabilityGroupRecord[] {
  if (nodeType === "http_request") {
    return [httpRequestGroup(node)];
  }

  if (nodeType === "stripe") {
    const grouped = new Map<string, CapabilityGroupRecord>();
    for (const option of getOperationOptions(node)) {
      const { groupId, operation } = stripeCapabilityOperation(option.value, option.label, node);
      const existing = grouped.get(groupId);
      const { namespace, resource } = splitCapabilityId(groupId);
      if (!existing) {
        grouped.set(groupId, {
          id: groupId,
          namespace,
          resource,
          version: 1,
          label: `Stripe ${resource.replace(/_/g, " ")}`,
          category: "payments",
          provider: "Stripe",
          docs: node.description,
          operations: [operation],
        });
      } else {
        existing.operations.push(operation);
      }
    }
    return [...grouped.values()];
  }

  const groupId = nodeTypeToGroupId(nodeType);
  const overrides = CAPABILITY_GROUP_OVERRIDES[nodeType];
  const group = operationSelectorGroups(
    node,
    groupId,
    node.displayName,
    overrides?.category || node.category || "general",
  );
  if (group && overrides?.side_effects) {
    for (const operation of group.operations) operation.side_effects = [...overrides.side_effects];
  }
  return group ? [group] : [];
}

export function generateCapabilityCatalog(
  registry: Map<string, DypaiNodeDefinition>,
): CapabilityCatalogRecord {
  const groups = new Map<string, CapabilityGroupRecord>();

  for (const seedGroup of groupsFromAuthoringSeeds()) {
    groups.set(seedGroup.id, seedGroup);
  }

  for (const [nodeType, node] of registry.entries()) {
    if (nodeType.includes(".")) continue;
    if (["dypai_database", "resend"].includes(nodeType)) continue;
    for (const group of groupsFromNode(nodeType, node)) {
      const existing = groups.get(group.id);
      if (!existing) {
        groups.set(group.id, group);
        continue;
      }
      const known = new Set(existing.operations.map((operation) => operation.id));
      for (const operation of group.operations) {
        if (!known.has(operation.id)) existing.operations.push(operation);
      }
    }
  }

  return {
    version: "capability-catalog.v1",
    groups: [...groups.values()]
      .map((group) => ({
        ...group,
        operations: [...group.operations]
          .map((operation) => ({
            ...operation,
            examples: buildOperationExamples(operation),
          }))
          .sort((a, b) => a.operation.localeCompare(b.operation)),
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
}

export function flattenCapabilityCatalog(catalog: CapabilityCatalogRecord): Array<CapabilityGroupRecord & {
  operation_rows: CapabilityOperationRecord[];
}> {
  return catalog.groups.map((group) => ({
    ...group,
    operation_rows: group.operations,
  }));
}
