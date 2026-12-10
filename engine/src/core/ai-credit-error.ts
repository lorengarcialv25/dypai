export class AICreditError extends Error {
  constructor(
    readonly code: "AI_CREDITS_EXHAUSTED" | "AI_CREDITS_INSUFFICIENT",
    message: string,
  ) {
    super(message);
    this.name = "AICreditError";
  }
}

export function isAICreditFailureCode(code: unknown): boolean {
  return code === "AI_CREDITS_EXHAUSTED" || code === "AI_CREDITS_INSUFFICIENT";
}
