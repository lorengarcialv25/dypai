export type ResponseCardinality = "single" | "many" | "zero_or_one";

export interface EndpointResponseContract {
  response_cardinality?: unknown;
  output?: unknown;
  name?: string;
}

export function parseResponseCardinality(raw: unknown): ResponseCardinality | null {
  if (raw == null || raw === "") return null;
  if (raw === "single" || raw === "many" || raw === "zero_or_one") return raw;
  return null;
}

export function normalizePublicResponse(
  raw: unknown,
  endpoint: EndpointResponseContract,
): unknown {
  const cardinality = parseResponseCardinality(endpoint.response_cardinality);

  if (cardinality == null) {
    return raw;
  }

  if (cardinality === "single") {
    if (!Array.isArray(raw)) return raw;
    if (raw.length === 0) {
      throw new Error(
        `Endpoint "${endpoint.name ?? "unknown"}" declared response_cardinality: single but returned 0 rows.`,
      );
    }
    return raw[0];
  }

  if (cardinality === "zero_or_one") {
    if (!Array.isArray(raw)) return raw;
    return raw[0] ?? null;
  }

  return raw;
}
