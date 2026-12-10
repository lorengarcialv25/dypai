import * as actions from "./actions";
import type { NodeExecutionContext, NodeValidationIssue } from "../types";
import { logger } from "../../../core/logger";

const storageActions = Object.entries(actions)
  .filter(([name, action]) => name.endsWith("Node") && typeof action === "object")
  .map(([_, action]) => action as any);

// Parameters that belong to dypai_database, NOT dypai_storage.
// If the agent sends these, it confused the two nodes.
const DATABASE_ONLY_PARAMS = [
  "schema_name", "table_name", "filters", "data",
  "sort_by", "order", "limit", "offset", "columns",
  "where", "condition", "record_id",
];

const VALID_OPERATIONS = ["upload", "download", "read", "list", "delete"];

export const DypaiStorageNode = {
  type: "dypai_storage",
  displayName: "DYPAI Storage",
  description: "Unified node for uploading, downloading, reading, listing and deleting files in DYPAI storage.",
  icon: "lucide:file-json",
  version: "1.2.0",
  category: "Storage",
  parameters: [
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      options: [
        { name: "Upload", value: "upload" },
        { name: "Download (signed URL)", value: "download" },
        { name: "Read (file content)", value: "read" },
        { name: "List", value: "list" },
        { name: "Delete", value: "delete" },
      ],
      required: true,
    },
    {
      name: "bucket",
      displayName: "Bucket",
      type: "string",
      default: "dypai-storage",
      required: true,
    },
    {
      name: "file_path",
      displayName: "File path",
      type: "string",
      description: "Destination path for upload, or object path for download/read/delete.",
      displayOptions: { show: { operation: ["upload", "download", "read", "delete"] } },
    },
    {
      name: "file_id",
      displayName: "File ID",
      type: "string",
      description: "Alternative to file_path for download/read/delete.",
      visibility: "agent",
      displayOptions: { show: { operation: ["download", "read", "delete"] } },
    },
    {
      name: "content",
      displayName: "Content",
      type: "string",
      description: "File content for server-side upload. Supports plain text or data:<mime>;base64,... strings.",
      displayOptions: { show: { operation: ["upload"] } },
    },
    {
      name: "filename",
      displayName: "Filename",
      type: "string",
      description: "Original/display filename. Defaults to basename(file_path).",
      visibility: "agent",
      displayOptions: { show: { operation: ["upload"] } },
    },
    {
      name: "storage_path",
      displayName: "Storage path",
      type: "string",
      description: "Physical storage path returned by the signed upload prepare step; used when confirming uploads.",
      visibility: "agent",
      displayOptions: { show: { operation: ["upload"] } },
    },
    {
      name: "content_type",
      displayName: "Content type",
      type: "string",
      description: "MIME type. Required for signed upload prepare; inferred from content for server-side upload when possible.",
      visibility: "agent",
      displayOptions: { show: { operation: ["upload"] } },
    },
    {
      name: "size_bytes",
      displayName: "Size bytes",
      type: "number",
      description: "File size in bytes. Required for signed upload prepare.",
      visibility: "agent",
      displayOptions: { show: { operation: ["upload"] } },
    },
    {
      name: "client_upload",
      displayName: "Client upload",
      type: "boolean",
      default: true,
      description: "true prepares a signed upload URL when content is omitted; false requires content and uploads from the workflow/API.",
      visibility: "agent",
      displayOptions: { show: { operation: ["upload"] } },
    },
    {
      name: "confirm",
      displayName: "Confirm upload",
      type: "boolean",
      description: "Set true after a client-side signed upload to verify and register the uploaded object.",
      visibility: "agent",
      displayOptions: { show: { operation: ["upload", "delete"] } },
    },
    {
      name: "entity_id",
      displayName: "Entity ID",
      type: "string",
      description: "Optional application/entity id echoed back in upload results.",
      visibility: "agent",
      displayOptions: { show: { operation: ["upload"] } },
    },
    {
      name: "prefix",
      displayName: "Prefix",
      type: "string",
      description: "Folder-like prefix for list, or upload destination prefix.",
      displayOptions: { show: { operation: ["list", "upload"] } },
    },
  ],

  input_schema: {
    type: "object",
    required: ["operation", "bucket"],
    additionalProperties: true,
    properties: {
      operation: {
        type: "string",
        enum: VALID_OPERATIONS,
        description: "Storage operation to run.",
      },
      bucket: {
        type: "string",
        default: "dypai-storage",
        description: "Storage bucket name.",
      },
      file_path: {
        type: "string",
        description: "Required for upload. For download/read/delete, provide file_path or file_id.",
      },
      file_id: {
        type: "string",
        description: "Alternative to file_path for download/read/delete.",
      },
      content: {
        type: "string",
        description: "Server-side upload content. Supports plain text or data:<mime>;base64,... strings.",
      },
      filename: {
        type: "string",
        description: "Original/display filename. Defaults to basename(file_path).",
      },
      storage_path: {
        type: "string",
        description: "Physical path returned by signed upload prepare; used for confirm=true.",
      },
      content_type: {
        type: "string",
        description: "MIME type. Required for signed upload prepare; inferred for content uploads when possible.",
      },
      size_bytes: {
        type: "number",
        description: "File size in bytes. Required for signed upload prepare.",
      },
      client_upload: {
        type: "boolean",
        default: true,
        description: "true prepares a signed upload URL when content is omitted; false requires content.",
      },
      confirm: {
        type: "boolean",
        description: "true verifies/registers a previously client-uploaded object.",
      },
      entity_id: {
        type: "string",
        description: "Optional application/entity id echoed back in upload results.",
      },
      prefix: {
        type: "string",
        description: "Folder-like prefix for list, or upload destination prefix.",
      },
      expires_minutes: {
        type: "number",
        description: "Signed download URL lifetime in minutes.",
      },
      download: {
        type: "boolean",
        default: true,
        description: "For download: true forces attachment disposition.",
      },
      page: {
        type: "number",
        default: 1,
        description: "List page number.",
      },
      per_page: {
        type: "number",
        default: 20,
        description: "List page size, max 100.",
      },
    },
    allOf: [
      {
        if: { properties: { operation: { enum: ["upload"] } }, required: ["operation"] },
        then: { required: ["file_path"] },
      },
      {
        if: { properties: { operation: { enum: ["upload"] }, client_upload: { enum: [false] } }, required: ["operation", "client_upload"] },
        then: { required: ["content"] },
      },
    ],
  },

  validate: (params: Record<string, any>): NodeValidationIssue[] => {
    const issues: NodeValidationIssue[] = [];
    const { operation, bucket } = params;

    // 1. Reject database-only parameters — the agent confused dypai_storage with dypai_database
    //    Check key presence (not value) — even table_name: "" is wrong for a storage node
    const wrongParams = DATABASE_ONLY_PARAMS.filter((p) => p in params);
    if (wrongParams.length > 0) {
      issues.push({
        error: "invalid_parameter",
        detail: `dypai_storage does not accept: ${wrongParams.join(", ")}. These belong to dypai_database. ` +
                `Storage uses operation, bucket, file_path, content, prefix, and upload metadata fields such as content_type, size_bytes, confirm, and client_upload.`,
      });
    }

    // 2. Validate bucket is not empty or a default database value
    if (bucket && (bucket === "public" || bucket.startsWith("pg_"))) {
      issues.push({
        error: "invalid_parameter",
        detail: `'${bucket}' looks like a database schema, not a storage bucket name. ` +
                `Use a bucket name like 'documents', 'avatars', etc.`,
      });
    }

    // 3. Validate operation when it's a literal (not a placeholder like ${input.operation})
    if (operation && typeof operation === "string" && !operation.includes("${")) {
      if (!VALID_OPERATIONS.includes(operation)) {
        issues.push({
          error: "invalid_operation",
          detail: `Unknown storage operation '${operation}'. Valid: ${VALID_OPERATIONS.join(", ")}.`,
        });
      } else {
        // 4. Per-operation required parameter validation
        const hasFileRef = (params.file_path && params.file_path !== "") || (params.file_id && params.file_id !== "");
        const isPlaceholder = (v: any) => typeof v === "string" && v.includes("${");

        // Skip per-field checks if the value is a placeholder (resolved at runtime)
        const fileRefIsPlaceholder = isPlaceholder(params.file_path) || isPlaceholder(params.file_id);

        if (!hasFileRef && !fileRefIsPlaceholder) {
          switch (operation) {
            case "download":
            case "read":
            case "delete":
              issues.push({
                error: "parameter_missing",
                detail: `'${operation}' requires 'file_path' or 'file_id' to identify the file.`,
              });
              break;
            case "upload":
              if (!params.file_path && !isPlaceholder(params.file_path)) {
                issues.push({
                  error: "parameter_missing",
                  detail: `'upload' requires 'file_path' (the destination path in the bucket).`,
                });
              }
              break;
          }
        }
      }
    }

    return issues;
  },

  run: async (ctx: NodeExecutionContext) => {
    const { operation, ...params } = ctx.input;
    const initialData = ctx.context.initialData || {};

    logger.debug(`Storage operation: ${operation}`);

    // Inherit file_path from paths array (Python engine compatibility)
    if (!params.file_path && initialData.paths?.length > 0) {
      params.file_path = initialData.paths[0];
    }

    // Fields inherited from initialData per operation
    const inheritableFields: Record<string, string[]> = {
      upload: ["file_path", "storage_path", "filename", "content", "content_type", "size_bytes", "client_upload", "prefix", "entity_id", "confirm"],
      download: ["file_path", "file_id", "expires_minutes", "download"],
      read: ["file_path", "file_id"],
      delete: ["file_path", "file_id", "confirm"],
      list: [],
    };

    for (const field of inheritableFields[operation] || []) {
      if (params[field] === undefined && initialData[field] !== undefined) {
        params[field] = initialData[field];
      }
    }

    const action = storageActions.find(a => a.type === operation);

    if (!action) {
      throw new Error(`Storage operation not found: ${operation}`);
    }

    return await action.run({ ...ctx, input: params });
  }
};

export * from "./actions";
