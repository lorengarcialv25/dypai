/**
 * event-loop-lag.ts — lightweight event-loop saturation probe.
 *
 * Schedules a 1s timer and measures how LATE it actually fires. When the loop
 * is blocked (CPU-bound work — a heavy user `node:vm` code node, big JSON, sync
 * crypto — or simply too many concurrent tasks) the timer fires late, and that
 * delay is the lag. For an I/O-bound service this is a far better autoscale /
 * alert signal than raw CPU: the loop can be choking while CPU% looks calm.
 *
 * Cost is one unref'd timer. `maxMs` is the worst lag over a rolling ~60s
 * window (so it reflects recent spikes, not all-time), `lastMs` is the latest
 * sample. Read both via `/metrics`.
 */

const INTERVAL_MS = 1000;
const MAX_WINDOW_MS = 60_000;

let lastLagMs = 0;
let maxLagMs = 0;
let windowStart = Date.now();
let expected = Date.now() + INTERVAL_MS;

const timer = setInterval(() => {
  const now = Date.now();
  lastLagMs = Math.max(0, now - expected);
  expected = now + INTERVAL_MS;

  if (now - windowStart > MAX_WINDOW_MS) {
    maxLagMs = lastLagMs; // start a fresh window
    windowStart = now;
  } else if (lastLagMs > maxLagMs) {
    maxLagMs = lastLagMs;
  }
}, INTERVAL_MS);
// Don't keep the process alive just for the probe.
(timer as any)?.unref?.();

export function getEventLoopLag(): { lastMs: number; maxMs: number } {
  return { lastMs: lastLagMs, maxMs: maxLagMs };
}
