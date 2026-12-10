export const VERTICAL_REPORT_KINDS = new Set([
  "problema",
  "error",
  "queja",
  "sugerencia",
  "otro",
]);

export interface VerticalReportInput {
  kind: string;
  message: string;
  url: string | null;
  locale: string | null;
}

export function sanitizeVerticalReportUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    // Never forward query/hash/userinfo: auth callbacks and previews may put
    // short-lived tokens there. Support only needs the visible route.
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return `${parsed.origin}${parsed.pathname || "/"}`;
  } catch {
    return null;
  }
}

export function parseVerticalReportInput(value: unknown):
  | { ok: true; value: VerticalReportInput }
  | { ok: false; code: "invalid_body" | "invalid_message" } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, code: "invalid_body" };
  }

  const body = value as Record<string, unknown>;
  if (typeof body.message !== "string") {
    return { ok: false, code: "invalid_message" };
  }
  const message = body.message.trim();
  if (message.length < 3 || message.length > 4000) {
    return { ok: false, code: "invalid_message" };
  }

  const rawKind = typeof body.kind === "string" ? body.kind.trim().toLowerCase() : "";
  const kind = VERTICAL_REPORT_KINDS.has(rawKind) ? rawKind : "otro";
  const locale =
    typeof body.locale === "string" && body.locale.trim()
      ? body.locale.trim().slice(0, 16)
      : null;

  return {
    ok: true,
    value: {
      kind,
      message,
      url: sanitizeVerticalReportUrl(body.page_url),
      locale,
    },
  };
}
