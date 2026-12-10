/**
 * Merges Smart Upload / Smart Download protocol fields from the HTTP request body
 * into dypai_storage step parameters when the flow did not wire them explicitly.
 *
 * Order: resolve step placeholders first, then fill only `undefined` slots from body.
 * Does NOT infer `operation` — the step (or SDK params) must set it.
 */

const STORAGE_PASSTHROUGH_BY_OPERATION: Record<string, readonly string[]> = {
  upload: [
    "file_path",
    "path",
    "url",
    "filename",
    "content_type",
    "size_bytes",
    "confirm",
    "client_upload",
    "storage_path",
    "content",
    "prefix",
    "entity_id",
  ],
  download: ["file_path", "file_id", "expires_minutes", "download"],
  read: ["file_path", "file_id"],
  list: ["prefix", "page", "per_page"],
  delete: ["file_path", "file_id", "confirm"],
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function applyStorageHttpPassthrough(
  resolvedParams: Record<string, unknown>,
  httpBody: unknown,
): Record<string, unknown> {
  if (!isPlainObject(httpBody)) {
    return resolvedParams;
  }

  const operation = resolvedParams.operation;
  if (typeof operation !== "string" || !operation.trim()) {
    return resolvedParams;
  }

  const fields = STORAGE_PASSTHROUGH_BY_OPERATION[operation];
  if (!fields?.length) {
    return resolvedParams;
  }

  const merged = { ...resolvedParams };
  for (const field of fields) {
    if (merged[field] !== undefined) continue;
    const fromBody = httpBody[field];
    if (fromBody !== undefined) {
      merged[field] = fromBody;
    }
  }

  return merged;
}
