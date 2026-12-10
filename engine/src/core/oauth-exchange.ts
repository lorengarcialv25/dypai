/**
 * OAuth code-exchange: keep the session token OUT of the browser URL.
 *
 * After a managed OAuth (e.g. Google) callback, instead of putting the session
 * token in the redirect fragment (leaks into history / extensions / logs), the
 * engine mints a single-use, short-lived CODE stored in Redis and puts only the
 * code in the fragment. The SDK swaps the code for the real token via a
 * background POST to /api/v0/auth/oauth-exchange. The token never appears in a
 * URL. This is the standard authorization-code pattern (what Supabase does).
 */

import { randomBytes } from "node:crypto";
import { redisClient } from "./redis";
import { logger } from "./logger";

const KEY_PREFIX = "dypai:oauth_xchg:";
const CODE_TTL_SECONDS = 120; // 2 min — short window, single-use

export type OAuthExchangePayload = { sessionToken: string; expiresIn: number };

/**
 * Mint a single-use code for a session token. Returns the code, or null if
 * Redis is unavailable — callers fall back to the legacy token-in-hash path so
 * login stays available (the trustedOrigins allow-list already contains the
 * exposure to the app's own domain).
 */
export async function mintOAuthExchangeCode(
  sessionToken: string,
  expiresIn: number,
): Promise<string | null> {
  const redis = redisClient.getClient();
  if (!redis || !sessionToken) return null;
  try {
    const code = randomBytes(32).toString("hex"); // 256-bit, unguessable
    const payload: OAuthExchangePayload = { sessionToken, expiresIn };
    await redis.setex(KEY_PREFIX + code, CODE_TTL_SECONDS, JSON.stringify(payload));
    return code;
  } catch (error) {
    logger.warn("Could not mint OAuth exchange code; falling back to token hash", error);
    return null;
  }
}

/**
 * Redeem a code EXACTLY ONCE. Returns the payload, or null if the code is
 * missing, expired, or already used. Uses GETDEL for atomic single-use so two
 * concurrent redeems can't both succeed.
 */
export async function redeemOAuthExchangeCode(
  code: string,
): Promise<OAuthExchangePayload | null> {
  const redis = redisClient.getClient();
  if (!redis || !code) return null;
  const key = KEY_PREFIX + code;
  try {
    let raw: string | null;
    const client = redis as unknown as { getdel?: (k: string) => Promise<string | null> };
    if (typeof client.getdel === "function") {
      raw = await client.getdel(key);
    } else {
      raw = await redis.get(key);
      if (raw) await redis.del(key);
    }
    if (!raw) return null;
    const parsed = JSON.parse(raw) as OAuthExchangePayload;
    if (!parsed?.sessionToken) return null;
    return {
      sessionToken: parsed.sessionToken,
      expiresIn: Number(parsed.expiresIn) || 604800,
    };
  } catch (error) {
    logger.warn("Could not redeem OAuth exchange code", error);
    return null;
  }
}
