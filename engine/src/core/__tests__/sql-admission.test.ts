import { test, expect } from "bun:test";
import { SqlAdmission } from "../sql-admission";

test("bounded FIFO queue expires without invoking work later", async () => {
  const gate = new SqlAdmission(1, 20, 1); const release = await gate.acquire(); let called = 0;
  const waiting = gate.run(async () => ++called);
  await expect(gate.acquire()).rejects.toHaveProperty("code", "DB_POOL_TIMEOUT");
  await expect(waiting).rejects.toHaveProperty("code", "DB_POOL_TIMEOUT");
  expect(gate.waiting).toBe(0); release(); await Bun.sleep(5);
  expect(called).toBe(0); expect(gate.active).toBe(0);
});

test("abort removes a waiter; release is idempotent; close drains active work", async () => {
  const gate = new SqlAdmission(1, 1000, 2); const release = await gate.acquire();
  const abort = new AbortController(); const waiter = gate.acquire(abort.signal); abort.abort();
  await expect(waiter).rejects.toHaveProperty("code", "57014"); expect(gate.waiting).toBe(0);
  let closed = false; const closing = gate.close().then(() => { closed = true; });
  await Bun.sleep(1); expect(closed).toBe(false);
  await expect(gate.acquire()).rejects.toHaveProperty("code", "CONNECTION_ENDED");
  release(); release(); await closing; expect(gate.active).toBe(0);
});

test("operations release on errors and grants retain FIFO order", async () => {
  const gate = new SqlAdmission(1, 1000, 3); const release = await gate.acquire(); const order: number[] = [];
  const a = gate.run(async () => { order.push(1); throw new Error("fixture"); });
  const b = gate.run(async () => { order.push(2); });
  release(); await expect(a).rejects.toThrow("fixture"); await b;
  expect(order).toEqual([1,2]); expect(gate.busy).toBe(false);
});

test("metrics classify each rejected admission once and preserve lease cleanup", async () => {
  const failures: string[] = [];
  const gate = new SqlAdmission(1, 15, 1, undefined, kind => failures.push(kind));
  const release = await gate.acquire();
  const timeout = gate.acquire();
  await expect(gate.acquire()).rejects.toHaveProperty("code", "DB_POOL_TIMEOUT");
  await expect(timeout).rejects.toHaveProperty("code", "DB_POOL_TIMEOUT");
  const abort = new AbortController();
  const cancelled = gate.acquire(abort.signal); abort.abort();
  await expect(cancelled).rejects.toHaveProperty("code", "57014");
  const closingWaiter = gate.acquire(); const closing = gate.close();
  await expect(closingWaiter).rejects.toHaveProperty("code", "CONNECTION_ENDED");
  await expect(gate.acquire()).rejects.toHaveProperty("code", "CONNECTION_ENDED");
  release(); release(); await closing;
  expect(failures).toEqual(["queue_full", "acquire_timeout", "cancelled", "pool_closed", "pool_closed"]);
  expect(gate.active).toBe(0); expect(gate.waiting).toBe(0);
});

test("metrics count operation failure once without counting successful operations", async () => {
  const failures: string[] = [];
  const gate = new SqlAdmission(1, 100, 1, undefined, kind => failures.push(kind));
  await expect(gate.run(async () => { throw new Error("SQL failed"); })).rejects.toThrow("SQL failed");
  await gate.run(async () => 42);
  expect(failures).toEqual(["operation"]);
  expect(gate.active).toBe(0);
});
