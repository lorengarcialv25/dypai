import { defineNode } from "../types";
import type { NodeExecutionContext, NodeValidationIssue } from "../types";

// ─── Node Definition ──────────────────────────────────────────────

/**
 * Schedule Trigger Node
 *
 * This node defines the schedule configuration for cron-based workflow execution.
 * The actual scheduling is handled by the engine's cron system — this node's run()
 * is called when the schedule fires, and it provides the trigger context data
 * (timestamp, schedule info, etc.) to downstream nodes.
 *
 * The engine should read `is_trigger: true` and the `schedule` parameters
 * to register the cron job when the workflow is activated.
 */
export const ScheduleTriggerNode = defineNode({
  type: "schedule_trigger",
  displayName: "Schedule Trigger",
  description: "Trigger workflow execution on a schedule (cron). Runs at specified intervals or times.",
  icon: "lucide:clock",
  color: "#f97316",
  version: "0.0.1",
  category: "Triggers",
  is_trigger: true,

  parameters: [
    {
      name: "schedule_type",
      displayName: "Schedule Type",
      type: "options",
      required: true,
      default: "interval",
      options: [
        { name: "Interval", value: "interval", description: "Run every N minutes/hours." },
        { name: "Cron Expression", value: "cron", description: "Advanced cron schedule." },
        { name: "Daily", value: "daily", description: "Run once a day at a specific time." },
      ],
      visibility: "both",
    },

    // ── Interval ──
    {
      name: "interval_value",
      displayName: "Every",
      type: "number",
      default: 30,
      displayOptions: { show: { schedule_type: ["interval"] } },
      visibility: "both",
    },
    {
      name: "interval_unit",
      displayName: "Unit",
      type: "options",
      default: "minutes",
      options: [
        { name: "Seconds", value: "seconds" },
        { name: "Minutes", value: "minutes" },
        { name: "Hours", value: "hours" },
        { name: "Days", value: "days" },
      ],
      displayOptions: { show: { schedule_type: ["interval"] } },
      visibility: "both",
    },

    // ── Cron ──
    {
      name: "cron_expression",
      displayName: "Cron Expression",
      type: "string",
      placeholder: "0 */5 * * *",
      description: "Standard cron expression (minute hour day month weekday). E.g.: '0 9 * * 1-5' = every weekday at 9am.",
      displayOptions: { show: { schedule_type: ["cron"] } },
      visibility: "both",
    },

    // ── Daily ──
    {
      name: "daily_hour",
      displayName: "Hour (0-23)",
      type: "number",
      default: 9,
      displayOptions: { show: { schedule_type: ["daily"] } },
      visibility: "both",
    },
    {
      name: "daily_minute",
      displayName: "Minute (0-59)",
      type: "number",
      default: 0,
      displayOptions: { show: { schedule_type: ["daily"] } },
      visibility: "both",
    },

    // ── Timezone ──
    {
      name: "timezone",
      displayName: "Timezone",
      type: "string",
      default: "UTC",
      placeholder: "America/New_York",
      description: "IANA timezone for schedule evaluation.",
      visibility: "both",
    },
  ],

  validate: (params: Record<string, any>): NodeValidationIssue[] => {
    const issues: NodeValidationIssue[] = [];
    const { schedule_type, interval_value, cron_expression, daily_hour, daily_minute } = params;

    // ── interval: value debe ser > 0 y dentro de rangos válidos ──────────────
    if (schedule_type === "interval" || !schedule_type) {
      const value = interval_value ?? 30;
      const unit = params.interval_unit || "minutes";
      const hasPlaceholder = typeof interval_value === "string" && interval_value.includes("${");
      if (!hasPlaceholder && typeof value === "number") {
        if (value <= 0) {
          issues.push({ error: "invalid_parameter", detail: "'Every' debe ser mayor que 0." });
        }
        const maxValues: Record<string, number> = { seconds: 59, minutes: 59, hours: 23, days: 31 };
        const max = maxValues[unit];
        if (max && value > max) {
          issues.push({ error: "invalid_parameter", detail: `'Every' no puede ser mayor que ${max} para ${unit}.` });
        }
      }
    }

    // ── cron: expression no puede estar vacía ─────────────────────────────────
    if (schedule_type === "cron") {
      const hasPlaceholder = typeof cron_expression === "string" && cron_expression.includes("${");
      if (!cron_expression || (!hasPlaceholder && typeof cron_expression === "string" && !cron_expression.trim())) {
        issues.push({
          error: "parameter_missing",
          detail: "'Cron Expression' es obligatoria cuando schedule_type=cron. Ej: '0 9 * * 1-5'",
        });
      }
    }

    // ── daily: hour 0-23, minute 0-59 ────────────────────────────────────────
    if (schedule_type === "daily") {
      const hour = daily_hour ?? 9;
      const minute = daily_minute ?? 0;
      const hourHasPlaceholder = typeof daily_hour === "string" && daily_hour.includes("${");
      const minuteHasPlaceholder = typeof daily_minute === "string" && daily_minute.includes("${");
      if (!hourHasPlaceholder && typeof hour === "number" && (hour < 0 || hour > 23)) {
        issues.push({
          error: "invalid_parameter",
          detail: "'Hour' debe estar entre 0 y 23.",
        });
      }
      if (!minuteHasPlaceholder && typeof minute === "number" && (minute < 0 || minute > 59)) {
        issues.push({
          error: "invalid_parameter",
          detail: "'Minute' debe estar entre 0 y 59.",
        });
      }
    }

    return issues;
  },

  run: async (ctx: NodeExecutionContext) => {
    const { schedule_type, interval_value, interval_unit, cron_expression, daily_hour, daily_minute, timezone } = ctx.input;

    // Build the cron expression for the engine to use
    let cronExpr: string;

    switch (schedule_type) {
      case "interval": {
        const value = interval_value ?? 30;
        const unit = interval_unit || "minutes";
        switch (unit) {
          case "seconds": cronExpr = `*/${value} * * * * *`; break;
          case "minutes": cronExpr = `*/${value} * * * *`; break;
          case "hours":   cronExpr = `0 */${value} * * *`; break;
          case "days":    cronExpr = `0 0 */${value} * *`; break;
          default:        cronExpr = `*/${value} * * * *`; break;
        }
        break;
      }
      case "cron":
        cronExpr = cron_expression || "*/5 * * * *";
        break;
      case "daily": {
        const minute = daily_minute ?? 0;
        const hour = daily_hour ?? 9;
        cronExpr = `${minute} ${hour} * * *`;
        break;
      }
      default:
        cronExpr = "*/30 * * * *";
    }

    // Return trigger context data for downstream nodes
    return {
      trigger: "schedule",
      fired_at: new Date().toISOString(),
      schedule: {
        type: schedule_type,
        cron_expression: cronExpr,
        timezone: timezone || "UTC",
      },
      // Pass through any initial data from the engine
      data: ctx.context.initialData ?? {},
    };
  },
});
