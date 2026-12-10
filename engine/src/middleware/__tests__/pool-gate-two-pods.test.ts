import { describe, expect, it } from "bun:test";

/**
 * Dos PROCESOS contra un Redis REAL (DYP-345). El test unitario simula el
 * segundo pod con el mock de Redis; este lo hace de verdad: cada proceso tiene
 * su propia cola en memoria y comparten solo Redis, como los pods del pool.
 *
 * Solo corre con POOL_GATE_REAL_REDIS_URL definido (en CI, un servicio Redis;
 * en local, `POOL_GATE_REAL_REDIS_URL=redis://127.0.0.1:6379 bun test …`).
 */
const REDIS_URL = process.env.POOL_GATE_REAL_REDIS_URL;

function lastJsonLine(text: string): Record<string, any> {
  const lines = text.trim().split("\n").filter((l) => l.trim().startsWith("{"));
  return lines.length ? JSON.parse(lines[lines.length - 1]) : { error: `sin salida JSON: ${text.slice(0, 300)}` };
}

function spawnPod(role: "holder" | "waiter", projectId: string) {
  return Bun.spawn(["bun", "run", `${import.meta.dir}/pool-gate-pod.ts`, role, projectId], {
    env: { ...process.env, REDIS_URL: REDIS_URL!, PROJECT_ID: "", REDIS_SENTINELS: "" },
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe.skipIf(!REDIS_URL)("pool gate con dos procesos y Redis real (DYP-345)", () => {
  it("el que espera en un pod despierta cuando la plaza se libera en OTRO pod", async () => {
    const projectId = `twopods-${Date.now()}`;
    const holder = spawnPod("holder", projectId);
    await Bun.sleep(400); // que el holder tome la plaza antes de que llegue el otro
    const waiter = spawnPod("waiter", projectId);

    const [holderOut, waiterOut, holderErr, waiterErr] = await Promise.all([
      new Response(holder.stdout).text(),
      new Response(waiter.stdout).text(),
      new Response(holder.stderr).text(),
      new Response(waiter.stderr).text(),
    ]);
    await Promise.all([holder.exited, waiter.exited]);

    const h = lastJsonLine(holderOut);
    const w = lastJsonLine(waiterOut);
    if (h.error || w.error) {
      throw new Error(`holder=${JSON.stringify(h)} waiter=${JSON.stringify(w)}\n${holderErr}\n${waiterErr}`);
    }

    expect(h.acquired).toBe(true);
    // Antes del arreglo: 5.000 ms y «Concurrency queue timeout». Ahora: el
    // release en el otro proceso se ve en ≤ 1 tick (250 ms) tras los 150 ms de espera.
    expect(w.acquired_ms).toBeLessThan(2000);
  }, 30_000);
});
