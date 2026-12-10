/**
 * Redis access for PDF admission and document locks. FAIL-CLOSED: unlike
 * `emailQuota.ts` (fail-open), a missing, not-ready, slow or erroring Redis
 * means we cannot bound renderer load or serialize creators, so the call is
 * refused with PDF_UNAVAILABLE.
 */

import { pdfErrors } from "./errors";

/** The subset of ioredis we use (kept small so tests can fake it). */
export interface PdfRedisClient {
  status?: string;
  eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>;
}

export type PdfRedisProvider = () => PdfRedisClient | null | Promise<PdfRedisClient | null>;

export const REDIS_COMMAND_TIMEOUT_MS = 1_500;

/** The engine's shared ioredis client, loaded lazily (no side effects at import). */
export const engineRedisProvider: PdfRedisProvider = async () => {
  const { redisClient } = await import("../redis");
  return redisClient.getClient() as unknown as PdfRedisClient | null;
};

/** Run one Redis command with a hard timeout; any failure ⇒ PDF_UNAVAILABLE. */
export async function runRedis<T>(
  provider: PdfRedisProvider,
  command: (client: PdfRedisClient) => Promise<T>,
  timeoutMs: number = REDIS_COMMAND_TIMEOUT_MS,
): Promise<T> {
  let client: PdfRedisClient | null;
  try {
    client = await provider();
  } catch {
    throw pdfErrors.unavailable("redis");
  }
  // ioredis queues commands while (re)connecting; do not wait on that queue.
  if (!client || (client.status !== undefined && client.status !== "ready")) {
    throw pdfErrors.unavailable("redis");
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      command(client),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("redis timeout")), timeoutMs);
      }),
    ]);
  } catch {
    throw pdfErrors.unavailable("redis");
  } finally {
    if (timer) clearTimeout(timer);
  }
}
