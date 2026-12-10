import { BLOCKED_PATH_SEGMENTS, MAX_PATH_SEGMENTS } from "./constants";

const PATH_SEGMENT_RE = /^[a-zA-Z0-9_-]+$/;

export function validatePath(path: unknown): string[] {
  if (typeof path !== "string" || !path.trim()) {
    throw new Error("path must be a non-empty string");
  }

  const trimmed = path.trim();
  if (trimmed.startsWith(".") || trimmed.endsWith(".")) {
    throw new Error("path must not start or end with a dot");
  }

  const segments = trimmed.split(".");
  if (segments.length > MAX_PATH_SEGMENTS) {
    throw new Error(`path exceeds maximum of ${MAX_PATH_SEGMENTS} segments`);
  }

  for (const segment of segments) {
    if (!segment || !PATH_SEGMENT_RE.test(segment)) {
      throw new Error(
        "path segments may only contain letters, numbers, underscores, and hyphens",
      );
    }
    if (BLOCKED_PATH_SEGMENTS.has(segment)) {
      throw new Error(`path segment '${segment}' is not allowed`);
    }
  }

  return segments;
}

/** PostgreSQL text[] literal for jsonb_set / #> operators, e.g. `{a,b}`. */
export function toPgTextArray(segments: string[]): string {
  const body = segments.map((seg) => {
    if (/^[a-zA-Z0-9_-]+$/.test(seg)) return seg;
    return `"${seg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }).join(",");
  return `{${body}}`;
}

export function pathToPgArray(path: string): string {
  const segments = validatePath(path);
  return toPgTextArray(segments);
}

/** Parse a PostgreSQL text[] literal such as `{a,b}` into path segments. */
export function pgArrayToSegments(pgPath: string): string[] {
  const trimmed = pgPath.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    throw new Error("invalid PostgreSQL text array path");
  }

  const inner = trimmed.slice(1, -1);
  if (!inner) return [];

  const segments: string[] = [];
  let current = "";
  let inQuote = false;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (ch === "," && !inQuote) {
      if (current) segments.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current) segments.push(current);
  return segments;
}

/** Pending map uses the full field path as a single key under `pending`. */
export function pendingFieldPgArray(fieldPath: string): string {
  validatePath(fieldPath);
  return toPgTextArray(["pending", fieldPath]);
}

export function getAtPath(state: Record<string, any>, path: string): unknown {
  const segments = validatePath(path);
  let current: any = state;
  for (const segment of segments) {
    if (current == null || typeof current !== "object") return undefined;
    current = current[segment];
  }
  return current;
}

export function setAtPath(
  state: Record<string, any>,
  path: string,
  value: unknown,
): Record<string, any> {
  const segments = validatePath(path);
  const root = { ...state };
  let current: any = root;

  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    const next = current[seg];
    if (next == null || typeof next !== "object" || Array.isArray(next)) {
      current[seg] = {};
    } else {
      current[seg] = { ...next };
    }
    current = current[seg];
  }

  current[segments[segments.length - 1]] = value;
  return root;
}

export function deleteAtPath(state: Record<string, any>, path: string): Record<string, any> {
  const segments = validatePath(path);
  const root = { ...state };
  let current: any = root;

  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (current[seg] == null || typeof current[seg] !== "object") {
      return root;
    }
    current[seg] = { ...current[seg] };
    current = current[seg];
  }

  delete current[segments[segments.length - 1]];
  return root;
}
