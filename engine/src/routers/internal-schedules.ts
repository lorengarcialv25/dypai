import { Hono } from "hono";
import { z } from "zod";
import { requireServiceRole } from "../core/security";
import { ScheduleMutationBusyError } from "../core/schedule-mutation";
import {
  reconcileProjectSchedules,
  setScheduleActiveState,
  syncScheduleById,
} from "../core/schedules";

const router = new Hono();

const SyncSchema = z.object({
  schedule_id: z.string().uuid().optional(),
  full_resync: z.boolean().optional().default(false),
  // Report the drift between system.schedules and Redis without touching anything.
  dry_run: z.boolean().optional().default(false),
});

router.use("*", async (c, next) => {
  try {
    requireServiceRole(c.req.header("Authorization"));
    await next();
  } catch (error: any) {
    return c.json({ error: error.message }, 401);
  }
});

router.post("/sync", async (c) => {
  try {
    const body = SyncSchema.parse(await c.req.json().catch(() => ({})));

    if (body.full_resync) {
      const result = await reconcileProjectSchedules({ dryRun: body.dry_run });
      // 409 lets the caller distinguish "another reconciler holds the lock" from a real result.
      return c.json({ ok: !result.locked && result.counts.error === 0, mode: "full_resync", ...result }, result.locked ? 409 : 200);
    }

    if (!body.schedule_id) {
      return c.json({ error: "Falta schedule_id o full_resync=true" }, 400);
    }

    const result = await syncScheduleById(body.schedule_id);
    return c.json({ ok: true, mode: "single", result });
  } catch (error: any) {
    if (error instanceof ScheduleMutationBusyError) return c.json({ ok: false, error: "locked" }, 409);
    return c.json({ error: error.message || String(error) }, 500);
  }
});

router.post("/:schedule_id/activate", async (c) => {
  try {
    const scheduleId = c.req.param("schedule_id");
    const result = await setScheduleActiveState(scheduleId, true);
    return c.json({ ok: true, result });
  } catch (error: any) {
    return c.json({ error: error.message || String(error) }, 500);
  }
});

router.post("/:schedule_id/deactivate", async (c) => {
  try {
    const scheduleId = c.req.param("schedule_id");
    const result = await setScheduleActiveState(scheduleId, false);
    return c.json({ ok: true, result });
  } catch (error: any) {
    return c.json({ error: error.message || String(error) }, 500);
  }
});

export default router;
