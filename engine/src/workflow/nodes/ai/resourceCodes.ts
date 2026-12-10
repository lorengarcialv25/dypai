/**
 * Platform credit resource codes for Managed AI usage.
 *
 * Deliberately dependency-free: `managed.ts` pulls in postgres, redis and the
 * request-context storage, so importing it just to map an output mode to a
 * string drags that whole graph into any consumer — including tests, where a
 * partial `mock.module("core/db")` from an unrelated file then breaks the
 * import outright.
 */

export type ManagedAIOutputMode =
  | "text"
  | "structured"
  | "stream"
  | "image"
  | "transcription";

export const PLATFORM_CREDIT_RESOURCE_MANAGED_AI = "managed_ai_runtime";

/**
 * Transcription is billed through the same Managed AI wallet and policy as
 * text and images, but reported under its own resource_code so the admin
 * consumption panel can break it out instead of lumping it in with
 * chat/completions. This only affects the reporting label — not what is
 * charged, and not the idempotency key namespace.
 */
export const PLATFORM_CREDIT_RESOURCE_TRANSCRIPTION = "transcription";

export function platformResourceCodeForOutputMode(mode: ManagedAIOutputMode): string {
  return mode === "transcription"
    ? PLATFORM_CREDIT_RESOURCE_TRANSCRIPTION
    : PLATFORM_CREDIT_RESOURCE_MANAGED_AI;
}
