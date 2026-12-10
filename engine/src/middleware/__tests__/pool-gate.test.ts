import { beforeEach, describe, expect, it, mock } from "bun:test";
import { createHash } from "crypto";

let redisClientValue: any = null;
let mockRedisEval: ReturnType<typeof mock>;
let mockIsPoolMode: ReturnType<typeof mock>;

mock.module("../../core/redis", () => ({
  redisClient: {
    getClient: () => redisClientValue,
  },
}));

mock.module("../../core/logger", () => ({
	  logger: {
	    debug: mock(() => {}),
	    error: mock(() => {}),
	    warn: mock(() => {}),
	    info: mock(() => {}),
  },
}));

mock.module("../../core/project-config", () => {
  mockIsPoolMode = mock(() => true);
  return {
    isPoolMode: mockIsPoolMode,
    getProjectConfig: mock(async () => null),
  };
});

const { checkScopedRateLimit, acquireGate, releaseGate, getGateStats, __resetGateRedisHealthForTests } =
  await import("../pool-gate");

const projectConfig = {
  max_concurrency: 1,
  plan_priority: 1,
} as any;

describe("pool gate rate limits", () => {
  beforeEach(() => {
    mockRedisEval = mock(async () => [1, 1, 1000]);
    redisClientValue = { eval: mockRedisEval };
    mockIsPoolMode.mockReturnValue(true);
    delete process.env.POOL_GATE_FAIL_OPEN;
  });

  it("uses Redis for shared fixed-window rate limiting", async () => {
    mockRedisEval.mockResolvedValueOnce([0, 3, 750]);
    const key = "project-1:ip:1.2.3.4";
    const fingerprint = createHash("sha256").update(key).digest("hex").slice(0, 32);

    const result = await checkScopedRateLimit("auth:signin", key, 2, 1000);

    expect(result.allowed).toBe(false);
    expect(result.remaining).toBe(0);
    expect(result.retryAfterSeconds).toBe(1);
    expect(mockRedisEval).toHaveBeenCalledWith(
      expect.any(String),
      1,
      `poolgate:rl:auth:signin:${fingerprint}`,
      "2",
      "1000",
    );
  });

  it("falls back to local rate limiting when Redis is not configured", async () => {
    redisClientValue = null;
    const key = `project-local-${Date.now()}`;

    const first = await checkScopedRateLimit("project-rps", key, 1, 1000);
    const second = await checkScopedRateLimit("project-rps", key, 1, 1000);

    expect(first.allowed).toBe(true);
    expect(second.allowed).toBe(false);
  });
});

describe("pool gate rate-limit headers (DYP-421)", () => {
  beforeEach(() => {
    mockRedisEval = mock(async () => [1, 7, 750]);
    redisClientValue = { eval: mockRedisEval };
    mockIsPoolMode.mockReturnValue(true);
  });

  it("emits X-RateLimit-Reset as the unix second when the window resets, next to Limit/Remaining", async () => {
    const { poolGateMiddleware } = await import("../pool-gate");
    const headers: Record<string, string> = {};
    const project = { projectId: "project-headers", config: { rate_limit_rps: 10, max_concurrency: 1, plan_priority: 1 } };
    const c = {
      req: { path: "/api/v0/things" },
      get: (key: string) => (key === "project" ? project : key === "projectConfig" ? project.config : key === "projectId" ? project.projectId : undefined),
      header: (name: string, value: string) => { headers[name] = value; },
      json: (body: unknown, status?: number) => ({ body, status }),
    } as any;
    const before = Date.now();
    let nextCalled = false;
    await poolGateMiddleware(c, (async () => { nextCalled = true; }) as any);
    expect(nextCalled).toBe(true);
    expect(headers["X-RateLimit-Limit"]).toBe("10");
    expect(headers["X-RateLimit-Remaining"]).toBe("3"); // limit 10 - count 7
    const reset = Number(headers["X-RateLimit-Reset"]);
    expect(Number.isInteger(reset)).toBe(true);
    // 750 ms window remaining → the reset second is within [now, now + 2 s], never a millisecond value.
    expect(reset).toBeGreaterThanOrEqual(Math.floor(before / 1000));
    expect(reset).toBeLessThanOrEqual(Math.ceil((before + 750) / 1000) + 1);
    expect(reset).toBeLessThan(before);
  });
});

describe("pool gate concurrency", () => {
  beforeEach(() => {
    mockRedisEval = mock(async () => [1, 1]);
    redisClientValue = { eval: mockRedisEval };
    mockIsPoolMode.mockReturnValue(true);
  });

  it("acquires and releases concurrency through Redis", async () => {
    const acquired = await acquireGate("project-conc", projectConfig);
    await releaseGate("project-conc");

    expect(acquired).toBe(true);
    expect(mockRedisEval).toHaveBeenCalledWith(
      expect.any(String),
      1,
      "poolgate:conc:project-conc",
      "1",
      "60",
    );
    expect(mockRedisEval).toHaveBeenCalledWith(
      expect.any(String),
      1,
      "poolgate:conc:project-conc",
      "60",
    );
  });

  it("reports an immediate admission separately from queue time", async () => {
    const onMetrics = mock(() => {});
    expect(await acquireGate("project-metrics-fast", projectConfig, { onMetrics })).toBe(true);

    expect(onMetrics).toHaveBeenCalledTimes(1);
    expect(onMetrics.mock.calls[0]?.[0]).toMatchObject({ queued: false });
    expect(onMetrics.mock.calls[0]?.[0].queueWaitMs).toBeGreaterThanOrEqual(0);
    expect(onMetrics.mock.calls[0]?.[0].admitLatencyMs).toBeGreaterThanOrEqual(0);
    await releaseGate("project-metrics-fast");
  });

  it("never changes admission when an observability callback throws", async () => {
    const acquired = await acquireGate("project-metrics-isolated", projectConfig, {
      onMetrics: () => { throw new Error("metrics sink unavailable"); },
    });
    expect(acquired).toBe(true);
    await releaseGate("project-metrics-isolated");
  });
});

const { queueWaitMsFor } = await import("../pool-gate");

describe("pool gate queue wait (capacity Fase 1)", () => {

  beforeEach(() => {
    redisClientValue = null; // local mode: in-memory slots
  });

  it("waits the size's workflow budget, then rejects naming the waited ms", async () => {
    const config = { max_concurrency: 1, plan_priority: 1, workflow_timeout_seconds: 1 } as any;
    const pid = "queue-wait-project";
    expect(await acquireGate(pid, config)).toBe(true);
    const onMetrics = mock(() => {});
    const started = Date.now();
    await expect(acquireGate(pid, config, { onMetrics })).rejects.toThrow("Concurrency queue timeout (1000ms)");
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(onMetrics).toHaveBeenCalledTimes(1);
    expect(onMetrics.mock.calls[0]?.[0]).toMatchObject({ queued: true, admitLatencyMs: 0 });
    expect(onMetrics.mock.calls[0]?.[0].queueWaitMs).toBeGreaterThanOrEqual(900);
    await releaseGate(pid);
  });

  it("a queued request gets the slot when the holder releases in time", async () => {
    const config = { max_concurrency: 1, plan_priority: 1, workflow_timeout_seconds: 2 } as any;
    const pid = "queue-drain-project";
    expect(await acquireGate(pid, config)).toBe(true);
    const waiter = acquireGate(pid, config);
    setTimeout(() => {
      void releaseGate(pid);
    }, 150);
    expect(await waiter).toBe(true);
    await releaseGate(pid);
  });

  it("reports FIFO wait and the final admission probe as different timings", async () => {
    const config = { max_concurrency: 1, plan_priority: 1, workflow_timeout_seconds: 2 } as any;
    const pid = "queue-metrics-project";
    expect(await acquireGate(pid, config)).toBe(true);
    const onMetrics = mock(() => {});
    const waiter = acquireGate(pid, config, { onMetrics });
    setTimeout(() => void releaseGate(pid), 100);

    expect(await waiter).toBe(true);
    expect(onMetrics).toHaveBeenCalledTimes(1);
    expect(onMetrics.mock.calls[0]?.[0]).toMatchObject({ queued: true });
    expect(onMetrics.mock.calls[0]?.[0].queueWaitMs).toBeGreaterThanOrEqual(80);
    expect(onMetrics.mock.calls[0]?.[0].admitLatencyMs)
      .toBeLessThanOrEqual(onMetrics.mock.calls[0]?.[0].queueWaitMs);
    await releaseGate(pid);
  });

  it("falls back to the legacy fuse without a usable timeout, and clamps", () => {
    expect(queueWaitMsFor({ workflow_timeout_seconds: 0 } as any)).toBe(5000);
    expect(queueWaitMsFor({} as any)).toBe(5000);
    expect(queueWaitMsFor({ workflow_timeout_seconds: 120 } as any)).toBe(120_000);
    expect(queueWaitMsFor({ workflow_timeout_seconds: 10_000 } as any)).toBe(600_000);
  });
});

const { ConcurrencyQueueTimeoutError, ConcurrencyQueueAbortedError } = await import("../pool-gate");

describe("pool gate queue: despertar entre pods, orden y cancelación (DYP-345)", () => {
  beforeEach(() => {
    __resetGateRedisHealthForTests();
    redisClientValue = null;
    mockIsPoolMode.mockReturnValue(true);
    delete process.env.POOL_GATE_FAIL_OPEN;
  });

  const config = (workflowTimeoutSeconds = 5) =>
    ({ max_concurrency: 1, plan_priority: 1, workflow_timeout_seconds: workflowTimeoutSeconds }) as any;

  it("despierta cuando la plaza aparece en Redis sin ningún release local (la soltó otro pod o venció el TTL)", async () => {
    // Redis dice «lleno» hasta que alguien de fuera suelta; aquí NADIE llama a releaseGate.
    let redisFull = true;
    mockRedisEval = mock(async () => (redisFull ? [0, 1] : [1, 1]));
    redisClientValue = { eval: mockRedisEval };
    const pid = `xpod-${Date.now()}`;

    const started = Date.now();
    const waiter = acquireGate(pid, config(5));
    setTimeout(() => {
      redisFull = false; // otro pod hizo DECR: la plaza existe, pero su drainQueue corrió allí, no aquí
    }, 300);

    expect(await waiter).toBe(true);
    // Antes esperaba los 5.000 ms enteros y moría con «Concurrency queue timeout».
    expect(Date.now() - started).toBeLessThan(2000);
    await releaseGate(pid);
  });

  it("con alguien en cola, el recién llegado se pone detrás aunque Redis ya tenga plaza", async () => {
    let redisFull = true;
    mockRedisEval = mock(async () => (redisFull ? [0, 1] : [1, 1]));
    redisClientValue = { eval: mockRedisEval };
    const pid = `barge-${Date.now()}`;
    const order: string[] = [];

    const first = acquireGate(pid, config(5)).then(() => order.push("first"));
    await Bun.sleep(30); // first ya está en la cola de este pod
    redisFull = false; // la plaza aparece; el tick aún no ha pasado
    const second = acquireGate(pid, config(5)).then(() => order.push("second"));

    await first;
    await second;
    // Antes: «second» pedía la plaza directo a Redis y entraba en 1 s; «first» seguía esperando.
    expect(order).toEqual(["first", "second"]);
    await releaseGate(pid);
    await releaseGate(pid);
  });

  it("cancela la espera cuando el llamante aborta, con su propio error, y deja la cola limpia", async () => {
    const pid = `abort-${Date.now()}`;
    expect(await acquireGate(pid, config(5))).toBe(true);

    const ac = new AbortController();
    const waiter = acquireGate(pid, config(5), { signal: ac.signal });
    await Bun.sleep(20);
    ac.abort(new Error("parent workflow timed out"));

    await expect(waiter).rejects.toBeInstanceOf(ConcurrencyQueueAbortedError);
    await expect(waiter).rejects.toThrow("Concurrency queue wait cancelled");
    await expect(waiter).rejects.toThrow("parent workflow timed out");

    // La entrada salió de la cola: soltar la plaza no se la da a un muerto,
    // y la siguiente toma entra directa (sin «Too many queued requests»).
    await releaseGate(pid);
    expect(await acquireGate(pid, config(5))).toBe(true);
    await releaseGate(pid);
  });

  it("una señal ya abortada rechaza al instante sin tocar la cola", async () => {
    const pid = `preabort-${Date.now()}`;
    const ac = new AbortController();
    ac.abort();
    await expect(acquireGate(pid, config(5), { signal: ac.signal })).rejects.toBeInstanceOf(
      ConcurrencyQueueAbortedError,
    );
    // Nada quedó ocupado: la plaza sigue libre.
    expect(await acquireGate(pid, config(5))).toBe(true);
    await releaseGate(pid);
  });

  it("maxWaitMs acota la espera por debajo del presupuesto del tamaño (DYP-346)", async () => {
    const pid = `maxwait-${Date.now()}`;
    expect(await acquireGate(pid, config(10))).toBe(true);
    const t0 = Date.now();
    const waiter = acquireGate(pid, config(10), { maxWaitMs: 300 });
    await expect(waiter).rejects.toBeInstanceOf(ConcurrencyQueueTimeoutError);
    await expect(waiter).rejects.toThrow("Concurrency queue timeout (300ms)");
    expect(Date.now() - t0).toBeLessThan(1500);
    await releaseGate(pid);
  });

  it("el timeout dice qué proyecto y qué límite, no solo los milisegundos", async () => {
    const pid = `msg-${Date.now()}`;
    expect(await acquireGate(pid, config(1))).toBe(true);
    await expect(acquireGate(pid, config(1))).rejects.toThrow(`no slot freed for project ${pid}`);
    await releaseGate(pid);
  });

  it("la cola se ve en las estadísticas del gate", async () => {
    const pid = `stats-${Date.now()}`;
    expect(await acquireGate(pid, config(5))).toBe(true);
    const waiter = acquireGate(pid, config(5));
    await Bun.sleep(20);
    const stats = getGateStats() as any;
    expect(stats.totalQueued).toBeGreaterThanOrEqual(1);
    expect(stats.queuedProjects).toBeGreaterThanOrEqual(1);
    await releaseGate(pid);
    expect(await waiter).toBe(true);
    await releaseGate(pid);
  });
});

const {
  operationGateStorage,
  nodeWorkStorage,
  enterNodeWork,
  leaveNodeWork,
  yieldWorkWhile,
} = await import("../../core/work-slot");

describe("work slots (capacidad Fase 2)", () => {
  beforeEach(() => {
    redisClientValue = null; // modo local
  });

  const opState = (mode: any, projectId: string, maxConc = 1, budgetMs = 2000) => ({
    projectId,
    config: { max_concurrency: maxConc, plan_priority: 1, workflow_timeout_seconds: 2 } as any,
    mode,
    deadlineAt: Date.now() + budgetMs,
    metrics: { yields: 0, workWaitMs: 0, shadowOverLimit: 0 },
  });

  it("off: entrar y salir son no-op y nada toca contadores", async () => {
    await operationGateStorage.run(opState("off", "ws-off") as any, async () => {
      const st = await enterNodeWork();
      expect(st).toBeNull();
      await leaveNodeWork(st);
    });
  });

  it("yield fuera de un contexto instrumentado es transparente", async () => {
    const r = await yieldWorkWhile(async () => 42);
    expect(r).toBe(42);
  });

  it("enforce: el 2º nodo espera al cocinero y el yield del 1º lo desbloquea", async () => {
    const op = opState("enforce", "ws-enf", 1) as any;
    await operationGateStorage.run(op, async () => {
      const first = await enterNodeWork(); // toma el único cocinero
      expect(first).not.toBeNull();

      let secondEntered = false;
      const second = operationGateStorage.run(opState("enforce", "ws-enf", 1) as any, async () => {
        const st = await enterNodeWork(); // debe esperar en cola
        secondEntered = true;
        await leaveNodeWork(st);
      });

      await Bun.sleep(60);
      expect(secondEntered).toBe(false); // sigue esperando: el cocinero está ocupado

      // El 1º entra en una espera externa → suelta el cocinero → el 2º entra.
      await nodeWorkStorage.run(first!, () =>
        yieldWorkWhile(async () => {
          await Bun.sleep(120);
        }),
      );
      await second;
      expect(secondEntered).toBe(true);
      expect(op.metrics.yields).toBe(1);
      await leaveNodeWork(first);

      // Balance: el cocinero quedó libre — una nueva toma entra al instante.
      const again = await enterNodeWork();
      expect(again).not.toBeNull();
      await leaveNodeWork(again);
    });
  });

  it("enforce: retomar jamás espera más que el presupuesto restante", async () => {
    const opA = opState("enforce", "ws-deadline", 1) as any;
    await operationGateStorage.run(opA, async () => {
      const holder = await enterNodeWork(); // ocupa el cocinero y no lo suelta
      const opB = opState("enforce", "ws-deadline", 1, 400) as any; // presupuesto corto
      const started = Date.now();
      await expect(
        operationGateStorage.run(opB, async () => {
          await enterNodeWork();
        }),
      ).rejects.toThrow("Concurrency queue timeout");
      expect(Date.now() - started).toBeLessThan(1500);
      await leaveNodeWork(holder);
    });
  });

  it("enforce: un llamante con plazo propio retoma dentro de su deadline/señal, no del presupuesto del workflow", async () => {
    const opA = opState("enforce", "ws-own-deadline", 1, 5_000) as any;
    await operationGateStorage.run(opA, async () => {
      const node = await enterNodeWork(); // toma el único cocinero
      let holder: any = null;
      const started = Date.now();
      // Mientras espera fuera, otro nodo coge el cocinero y no lo suelta.
      await expect(nodeWorkStorage.run(node!, () =>
        yieldWorkWhile(async () => {
          holder = await operationGateStorage.run(opState("enforce", "ws-own-deadline", 1) as any, () => enterNodeWork());
        }, { deadlineAt: Date.now() + 300 }),
      )).rejects.toThrow("Concurrency queue timeout");
      expect(Date.now() - started).toBeLessThan(1_000); // no los 5 s del workflow
      expect(node!.held).toBe(false); // sin cocinero: leaveNodeWork no suelta nada ajeno

      await leaveNodeWork(holder);

      // Igual con la señal del llamante: abortar corta la espera para retomar.
      const node2 = await enterNodeWork();
      const controller = new AbortController();
      let holder2: any = null;
      const aborted = Date.now();
      await expect(nodeWorkStorage.run(node2!, () =>
        yieldWorkWhile(async () => {
          holder2 = await operationGateStorage.run(opState("enforce", "ws-own-deadline", 1) as any, () => enterNodeWork());
          setTimeout(() => controller.abort(new Error("pdf deadline")), 50);
        }, { signal: controller.signal }),
      )).rejects.toThrow();
      expect(Date.now() - aborted).toBeLessThan(500);
      expect(node2!.held).toBe(false);
      await leaveNodeWork(holder2);
    });
  });

  it("shadow: nunca bloquea y cuenta divergencias sobre el límite", async () => {
    const op = opState("shadow", "ws-shadow", 1) as any;
    await operationGateStorage.run(op, async () => {
      const a = await enterNodeWork();
      const b = await enterNodeWork(); // 2 > límite 1 → divergencia, sin bloquear
      expect(op.metrics.shadowOverLimit).toBeGreaterThanOrEqual(1);
      await leaveNodeWork(b);
      await leaveNodeWork(a);
    });
  });
});

describe("pool gate fail-open / degraded mode (issue #91)", () => {
  beforeEach(() => {
    __resetGateRedisHealthForTests();
    mockRedisEval = mock(async () => [1, 1]);
    redisClientValue = { eval: mockRedisEval };
    mockIsPoolMode.mockReturnValue(true);
    delete process.env.POOL_GATE_FAIL_OPEN;
  });

  it("admits on per-pod limits when Redis errors (default fail-open)", async () => {
    mockRedisEval.mockRejectedValueOnce(new Error("boom"));
    const project = `p-open-${Date.now()}`;
    const ok = await acquireGate(project, { max_concurrency: 2, plan_priority: 1 } as any);
    expect(ok).toBe(true);
    await releaseGate(project);
  });

  it("keeps strict closing when POOL_GATE_FAIL_OPEN=false", async () => {
    process.env.POOL_GATE_FAIL_OPEN = "false";
    mockRedisEval.mockRejectedValueOnce(new Error("boom"));
    await expect(
      acquireGate(`p-closed-${Date.now()}`, { max_concurrency: 2, plan_priority: 1 } as any),
    ).rejects.toThrow("Concurrency gate temporarily unavailable");
    delete process.env.POOL_GATE_FAIL_OPEN;
  });

  it("degraded admission still enforces the per-pod limit", async () => {
    mockRedisEval.mockRejectedValue(new Error("down"));
    const project = `p-limit-${Date.now()}`;
    const config = { max_concurrency: 1, plan_priority: 1, workflow_timeout_seconds: 1 } as any;
    expect(await acquireGate(project, config)).toBe(true);
    await expect(acquireGate(project, config)).rejects.toThrow("Concurrency queue timeout");
    await releaseGate(project);
  });

  it("opens the breaker after repeated failures and stops calling Redis", async () => {
    mockRedisEval.mockRejectedValue(new Error("down"));
    const config = { max_concurrency: 5, plan_priority: 1 } as any;
    const base = `p-brk-${Date.now()}`;
    for (let i = 0; i < 3; i++) await acquireGate(`${base}-${i}`, config);
    expect((getGateStats() as any).gateBreakerOpen).toBe(true);
    const callsAfterTrip = mockRedisEval.mock.calls.length;
    const ok = await acquireGate(`${base}-x`, config);
    expect(ok).toBe(true);
    expect(mockRedisEval.mock.calls.length).toBe(callsAfterTrip);
  });

  it("a hung Redis call times out instead of hanging admission", async () => {
    mockRedisEval.mockImplementationOnce(() => new Promise(() => {}));
    const t0 = Date.now();
    const ok = await acquireGate(`p-hang-${Date.now()}`, { max_concurrency: 2, plan_priority: 1 } as any);
    expect(ok).toBe(true);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("recovers and resets state on the next Redis success", async () => {
    mockRedisEval.mockRejectedValueOnce(new Error("blip"));
    await acquireGate(`p-rec-a-${Date.now()}`, { max_concurrency: 2, plan_priority: 1 } as any);
    expect((getGateStats() as any).gateDegraded).toBe(true);
    await acquireGate(`p-rec-b-${Date.now()}`, { max_concurrency: 2, plan_priority: 1 } as any);
    const stats = getGateStats() as any;
    expect(stats.gateDegraded).toBe(false);
    expect(stats.gateRedisFailures).toBe(0);
  });

  it("rate limit falls back locally when Redis errors (fail-open)", async () => {
    mockRedisEval.mockRejectedValueOnce(new Error("boom"));
    const res = await checkScopedRateLimit("project-rps", `k-${Date.now()}`, 5, 1000);
    expect(res.allowed).toBe(true);
    expect(res.unavailable).toBeUndefined();
  });

  it("rate limit reports unavailable when fail-open is disabled", async () => {
    process.env.POOL_GATE_FAIL_OPEN = "false";
    mockRedisEval.mockRejectedValueOnce(new Error("boom"));
    const res = await checkScopedRateLimit("project-rps", `k2-${Date.now()}`, 5, 1000);
    expect(res.allowed).toBe(false);
    expect(res.unavailable).toBe(true);
    delete process.env.POOL_GATE_FAIL_OPEN;
  });
});

const { acquireWorkSlot } = await import("../pool-gate");

describe("work slot: cancelación durante el primer sondeo (N4 residual)", () => {
  let releaseCalls = 0;
  const cfg = { max_concurrency: 1, plan_priority: 1, workflow_timeout_seconds: 2 } as any;
  /** Redis cuyo ACQUIRE tarda `delayMs` y concede (o no); RELEASE se cuenta. */
  const slowProbeRedis = (grant: boolean, delayMs = 100) => ({
    eval: mock(async (_script: string, _keys: number, _key: string, ...args: string[]) => {
      if (args.length === 2) {
        await Bun.sleep(delayMs);
        return grant ? [1, 1] : [0, 1];
      }
      releaseCalls += 1;
      return 0;
    }),
  });

  beforeEach(() => {
    releaseCalls = 0;
    __resetGateRedisHealthForTests?.();
    mockIsPoolMode.mockReturnValue(true);
  });

  it("aborto a 20 ms con sondeo negativo de 100 ms ⇒ cancela enseguida, no espera el presupuesto", async () => {
    redisClientValue = slowProbeRedis(false);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("pdf deadline")), 20);
    const started = Date.now();
    await expect(
      acquireWorkSlot(`n4-neg-${Date.now()}`, cfg, 1_200, controller.signal, Date.now() + 1_200),
    ).rejects.toThrow("Concurrency queue wait cancelled");
    expect(Date.now() - started).toBeLessThan(80);
  });

  it("aborto a 20 ms con sondeo POSITIVO de 100 ms ⇒ rechaza y libera la concesión tardía exactamente una vez", async () => {
    redisClientValue = slowProbeRedis(true);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("pdf deadline")), 20);
    const started = Date.now();
    await expect(
      acquireWorkSlot(`n4-pos-${Date.now()}`, cfg, 1_200, controller.signal, Date.now() + 1_200),
    ).rejects.toThrow("Concurrency queue wait cancelled");
    expect(Date.now() - started).toBeLessThan(80);
    await Bun.sleep(150); // llega la concesión tardía
    expect(releaseCalls).toBe(1);
    await Bun.sleep(100);
    expect(releaseCalls).toBe(1);
  });

  it("el plazo absoluto incluye el sondeo: deadline 50 ms, sondeo 100 ms ⇒ timeout a ~50 ms", async () => {
    redisClientValue = slowProbeRedis(false);
    const started = Date.now();
    await expect(
      acquireWorkSlot(`n4-deadline-${Date.now()}`, cfg, 1_200, undefined, Date.now() + 50),
    ).rejects.toThrow("Concurrency queue timeout");
    expect(Date.now() - started).toBeLessThan(90);
  });

  it("un sondeo que concede a tiempo sigue devolviendo el hueco en modo estricto", async () => {
    redisClientValue = slowProbeRedis(true, 10);
    expect(await acquireWorkSlot(`n4-ok-${Date.now()}`, cfg, 1_200, new AbortController().signal, Date.now() + 1_200)).toBe(true);
    expect(releaseCalls).toBe(0);
  });

  it("llamadores SIN plazo: comportamiento histórico intacto (suelo de 250 ms tras el sondeo, aborto en sondeo no comprobado)", async () => {
    // Presupuesto pedido 10 ms ⇒ el suelo histórico de 250 ms sigue aplicando.
    redisClientValue = slowProbeRedis(false, 0);
    const started = Date.now();
    await expect(acquireWorkSlot(`legacy-floor-${Date.now()}`, cfg, 10)).rejects.toThrow("Concurrency queue timeout");
    expect(Date.now() - started).toBeGreaterThanOrEqual(240);

    // Sin deadlineAt el modo estricto no se activa: un sondeo positivo tras el aborto
    // sigue devolviendo true (lo que hacían acquireGate/acquireWorkSlot antes).
    redisClientValue = slowProbeRedis(true, 60);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("late")), 10);
    expect(await acquireWorkSlot(`legacy-abort-${Date.now()}`, cfg, 1_200, controller.signal)).toBe(true);
    expect(releaseCalls).toBe(0);
    redisClientValue = slowProbeRedis(true, 0);
    expect(await acquireGate(`legacy-gate-${Date.now()}`, projectConfig)).toBe(true);
  });
});
