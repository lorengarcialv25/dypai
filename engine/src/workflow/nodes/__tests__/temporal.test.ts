import { describe, it, expect } from "bun:test";
import {
  buildTemporalBlock,
  DEFAULT_TEMPORAL_TIMEZONE,
  isValidTemporalTimezone,
  resolveEffectiveSystemPrompt,
  resolveTemporalTimezone,
} from "../ai/temporal";

describe("temporal helpers", () => {
  const fixedNow = new Date("2026-06-26T12:35:00.000Z");

  it("builds a Spanish temporal block with ISO date and time", () => {
    const block = buildTemporalBlock("Europe/Madrid", fixedNow);

    expect(block).toContain("CONTEXTO TEMPORAL (servidor, Europe/Madrid):");
    expect(block).toContain("Fecha ISO: 2026-06-26");
    expect(block).toContain('Usa esto para interpretar "hoy", "mañana", "esta semana", etc.');
  });

  it("falls back to Europe/Madrid for invalid timezones", () => {
    expect(resolveTemporalTimezone("Not/A_Timezone")).toBe(DEFAULT_TEMPORAL_TIMEZONE);
    expect(isValidTemporalTimezone("Not/A_Timezone")).toBe(false);
  });

  it("accepts valid IANA timezones", () => {
    expect(isValidTemporalTimezone("America/New_York")).toBe(true);
    expect(resolveTemporalTimezone("America/New_York")).toBe("America/New_York");
  });

  it("prepends temporal context to the system prompt by default", () => {
    const prompt = resolveEffectiveSystemPrompt(
      "Eres un asistente.",
      true,
      "Europe/Madrid",
    );

    expect(prompt).toContain("CONTEXTO TEMPORAL");
    expect(prompt).toContain("Eres un asistente.");
  });

  it("skips temporal context when inject flag is false", () => {
    const prompt = resolveEffectiveSystemPrompt(
      "Eres un asistente.",
      false,
      "Europe/Madrid",
    );

    expect(prompt).toBe("Eres un asistente.");
  });
});
