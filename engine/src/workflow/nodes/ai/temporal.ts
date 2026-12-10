export const DEFAULT_TEMPORAL_TIMEZONE = "Europe/Madrid";

export function resolveTemporalTimezone(timezone: unknown): string {
  const candidate =
    typeof timezone === "string" && timezone.trim()
      ? timezone.trim()
      : DEFAULT_TEMPORAL_TIMEZONE;

  try {
    Intl.DateTimeFormat(undefined, { timeZone: candidate });
    return candidate;
  } catch {
    return DEFAULT_TEMPORAL_TIMEZONE;
  }
}

export function isValidTemporalTimezone(timezone: unknown): boolean {
  if (typeof timezone !== "string" || !timezone.trim()) return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: timezone.trim() });
    return true;
  } catch {
    return false;
  }
}

export function buildTemporalBlock(timezone: string, now = new Date()): string {
  const tz = resolveTemporalTimezone(timezone);

  const weekdayFormatter = new Intl.DateTimeFormat("es-ES", {
    timeZone: tz,
    weekday: "long",
  });
  const dateFormatter = new Intl.DateTimeFormat("es-ES", {
    timeZone: tz,
    year: "numeric",
    month: "long",
    day: "numeric",
  });
  const isoFormatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const timeFormatter = new Intl.DateTimeFormat("es-ES", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

  const diaSemana = weekdayFormatter.format(now);
  const fechaLegible = dateFormatter.format(now);
  const fechaIso = isoFormatter.format(now);
  const hora = timeFormatter.format(now);

  return `CONTEXTO TEMPORAL (servidor, ${tz}):
- Hoy es ${diaSemana}, ${fechaLegible}
- Hora: ${hora}
- Fecha ISO: ${fechaIso}
- Usa esto para interpretar "hoy", "mañana", "esta semana", etc.
- No inventes la fecha; si dudas, apóyate en este contexto.`;
}

export function resolveEffectiveSystemPrompt(
  systemPrompt: string | undefined,
  injectTemporalContext: unknown,
  temporalTimezone: unknown,
): string | undefined {
  const shouldInject = injectTemporalContext !== false && injectTemporalContext !== "false";
  if (!shouldInject) {
    return systemPrompt?.trim() ? systemPrompt : undefined;
  }

  const block = buildTemporalBlock(resolveTemporalTimezone(temporalTimezone));
  if (systemPrompt?.trim()) {
    return `${block}\n\n${systemPrompt}`;
  }
  return block;
}
