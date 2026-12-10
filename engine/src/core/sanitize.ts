/**
 * Sanitization helpers for debug output.
 *
 * These helpers strip information that could leak details about the host
 * system (absolute paths, internal URLs, cluster IPs, credentials embedded
 * in error messages) before returning stacks or messages to clients.
 *
 * Used only in debug mode enrichments — production paths should continue to
 * return plain `error.message` without invoking these helpers.
 */

const ABSOLUTE_PATH_PATTERNS: RegExp[] = [
  // Local dev paths — collapse everything up to the dypai-engine repo root
  /\/Users\/[^/]+\/Desktop\/DYPAI(?:_V\d+)?\/Proyectos\/DYPAI(?:_V\d+)?\/dypai-engine\//g,
  /\/Users\/[^/]+\/Desktop\/DYPAI(?:_V\d+)?\/Proyectos\/DYPAI(?:_V\d+)?\//g,
  // Container paths — collapse /app/ but preserve subfolders (engine/src/...)
  /\/app\/dypai-engine\//g,
  /\/app\//g,
  /\/var\/task\//g,
  /\/home\/[^/]+\//g,
  /\/opt\/[^/]+\//g,
  /\/private\/tmp\//g,
];

const DROPPED_FRAME_MARKERS: string[] = [
  "/node_modules/",
  "node:internal/",
  "node:events",
  "node:async_hooks",
  "node:process",
  "bun:internal",
  "bun:jsc",
  "bun:ffi",
];

export interface SanitizeStackOptions {
  /** Maximum number of stack frames to retain (default 15). */
  maxFrames?: number;
}

/**
 * Sanitizes an Error stack trace for safe display to end users in debug mode.
 * - Removes frames from node_modules and Node/Bun internals
 * - Strips absolute host paths
 * - Redacts embedded credentials and internal URLs
 * - Caps the number of frames kept
 */
export function sanitizeStack(stack: string | undefined, options: SanitizeStackOptions = {}): string | undefined {
  if (!stack || typeof stack !== "string") return undefined;
  const maxFrames = options.maxFrames ?? 15;
  const lines = stack.split("\n");
  const output: string[] = [];
  let frameCount = 0;
  let droppedInternal = 0;

  for (const rawLine of lines) {
    const line = rawLine;
    const isFrame = /^\s*at\s/.test(line);

    if (!isFrame) {
      // Header lines (error name + message) — sanitize message content.
      if (line.trim().length > 0) {
        output.push(sanitizeErrorMessage(line));
      }
      continue;
    }

    if (DROPPED_FRAME_MARKERS.some((marker) => line.includes(marker))) {
      droppedInternal++;
      continue;
    }

    frameCount++;
    if (frameCount > maxFrames) {
      output.push("    at [… frames truncated]");
      break;
    }

    output.push(sanitizeFrame(line));
  }

  if (droppedInternal > 0) {
    output.push(`    [… ${droppedInternal} internal frame(s) hidden]`);
  }

  return output.join("\n");
}

/** Strips absolute paths and sensitive substrings from a single stack frame. */
function sanitizeFrame(frame: string): string {
  let result = frame.replace(/file:\/\//g, "");
  for (const pattern of ABSOLUTE_PATH_PATTERNS) {
    result = result.replace(pattern, "");
  }
  return sanitizeErrorMessage(result);
}

/**
 * Sanitizes an error message (or arbitrary user-visible string) to avoid
 * leaking DB URLs, internal service URLs, cluster IPs, or bearer tokens.
 */
export function sanitizeErrorMessage(msg: string): string {
  if (!msg) return msg;
  let out = msg;

  // Redact connection strings with embedded credentials
  out = out.replace(/(postgres(?:ql)?|redis|mongodb|amqp|mysql):\/\/[^\s)'"`]+/gi, "$1://[REDACTED]");

  // Redact internal cluster URLs (xxx.svc.cluster.local, *.svc, *.internal)
  out = out.replace(/https?:\/\/[\w.-]+\.(?:svc|internal)(?:\.cluster\.local)?(?::\d+)?[^\s)'"`]*/gi, "[INTERNAL_URL_REDACTED]");

  // Redact private-range IPs that commonly appear in error messages
  out = out.replace(/\b(?:10|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}(?::\d{1,5})?\b/g, "[INTERNAL_IP_REDACTED]");

  // Redact bearer tokens
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]");

  // Redact api keys / secrets when adjacent to an obvious label
  out = out.replace(
    /((?:api[_-]?key|x-api-key|secret|token|password)\s*[:=]\s*["']?)([A-Za-z0-9._~+/=-]{8,})(["']?)/gi,
    "$1[REDACTED]$3",
  );

  return out;
}
