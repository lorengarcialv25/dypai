import type { Sql } from "postgres";

export type SqlFailureKind = "acquire_timeout" | "queue_full" | "pool_capacity" | "cancelled" | "pool_closed" | "operation";

export class DatabasePoolTimeoutError extends Error {
  readonly code = "DB_POOL_TIMEOUT";
  readonly retryable = false;
  readonly cause = { code: "DB_POOL_TIMEOUT", origin: "infrastructure", helper: "db", operation: "query" };
  constructor(message = "Database connection acquisition timed out") {
    super(message); this.name = "DatabasePoolTimeoutError";
  }
}

/** Admission happens before postgres.js receives SQL, never by racing a write. */
export class SqlAdmission {
  active = 0;
  private waiters: Array<{ grant: () => void; fail: (error: Error) => void }> = [];
  private closed = false;
  private idle: Array<() => void> = [];
  constructor(readonly max: number, readonly timeoutMs: number, readonly maxWaiting: number,
    private readonly touched: () => void = () => {},
    readonly onFailure: (kind: SqlFailureKind) => void = () => {},
    private readonly onAcquire: (seconds: number, outcome: "admitted" | "failed") => void = () => {}) {
    if (![max, timeoutMs, maxWaiting].every(Number.isInteger) || max < 1 || timeoutMs < 1 || maxWaiting < 0)
      throw new Error("Invalid SQL admission limits");
  }
  get waiting() { return this.waiters.length; }
  get busy() { return this.active > 0 || this.waiting > 0; }
  acquire(signal?: AbortSignal): Promise<() => void> {
    const started = performance.now();
    const observe = (outcome: "admitted" | "failed") => this.onAcquire((performance.now() - started) / 1000, outcome);
    this.touched();
    if (this.closed) { observe("failed"); this.onFailure("pool_closed"); return Promise.reject(Object.assign(new Error("Database pool is closing"), { code: "CONNECTION_ENDED" })); }
    if (signal?.aborted) { observe("failed"); this.onFailure("cancelled"); return Promise.reject(Object.assign(new Error("Database query cancelled before acquisition"), { code: "57014" })); }
    if (this.active < this.max) { observe("admitted"); return Promise.resolve(this.take()); }
    if (this.waiters.length >= this.maxWaiting) { observe("failed"); this.onFailure("queue_full"); return Promise.reject(new DatabasePoolTimeoutError("Database connection queue is full")); }
    return new Promise((resolve, reject) => {
      const finish = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); };
      const remove = () => { const i = this.waiters.indexOf(waiter); if (i >= 0) this.waiters.splice(i, 1); };
      const waiter = {
        grant: () => { finish(); observe("admitted"); resolve(this.take()); },
        fail: (error: Error) => {
          const code = (error as Error & { code?: string }).code;
          this.onFailure(code === "DB_POOL_TIMEOUT" ? "acquire_timeout" : code === "57014" ? "cancelled" : "pool_closed");
          remove(); finish(); observe("failed"); reject(error);
        },
      };
      const abort = () => waiter.fail(Object.assign(new Error("Database query cancelled before acquisition"), { code: "57014" }));
      const timer = setTimeout(() => waiter.fail(new DatabasePoolTimeoutError()), this.timeoutMs);
      this.waiters.push(waiter); signal?.addEventListener("abort", abort, { once: true });
    });
  }
  private take() {
    this.active++; let released = false;
    return () => {
      if (released) return; released = true; this.active--; this.touched();
      this.waiters.shift()?.grant();
      if (!this.busy) this.idle.splice(0).forEach(resolve => resolve());
    };
  }
  async close() {
    this.closed = true;
    for (const waiter of [...this.waiters]) waiter.fail(Object.assign(new Error("Database pool is closing"), { code: "CONNECTION_ENDED" }));
    if (this.active) await new Promise<void>(resolve => this.idle.push(resolve));
  }
  async run<T>(operation: () => Promise<T>): Promise<T> {
    const release = await this.acquire();
    try { return await operation(); } catch (error) { this.onFailure("operation"); throw error; } finally { release(); }
  }
}

/**
 * Keep native lazy Query objects (including nested fragments). Intercept their
 * dispatch/settlement hooks rather than converting tagged queries to promises.
 * This adapter is regression-tested against the pinned postgres.js version.
 * Transactions/reservations hold one slot for their entire scope.
 */
export function admitSql(raw: Sql, admission: SqlAdmission): Sql {
  const seen = new WeakSet<object>();
  function query(value: any) {
    if (!value || typeof value.handler !== "function" || typeof value.handle !== "function" || seen.has(value)) return value;
    seen.add(value);
    const dispatch = value.handler;
    const abort = new AbortController();
    const cancel = value.cancel.bind(value);
    let submitted = false;
    let failureRecorded = false;
    const recordFailure = () => {
      if (submitted && !failureRecorded) { failureRecorded = true; admission.onFailure("operation"); }
    };
    value.cancel = () => { if (!submitted) abort.abort(); else return cancel(); };
    let releaseLease = () => {};
    let nativeResolve = value.resolve, nativeReject = value.reject;
    // Cursor iteration replaces these callbacks between batches. Accessors keep
    // settlement tracking attached through those replacements.
    Object.defineProperty(value, "resolve", { configurable: true,
      get: () => (result: any) => {
        if (value.streaming && result?.once) {
          result.once("close", releaseLease); result.once("end", releaseLease);
          result.once("finish", releaseLease);
          result.once("error", () => { recordFailure(); releaseLease(); });
        } else releaseLease();
        nativeResolve(result);
      }, set: fn => { nativeResolve = fn; },
    });
    Object.defineProperty(value, "reject", { configurable: true,
      get: () => (error: unknown) => { recordFailure(); releaseLease(); nativeReject(error); },
      set: fn => { nativeReject = fn; },
    });
    value.handler = (q: any) => {
      void admission.acquire(abort.signal).then(release => {
        releaseLease = release;
        if (abort.signal.aborted) { admission.onFailure("cancelled"); q.reject(Object.assign(new Error("Database query cancelled before acquisition"), { code: "57014" })); return; }
        submitted = true;
        try { dispatch(q); } catch (error) { q.reject(error); }
      }, error => q.reject(error));
    };
    return value;
  }
  return new Proxy(raw, {
    apply(target, self, args) { return query(Reflect.apply(target, self, args)); },
    get(target, property, receiver) {
      if (property === "begin") return (...args: any[]) => admission.run(() => (raw.begin as any)(...args));
      if (property === "reserve") return async () => {
        const release = await admission.acquire();
        try {
          const reserved = await raw.reserve(); const original = reserved.release.bind(reserved); let released = false;
          reserved.release = () => { if (released) return; released = true; try { return original(); } finally { release(); } };
          return reserved;
        } catch (error) { admission.onFailure("operation"); release(); throw error; }
      };
      if (property === "notify") return (...args: any[]) => admission.run(() => (raw.notify as any)(...args));
      if (["unsafe", "file"].includes(String(property)))
        return (...args: any[]) => query(Reflect.apply((target as any)[property], target, args));
      return Reflect.get(target, property, receiver);
    },
  }) as Sql;
}
