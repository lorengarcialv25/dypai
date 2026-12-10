import type { Context, Next } from "hono";
import { getProject } from "./project";
import {
  isProjectBillingSoftLocked,
  isSoftLockExemptRequest,
} from "../core/billing-access";

/**
 * Keeps expired vertical trials useful enough to authenticate and convert,
 * while enforcing the pause server-side. The frontend overlay is UX; this
 * middleware is the entitlement boundary.
 */
export async function billingAccessMiddleware(c: Context, next: Next) {
  const { config } = getProject(c);
  if (
    !isProjectBillingSoftLocked(config)
    || isSoftLockExemptRequest(c.req.path, c.req.method)
  ) {
    return next();
  }

  return c.json(
    {
      error: "Esta aplicación está temporalmente pausada.",
      code: "APP_BILLING_PAUSED",
      billing_state: String(config.billing_state || "trial_expired"),
    },
    402,
  );
}
