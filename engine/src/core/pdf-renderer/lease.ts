/**
 * Lease keeper shared by admission slots and document locks.
 *
 * Renews every TTL/3 while the work lasts. The lease is considered LOST when:
 *   - the store answers that it no longer holds it (expired or taken over), or
 *   - renewal keeps failing for a whole TTL (we can no longer prove we hold it).
 * On loss the returned signal aborts, and the operation linked to it stops
 * before publishing anything.
 *
 * `release()` is idempotent and never throws: it is called from `finally`.
 */

import { logger } from "../logger";

export interface LeaseHandle {
  /** Aborts when the lease is lost. */
  readonly signal: AbortSignal;
  /** Stop renewing and give the lease back. Idempotent, never throws. */
  release(): Promise<void>;
}

export interface KeepLeaseOptions {
  label: string;
  ttlMs: number;
  renewEveryMs?: number;
  renew: () => Promise<boolean>;
  release: () => Promise<void>;
  now?: () => number;
  /** Stop renewing as soon as this aborts (the operation gave up). */
  stopOn?: AbortSignal;
}

export function keepLease(options: KeepLeaseOptions): LeaseHandle {
  const now = options.now ?? Date.now;
  const controller = new AbortController();
  const every = Math.max(10, options.renewEveryMs ?? Math.floor(options.ttlMs / 3));
  let lastConfirmedAt = now();
  let inFlight = false;
  let stopped = false;
  let releasePromise: Promise<void> | null = null;

  const lose = (reason: string) => {
    if (controller.signal.aborted) return;
    logger.warn(`[pdf] lease lost (${options.label}): ${reason}`);
    controller.abort(new Error(`lease lost: ${reason}`));
    stop();
  };

  const tick = async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const held = await options.renew();
      if (stopped) return;
      if (held) {
        lastConfirmedAt = now();
      } else {
        lose("not held");
      }
    } catch (error: any) {
      if (stopped) return;
      if (now() - lastConfirmedAt >= options.ttlMs) {
        lose(`renewal failing: ${error?.message ?? error}`);
      }
    } finally {
      inFlight = false;
    }
  };

  const timer = setInterval(() => { void tick(); }, every);
  (timer as any).unref?.();
  const onStop = () => stop();
  if (options.stopOn?.aborted) stop();
  else options.stopOn?.addEventListener("abort", onStop, { once: true });

  function stop() {
    stopped = true;
    clearInterval(timer);
    options.stopOn?.removeEventListener("abort", onStop);
  }

  return {
    signal: controller.signal,
    release(): Promise<void> {
      if (releasePromise) return releasePromise;
      stop();
      releasePromise = options.release().catch((error: any) => {
        // The TTL frees it anyway; a failed release only delays capacity.
        logger.warn(`[pdf] lease release failed (${options.label}): ${error?.message ?? error}`);
      });
      return releasePromise;
    },
  };
}
