import { describe, expect, test } from "bun:test";
import { extractWebhookDedupKey } from "../webhooks";

describe("extractWebhookDedupKey", () => {
  test("Idempotency-Key header wins", () => {
    expect(extractWebhookDedupKey({}, { "idempotency-key": "abc123" })).toBe("idem:abc123");
    expect(extractWebhookDedupKey({}, { "x-idempotency-key": "xy" })).toBe("idem:xy");
  });

  test("Stripe event object → stable event id", () => {
    const evt = { id: "evt_1abc", object: "event", type: "payment_intent.succeeded" };
    expect(extractWebhookDedupKey(evt, {})).toBe("stripe:evt_1abc");
  });

  test("header takes precedence over stripe id", () => {
    const evt = { id: "evt_1abc", object: "event" };
    expect(extractWebhookDedupKey(evt, { "idempotency-key": "H" })).toBe("idem:H");
  });

  test("no key for a plain object without event shape", () => {
    expect(extractWebhookDedupKey({ foo: "bar" }, {})).toBeNull();
    expect(extractWebhookDedupKey({ id: "evt_1", object: "charge" }, {})).toBeNull();
  });

  test("no key for arrays / primitives / empty", () => {
    expect(extractWebhookDedupKey([1, 2, 3], {})).toBeNull();
    expect(extractWebhookDedupKey("hello", {})).toBeNull();
    expect(extractWebhookDedupKey(null, {})).toBeNull();
    expect(extractWebhookDedupKey({}, {})).toBeNull();
  });

  test("keys are length-capped", () => {
    const long = "e".repeat(500);
    const key = extractWebhookDedupKey({}, { "idempotency-key": long })!;
    expect(key.length).toBeLessThanOrEqual(205);
  });
});
