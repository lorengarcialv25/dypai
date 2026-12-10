import type { MiddlewareHandler } from "hono";
import { aiBillingOriginStorage, parseAIBillingOrigin } from "../core/ai-billing-origin";
import { verifyServiceRoleClaims } from "../core/security";

/** Only a project-verified service JWT may assert an MCP billing origin. */
export const aiBillingOriginMiddleware: MiddlewareHandler = async (c, next) => {
  const claims = verifyServiceRoleClaims(c.req.header("Authorization"));
  return aiBillingOriginStorage.run(parseAIBillingOrigin(claims?.ai_billing_origin), next);
};
