import { describe, expect, test } from "bun:test";
import {
  effectiveVerticalEndUserLimit,
  isClientCapacityMutation,
  verticalEndUserSource,
} from "../vertical-end-users";

describe("vertical end-user source", () => {
  test("Dytrainer counts active client records instead of auth users", () => {
    expect(verticalEndUserSource("dytrainer")).toBe("dytrainer_active_clients");
    expect(verticalEndUserSource("dytrain")).toBe("dytrainer_active_clients");
    expect(verticalEndUserSource(" DYTRAINER ")).toBe("dytrainer_active_clients");
  });

  test("unknown verticals retain the legacy auth-user source", () => {
    expect(verticalEndUserSource("another-vertical")).toBe("auth_users");
    expect(verticalEndUserSource(null)).toBe("auth_users");
  });
});

describe("effective vertical end-user capacity", () => {
  test("Dytrainer trial uses its 100-client evaluation capacity", () => {
    expect(effectiveVerticalEndUserLimit({
      vertical_slug: "dytrainer",
      billing_state: "trialing",
      end_users_limit: 15,
      trial_end_users_limit: 100,
    })).toBe(100);
  });

  test("mixed-version trials do not collapse to the 15-client entry tier", () => {
    expect(effectiveVerticalEndUserLimit({
      vertical_slug: "dytrain",
      billing_state: "trialing",
      end_users_limit: 15,
    })).toBe(100);
  });

  test("an active project uses the purchased plan capacity", () => {
    expect(effectiveVerticalEndUserLimit({
      vertical_slug: "dytrainer",
      billing_state: "active",
      end_users_limit: 50,
      trial_end_users_limit: 100,
    })).toBe(50);
  });
});

describe("capacity-acquiring mutations", () => {
  test("detects create, unarchive and trash restore", () => {
    expect(isClientCapacityMutation("dytrainer", "create-client", {})).toBe(true);
    expect(isClientCapacityMutation("dytrain", "archive-client", { archivado: false })).toBe(true);
    expect(isClientCapacityMutation("dytrainer", "restore-item", { tipo: "cliente" })).toBe(true);
  });

  test("does not block releases or unrelated restores", () => {
    expect(isClientCapacityMutation("dytrainer", "archive-client", { archivado: true })).toBe(false);
    expect(isClientCapacityMutation("dytrainer", "restore-item", { tipo: "rutina" })).toBe(false);
    expect(isClientCapacityMutation("another-vertical", "create-client", {})).toBe(false);
  });
});
