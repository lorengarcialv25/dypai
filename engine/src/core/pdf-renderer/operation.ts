/**
 * One PDF render = one operation with an absolute deadline (25 s by default)
 * shared by admission, asset download, the renderer call, upload and
 * registration. Each phase only gets the time that is left.
 *
 * The operation signal aborts on whichever comes first:
 *   - the workflow's own cancellation (`ctx.abortSignal`) → re-thrown as is,
 *   - the absolute deadline                               → PDF_TIMEOUT,
 *   - a lost lease (admission slot or document lock)      → PDF_UNAVAILABLE.
 */

import { isPdfRenderError, pdfErrors } from "./errors";

export type PdfAbortKind = "cancelled" | "timeout" | "lease_lost";

export const PDF_DEADLINE_MS = 25_000;

export class PdfOperation {
  readonly deadlineAt: number;
  private readonly controller = new AbortController();
  private kind?: PdfAbortKind;
  private readonly cleanups: Array<() => void> = [];

  constructor(
    private readonly parent: AbortSignal | undefined,
    budgetMs: number = PDF_DEADLINE_MS,
    private readonly now: () => number = Date.now,
  ) {
    this.deadlineAt = this.now() + budgetMs;
    if (parent) this.link(parent, "cancelled");
    const timer = setTimeout(() => this.abort("timeout"), Math.max(0, budgetMs));
    (timer as any).unref?.();
    this.cleanups.push(() => clearTimeout(timer));
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get abortKind(): PdfAbortKind | undefined {
    return this.kind;
  }

  remainingMs(): number {
    return Math.max(0, this.deadlineAt - this.now());
  }

  /** Abort this operation when `signal` aborts (e.g. a lease keeper's signal). */
  link(signal: AbortSignal, kind: PdfAbortKind): void {
    if (signal.aborted) {
      this.abort(kind);
      return;
    }
    const onAbort = () => this.abort(kind);
    signal.addEventListener("abort", onAbort, { once: true });
    this.cleanups.push(() => signal.removeEventListener("abort", onAbort));
  }

  abort(kind: PdfAbortKind): void {
    if (this.controller.signal.aborted) return;
    this.kind = kind;
    this.controller.abort(new Error(`pdf operation aborted: ${kind}`));
  }

  /**
   * Await `promise` but give up as soon as the operation aborts. For waits that
   * cannot take a signal (storage helpers, SQL): the node fails on time and
   * releases its leases; the abandoned call may still finish in the background,
   * which is why publication is decided only by the registry (B1).
   */
  race<T>(promise: Promise<T>): Promise<T> {
    if (this.controller.signal.aborted) {
      promise.catch(() => {});
      return Promise.reject(this.abortError());
    }
    return new Promise<T>((resolve, reject) => {
      const signal = this.controller.signal;
      const onAbort = () => {
        promise.catch(() => {});
        reject(this.abortError());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  }

  throwIfAborted(): void {
    if (this.controller.signal.aborted) throw this.abortError();
  }

  /**
   * Map any failure to what the node should throw. Cancellation of the workflow
   * wins over everything so the orchestrator sees its own abort reason.
   */
  translate(error: unknown): unknown {
    if (this.parent?.aborted) return this.cancellationError();
    if (this.controller.signal.aborted) return this.abortError();
    if (isPdfRenderError(error)) return error;
    return pdfErrors.unavailable("unexpected");
  }

  dispose(): void {
    while (this.cleanups.length) this.cleanups.pop()?.();
  }

  private abortError(): unknown {
    if (this.kind === "cancelled" || this.parent?.aborted) return this.cancellationError();
    if (this.kind === "lease_lost") return pdfErrors.unavailable("lease_lost");
    return pdfErrors.timeout();
  }

  private cancellationError(): unknown {
    const reason = this.parent?.reason;
    return reason instanceof Error ? reason : new Error("Workflow execution was aborted.");
  }
}

/** Sleep that rejects as soon as `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Uniform jitter in [min, max). */
export function jitter(min: number, max: number, random: () => number = Math.random): number {
  return Math.floor(min + (max - min) * random());
}
