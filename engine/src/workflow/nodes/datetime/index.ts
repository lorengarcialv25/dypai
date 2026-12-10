import { defineNode } from "../types";
import type { NodeExecutionContext } from "../types";

// ─── Node Definition ──────────────────────────────────────────────

export const DateTimeNode = defineNode({
  type: "datetime",
  displayName: "DateTime",
  description: "Format, parse, compare, and calculate dates and times.",
  icon: "lucide:calendar-clock",
  color: "#0ea5e9",
  version: "0.0.1",
  category: "Core",

  parameters: [
    {
      name: "operation",
      displayName: "Operation",
      type: "options",
      required: true,
      default: "now",
      options: [
        { name: "Now", value: "now", description: "Get current date/time." },
        { name: "Format", value: "format", description: "Format a date to a specific pattern." },
        { name: "Parse", value: "parse", description: "Parse a date string to ISO 8601." },
        { name: "Add / Subtract", value: "add", description: "Add or subtract time from a date." },
        { name: "Difference", value: "difference", description: "Calculate time between two dates." },
        { name: "Compare", value: "compare", description: "Check if a date is before, after, or same as another." },
        { name: "Extract", value: "extract", description: "Extract parts (year, month, day, etc.) from a date." },
        { name: "Start / End Of", value: "boundary", description: "Get start or end of day, week, month, year." },
      ],
      visibility: "both",
    },

    // ── Date input ──
    {
      name: "date",
      displayName: "Date",
      type: "string",
      description: "Date string (ISO 8601, Unix timestamp, or parseable format). Leave empty for current time.",
      placeholder: "2026-01-15T10:30:00Z",
      displayOptions: { show: { operation: ["format", "parse", "add", "difference", "compare", "extract", "boundary"] } },
      visibility: "both",
    },

    // ── Now / Format: timezone ──
    {
      name: "timezone",
      displayName: "Timezone",
      type: "string",
      default: "UTC",
      placeholder: "America/New_York",
      description: "IANA timezone.",
      visibility: "both",
    },

    // ── Format output pattern ──
    {
      name: "format_pattern",
      displayName: "Format Pattern",
      type: "options",
      default: "iso",
      options: [
        { name: "ISO 8601", value: "iso" },
        { name: "Date Only (YYYY-MM-DD)", value: "date" },
        { name: "Time Only (HH:mm:ss)", value: "time" },
        { name: "Unix Timestamp (seconds)", value: "unix" },
        { name: "Unix Timestamp (ms)", value: "unix_ms" },
        { name: "Readable (Jan 15, 2026)", value: "readable" },
        { name: "Readable with Time", value: "readable_time" },
        { name: "Custom", value: "custom" },
      ],
      displayOptions: { show: { operation: ["now", "format"] } },
      visibility: "both",
    },
    {
      name: "custom_format",
      displayName: "Custom Format",
      type: "string",
      placeholder: "YYYY/MM/DD HH:mm",
      description: "Custom format using: YYYY, MM, DD, HH, mm, ss, SSS.",
      displayOptions: { show: { format_pattern: ["custom"] } },
      visibility: "both",
    },

    // ── Add/Subtract ──
    {
      name: "add_value",
      displayName: "Amount",
      type: "number",
      default: 1,
      description: "Positive to add, negative to subtract.",
      displayOptions: { show: { operation: ["add"] } },
      visibility: "both",
    },
    {
      name: "add_unit",
      displayName: "Unit",
      type: "options",
      default: "days",
      options: [
        { name: "Milliseconds", value: "milliseconds" },
        { name: "Seconds", value: "seconds" },
        { name: "Minutes", value: "minutes" },
        { name: "Hours", value: "hours" },
        { name: "Days", value: "days" },
        { name: "Weeks", value: "weeks" },
        { name: "Months", value: "months" },
        { name: "Years", value: "years" },
      ],
      displayOptions: { show: { operation: ["add"] } },
      visibility: "both",
    },

    // ── Difference / Compare: second date ──
    {
      name: "date_b",
      displayName: "Second Date",
      type: "string",
      placeholder: "2026-02-15T10:30:00Z",
      displayOptions: { show: { operation: ["difference", "compare"] } },
      visibility: "both",
    },

    // ── Difference unit ──
    {
      name: "diff_unit",
      displayName: "Result Unit",
      type: "options",
      default: "days",
      options: [
        { name: "Milliseconds", value: "milliseconds" },
        { name: "Seconds", value: "seconds" },
        { name: "Minutes", value: "minutes" },
        { name: "Hours", value: "hours" },
        { name: "Days", value: "days" },
      ],
      displayOptions: { show: { operation: ["difference"] } },
      visibility: "both",
    },

    // ── Boundary ──
    {
      name: "boundary_type",
      displayName: "Boundary",
      type: "options",
      default: "start_of_day",
      options: [
        { name: "Start of Day", value: "start_of_day" },
        { name: "End of Day", value: "end_of_day" },
        { name: "Start of Week (Monday)", value: "start_of_week" },
        { name: "Start of Month", value: "start_of_month" },
        { name: "End of Month", value: "end_of_month" },
        { name: "Start of Year", value: "start_of_year" },
        { name: "End of Year", value: "end_of_year" },
      ],
      displayOptions: { show: { operation: ["boundary"] } },
      visibility: "both",
    },
  ],

  run: async (ctx: NodeExecutionContext) => {
    const { operation, timezone } = ctx.input;
    const tz = timezone || "UTC";

    switch (operation) {
      case "now": {
        const now = new Date();
        return {
          iso: now.toISOString(),
          formatted: formatDate(now, ctx.input.format_pattern, ctx.input.custom_format, tz),
          unix: Math.floor(now.getTime() / 1000),
          unix_ms: now.getTime(),
        };
      }

      case "format": {
        const date = parseDate(ctx.input.date);
        return {
          formatted: formatDate(date, ctx.input.format_pattern, ctx.input.custom_format, tz),
          iso: date.toISOString(),
        };
      }

      case "parse": {
        const date = parseDate(ctx.input.date);
        return {
          iso: date.toISOString(),
          unix: Math.floor(date.getTime() / 1000),
          unix_ms: date.getTime(),
          valid: !isNaN(date.getTime()),
        };
      }

      case "add": {
        const date = parseDate(ctx.input.date);
        const amount = ctx.input.add_value || 0;
        const unit = ctx.input.add_unit || "days";
        const result = addToDate(date, amount, unit);
        return {
          iso: result.toISOString(),
          unix: Math.floor(result.getTime() / 1000),
          original: date.toISOString(),
          added: { amount, unit },
        };
      }

      case "difference": {
        const dateA = parseDate(ctx.input.date);
        const dateB = parseDate(ctx.input.date_b);
        const diffMs = dateB.getTime() - dateA.getTime();
        const unit = ctx.input.diff_unit || "days";

        return {
          difference: convertMs(diffMs, unit),
          unit,
          difference_ms: diffMs,
          date_a: dateA.toISOString(),
          date_b: dateB.toISOString(),
        };
      }

      case "compare": {
        const dateA = parseDate(ctx.input.date);
        const dateB = parseDate(ctx.input.date_b);
        const diffMs = dateA.getTime() - dateB.getTime();

        return {
          is_before: diffMs < 0,
          is_after: diffMs > 0,
          is_same: diffMs === 0,
          date_a: dateA.toISOString(),
          date_b: dateB.toISOString(),
        };
      }

      case "extract": {
        const date = parseDate(ctx.input.date);
        return {
          year: date.getUTCFullYear(),
          month: date.getUTCMonth() + 1,
          day: date.getUTCDate(),
          hour: date.getUTCHours(),
          minute: date.getUTCMinutes(),
          second: date.getUTCSeconds(),
          day_of_week: date.getUTCDay(),
          day_of_year: getDayOfYear(date),
          week_number: getWeekNumber(date),
          is_weekend: date.getUTCDay() === 0 || date.getUTCDay() === 6,
          iso: date.toISOString(),
        };
      }

      case "boundary": {
        const date = parseDate(ctx.input.date);
        const boundaryType = ctx.input.boundary_type || "start_of_day";
        const result = getBoundary(date, boundaryType);
        return {
          iso: result.toISOString(),
          unix: Math.floor(result.getTime() / 1000),
          boundary: boundaryType,
        };
      }

      default:
        throw new Error(`Unknown DateTime operation: ${operation}`);
    }
  },
});

// ─── Helpers ──────────────────────────────────────────────────────

function parseDate(value: any): Date {
  if (!value) return new Date();
  if (value instanceof Date) return value;

  // Unix timestamp (seconds)
  if (typeof value === "number") {
    return value > 1e12 ? new Date(value) : new Date(value * 1000);
  }

  const str = String(value).trim();

  // Unix timestamp as string
  if (/^\d{10}$/.test(str)) return new Date(parseInt(str, 10) * 1000);
  if (/^\d{13}$/.test(str)) return new Date(parseInt(str, 10));

  const parsed = new Date(str);
  if (isNaN(parsed.getTime())) throw new Error(`Cannot parse date: ${value}`);
  return parsed;
}

function formatDate(date: Date, pattern: string, customFormat: string | undefined, tz: string): string {
  switch (pattern) {
    case "iso":
      return date.toISOString();
    case "date":
      return date.toISOString().split("T")[0];
    case "time":
      return date.toISOString().split("T")[1].replace("Z", "");
    case "unix":
      return String(Math.floor(date.getTime() / 1000));
    case "unix_ms":
      return String(date.getTime());
    case "readable":
      return date.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: tz });
    case "readable_time":
      return date.toLocaleString("en-US", { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZone: tz });
    case "custom": {
      if (!customFormat) return date.toISOString();
      const y = date.getUTCFullYear();
      const M = date.getUTCMonth() + 1;
      const d = date.getUTCDate();
      const H = date.getUTCHours();
      const m = date.getUTCMinutes();
      const s = date.getUTCSeconds();
      const ms = date.getUTCMilliseconds();

      return customFormat
        .replace("YYYY", String(y))
        .replace("MM", String(M).padStart(2, "0"))
        .replace("DD", String(d).padStart(2, "0"))
        .replace("HH", String(H).padStart(2, "0"))
        .replace("mm", String(m).padStart(2, "0"))
        .replace("ss", String(s).padStart(2, "0"))
        .replace("SSS", String(ms).padStart(3, "0"));
    }
    default:
      return date.toISOString();
  }
}

function addToDate(date: Date, amount: number, unit: string): Date {
  const result = new Date(date.getTime());
  switch (unit) {
    case "milliseconds": result.setTime(result.getTime() + amount); break;
    case "seconds":      result.setTime(result.getTime() + amount * 1000); break;
    case "minutes":      result.setTime(result.getTime() + amount * 60000); break;
    case "hours":        result.setTime(result.getTime() + amount * 3600000); break;
    case "days":         result.setUTCDate(result.getUTCDate() + amount); break;
    case "weeks":        result.setUTCDate(result.getUTCDate() + amount * 7); break;
    case "months": {
      const targetMonth = result.getUTCMonth() + amount;
      const dayOfMonth = result.getUTCDate();
      result.setUTCDate(1); // avoid overflow
      result.setUTCMonth(targetMonth);
      // clamp to last day of target month if original day exceeds it
      const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
      result.setUTCDate(Math.min(dayOfMonth, lastDay));
      break;
    }
    case "years":        result.setUTCFullYear(result.getUTCFullYear() + amount); break;
  }
  return result;
}

function convertMs(ms: number, unit: string): number {
  switch (unit) {
    case "milliseconds": return ms;
    case "seconds":      return Math.round(ms / 1000);
    case "minutes":      return Math.round(ms / 60000);
    case "hours":        return Math.round(ms / 3600000);
    case "days":         return Math.round(ms / 86400000);
    default:             return ms;
  }
}

function getDayOfYear(date: Date): number {
  const start = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  return Math.floor((date.getTime() - start.getTime()) / 86400000) + 1;
}

function getWeekNumber(date: Date): number {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
}

function getBoundary(date: Date, type: string): Date {
  const d = new Date(date.getTime());
  switch (type) {
    case "start_of_day":
      return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    case "end_of_day":
      return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 23, 59, 59, 999));
    case "start_of_week": {
      const day = d.getUTCDay();
      const diff = day === 0 ? -6 : 1 - day; // Monday = start
      return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + diff));
    }
    case "start_of_month":
      return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
    case "end_of_month":
      return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0, 23, 59, 59, 999));
    case "start_of_year":
      return new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    case "end_of_year":
      return new Date(Date.UTC(d.getUTCFullYear(), 11, 31, 23, 59, 59, 999));
    default:
      return d;
  }
}
