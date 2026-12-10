import { Hono } from "hono";
import { z } from "zod";
import { requireServiceRole } from "../core/security";
import {
  syncTriggerForEndpoint,
  deactivateTriggerForEndpoint,
} from "../core/triggers";

const router = new Hono();

const SyncSchema = z.object({
  endpoint_id: z.string().uuid(),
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
    const body = SyncSchema.parse(await c.req.json());
    const result = await syncTriggerForEndpoint(body.endpoint_id);
    return c.json({ ok: true, result });
  } catch (error: any) {
    return c.json({ error: error.message || String(error) }, 500);
  }
});

router.post("/:endpoint_id/deactivate", async (c) => {
  try {
    const endpointId = c.req.param("endpoint_id");
    const result = await deactivateTriggerForEndpoint(endpointId);
    return c.json({ ok: true, result });
  } catch (error: any) {
    return c.json({ error: error.message || String(error) }, 500);
  }
});

export default router;
