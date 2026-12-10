import { describe, expect, it } from "bun:test";
import { sanitizeErrorMessage, sanitizeStack } from "../sanitize";

describe("sanitizeStack", () => {
  it("returns undefined for missing input", () => {
    expect(sanitizeStack(undefined)).toBeUndefined();
    expect(sanitizeStack("")).toBeUndefined();
  });

  it("strips absolute host paths from frames", () => {
    const stack = [
      "Error: boom",
      "    at Object.run (/app/engine/src/workflow/graphScheduler.ts:120:15)",
      "    at Orchestrator.executeWorkflow (/Users/dev/Desktop/DYPAI/Proyectos/DYPAI_V2/dypai-engine/engine/src/workflow/orchestrator.ts:182:30)",
    ].join("\n");

    const out = sanitizeStack(stack)!;

    expect(out).not.toContain("/app/");
    expect(out).not.toContain("/Users/dev");
    expect(out).not.toContain("Desktop/DYPAI");
    expect(out).toContain("engine/src/workflow/graphScheduler.ts:120:15");
    expect(out).toContain("engine/src/workflow/orchestrator.ts:182:30");
  });

  it("drops node_modules and runtime internal frames", () => {
    const stack = [
      "Error: boom",
      "    at userCode (/app/engine/src/foo.ts:10:5)",
      "    at something (/app/node_modules/ioredis/index.js:100:20)",
      "    at internal (node:internal/process/task_queues:95:5)",
      "    at bunInternal (bun:internal/process:1:1)",
    ].join("\n");

    const out = sanitizeStack(stack)!;

    expect(out).not.toContain("node_modules");
    expect(out).not.toContain("node:internal");
    expect(out).not.toContain("bun:internal");
    expect(out).toContain("userCode");
    expect(out).toContain("3 internal frame(s) hidden");
  });

  it("caps the number of visible frames", () => {
    const frames = Array.from({ length: 30 }, (_, i) => `    at frame${i} (/app/engine/src/x.ts:${i}:1)`);
    const stack = ["Error: boom", ...frames].join("\n");

    const out = sanitizeStack(stack, { maxFrames: 5 })!;

    const visible = out.split("\n").filter((line) => /at frame\d+/.test(line));
    expect(visible.length).toBeLessThanOrEqual(5);
    expect(out).toContain("frames truncated");
  });

  it("sanitizes credentials embedded in error message lines", () => {
    const stack = [
      "Error: failed to connect to postgresql://user:p4ss@db.internal:5432/dypai",
      "    at connect (/app/engine/src/db.ts:1:1)",
    ].join("\n");

    const out = sanitizeStack(stack)!;
    expect(out).toContain("postgresql://[REDACTED]");
    expect(out).not.toContain("p4ss");
    expect(out).not.toContain("db.internal:5432/dypai");
  });
});

describe("sanitizeErrorMessage", () => {
  it("redacts database connection strings", () => {
    expect(sanitizeErrorMessage("connect ECONNREFUSED postgres://u:p@host:5432/db"))
      .toContain("postgres://[REDACTED]");
    expect(sanitizeErrorMessage("redis://:secret@redis.internal:6379"))
      .toContain("redis://[REDACTED]");
  });

  it("redacts internal cluster URLs", () => {
    const msg = "request to https://engine-pool.dypai.svc.cluster.local:8080/admin failed";
    const out = sanitizeErrorMessage(msg);
    expect(out).not.toContain("engine-pool.dypai.svc");
    expect(out).toContain("[INTERNAL_URL_REDACTED]");
  });

  it("redacts private-range IPs", () => {
    expect(sanitizeErrorMessage("fetch failed at 10.0.1.23:5432"))
      .toContain("[INTERNAL_IP_REDACTED]");
    expect(sanitizeErrorMessage("fetch failed at 192.168.1.1"))
      .toContain("[INTERNAL_IP_REDACTED]");
    expect(sanitizeErrorMessage("fetch failed at 172.16.4.5"))
      .toContain("[INTERNAL_IP_REDACTED]");
  });

  it("leaves public IPs alone", () => {
    const out = sanitizeErrorMessage("fetch failed at 8.8.8.8");
    expect(out).toContain("8.8.8.8");
  });

  it("redacts bearer tokens", () => {
    const out = sanitizeErrorMessage('401 Unauthorized: "Bearer abcdef1234567890xyz"');
    expect(out).toContain("Bearer [REDACTED]");
    expect(out).not.toContain("abcdef1234567890xyz");
  });

  it("redacts labeled secrets and api keys", () => {
    const out = sanitizeErrorMessage('config: { api_key: "sk-ABCDEFGHIJKLMNOP" }');
    expect(out).toContain("[REDACTED]");
    expect(out).not.toContain("sk-ABCDEFGHIJKLMNOP");
  });

  it("is a no-op for empty input", () => {
    expect(sanitizeErrorMessage("")).toBe("");
  });
});
