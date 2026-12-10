import { afterAll, afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";

const projectStorage = new AsyncLocalStorage<string>();
const draftStorage = new AsyncLocalStorage<boolean>();
const enqueue = mock((_entry: any) => {});
mock.module("../db", () => ({ requestProjectIdStorage: projectStorage, requestDraftModeStorage: draftStorage }));
mock.module("../engineLogPersister", () => ({ engineLogPersister: { enqueue } }));
const { userLogNode, userLogWorkflow } = await import("../userLog");
const stderr = spyOn(console, "error").mockImplementation(() => {});
afterEach(() => { enqueue.mockClear(); stderr.mockClear(); });
afterAll(() => stderr.mockRestore());

const projectId = "00000000-0000-0000-0000-000000000001";
const capacityCause = (code: string) => ({ code, origin: "infrastructure", helper: "db", operation: "query" });

function emit(error: unknown) {
  projectStorage.run(projectId, () => draftStorage.run(true, () => {
    userLogNode.failed({ node_id: "sql", execution_id: "execution", code: "UNTRUSTED", cause: { sql: "private" } }, "Safe node failure", error);
    userLogWorkflow.failed("workflow", "Safe workflow failure", 12, error);
  }));
  return enqueue.mock.calls.map(([entry]) => entry);
}

describe("HM-812 persisted capacity error codes", () => {
  for (const code of ["DB_CONNECTION_LIMIT", "DB_POOL_TIMEOUT"]) {
    test(`${code} survives both failure producers without raw error metadata`, () => {
      const cause = capacityCause(code);
      const error = Object.assign(new Error("postgres://user:password@private/db SELECT secret"), {
        cause: { ...cause, sql: "SELECT secret", password: "private-password", invocation_id: "private_token_123" },
      });
      const events = emit(error);
      expect(events).toHaveLength(2); // two log events, not two distinct failed requests
      for (const event of events) {
        expect(event).toMatchObject({ project_id: projectId, environment: "draft", level: "error", meta: { code, cause } });
        expect(event.meta.cause).toEqual(cause);
        expect(JSON.stringify(event)).not.toMatch(/postgres:|SELECT secret|private-password|private_token_123|UNTRUSTED/);
      }
      expect(events.map(event => event.cat)).toEqual(["node", "workflow"]);
    });
  }

  test("direct sanitized infrastructure errors also preserve their code", () => {
    for (const event of emit(capacityCause("DB_POOL_TIMEOUT"))) {
      expect(event.meta.code).toBe("DB_POOL_TIMEOUT");
    }
  });

  test("unknown, unvalidated and unrelated errors cannot supply capacity metadata", () => {
    for (const error of [undefined, null, "DB_POOL_TIMEOUT", { code: "DB_POOL_TIMEOUT" },
      { cause: capacityCause("CUSTOMER_CODE") }, { cause: capacityCause("DB_CONNECTION_UNAVAILABLE") },
      { cause: { ...capacityCause("DB_POOL_TIMEOUT"), origin: "user" } },
      { cause: { ...capacityCause("DB_POOL_TIMEOUT"), operation: "arbitrary SQL" } }]) {
      enqueue.mockClear();
      for (const event of emit(error)) {
        expect(event.meta).not.toHaveProperty("code");
        expect(event.meta).not.toHaveProperty("cause");
      }
    }
  });
});
