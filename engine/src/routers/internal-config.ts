import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { invalidateEndpointCache, invalidateWorkflowCache } from "../core/cache";
import { requestConfigStorage, requestDraftModeStorage, requestProjectIdStorage } from "../core/db";
import { getProjectConfig, invalidateProjectConfig } from "../core/project-config";
import { getSettings } from "../core/config";
import { isPoolMode } from "../core/pool-mode";
import { requireServiceRole } from "../core/security";

const InvalidateConfigSchema = z.object({
  project_id: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/),
});

const defaults = { getProjectConfig, invalidateProjectConfig, invalidateEndpointCache, invalidateWorkflowCache };

export function createInternalConfigRouter(deps: typeof defaults = defaults) {
  const internalConfig = new Hono();
  internalConfig.use("/invalidate", bodyLimit({ maxSize: 1024 }));
  internalConfig.post("/invalidate", async (c) => {
    const authHeader = c.req.header("Authorization");
    if (!authHeader?.startsWith("Bearer ") || authHeader.length > 8192) return c.json({ error: "Unauthorized" }, 401);

    const body = await c.req.json().catch(() => ({}));
    const parsed = InvalidateConfigSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({
        error: "Invalid body",
        details: parsed.error.flatten(),
      }, 400);
    }

    const { project_id: projectId } = parsed.data;

    // This route intentionally skips projectMiddleware. Resolve the *body target*
    // before authentication, then prove authority using that project's secret.
    // Never accept a token for A to invalidate B via body/header/subdomain mixing.
    const invalidate = async () => {
      try { requireServiceRole(authHeader); }
      catch { return c.json({ error: "Unauthorized" }, 401); }
      if (!isPoolMode() && projectId !== getSettings().PROJECT_ID) {
        return c.json({ error: "Project mismatch" }, 403);
      }
      await deps.invalidateProjectConfig(projectId);
      await requestProjectIdStorage.run(projectId, async () => {
        await deps.invalidateEndpointCache(undefined, "all", projectId);
        for (const draft of [false, true]) {
          await requestDraftModeStorage.run(draft, () => deps.invalidateWorkflowCache());
        }
      });
      return c.json({ success: true, project_id: projectId });
    };

    if (!isPoolMode()) return invalidate();
    const project = await deps.getProjectConfig(projectId);
    if (!project || project.project_id !== projectId || !project.jwt_secret) return c.json({ error: "Unauthorized" }, 401);
    return requestConfigStorage.run(project, invalidate);
  });
  return internalConfig;
}

export default createInternalConfigRouter();
