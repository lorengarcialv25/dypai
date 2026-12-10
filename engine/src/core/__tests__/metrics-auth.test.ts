import { describe, expect, it } from "bun:test";
import {
  isAllowedMetricsRequest,
  isInternalMetricsHost,
  normalizeRequestHost,
} from "../metrics-auth";

describe("metrics auth", () => {
  it("normalizes host headers with ports and IPv6 brackets", () => {
    expect(normalizeRequestHost("dypai-pool-engine-svc.default.svc.cluster.local:80"))
      .toBe("dypai-pool-engine-svc.default.svc.cluster.local");
    expect(normalizeRequestHost("[::1]:8000")).toBe("::1");
    expect(normalizeRequestHost("engine.dypai.dev, dypai-pool-engine-svc.default.svc.cluster.local"))
      .toBe("engine.dypai.dev");
  });

  it("allows the known in-cluster service host and localhost", () => {
    expect(isInternalMetricsHost("dypai-pool-engine-svc.default.svc.cluster.local")).toBe(true);
    expect(isInternalMetricsHost("127.0.0.1:8000")).toBe(true);
  });

  it("denies public hosts without a metrics token", () => {
    expect(isAllowedMetricsRequest({
      host: "engine.dypai.dev",
      configuredToken: "",
    })).toBe(false);
  });

  it("denies proxied public requests even if Host is spoofed internal", () => {
    expect(isAllowedMetricsRequest({
      host: "dypai-pool-engine-svc.default.svc.cluster.local",
      forwardedHost: "engine.dypai.dev",
      configuredToken: "",
    })).toBe(false);
  });

  it("allows public requests with the explicit metrics token", () => {
    expect(isAllowedMetricsRequest({
      host: "engine.dypai.dev",
      authorization: "Bearer secret-token",
      configuredToken: "secret-token",
    })).toBe(true);
    expect(isAllowedMetricsRequest({
      host: "engine.dypai.dev",
      metricsToken: "secret-token",
      configuredToken: "secret-token",
    })).toBe(true);
  });

  it("denies host-only access when a metrics token is configured", () => {
    expect(isAllowedMetricsRequest({
      host: "dypai-pool-engine-svc.default.svc.cluster.local",
      configuredToken: "secret-token",
    })).toBe(false);
    expect(isAllowedMetricsRequest({
      host: "dypai-pool-engine-svc.default.svc.cluster.local",
      forwardedHost: "engine.dypai.dev",
      configuredToken: "secret-token",
    })).toBe(false);
  });

  it("allows direct in-cluster host without token only when none is configured", () => {
    expect(isAllowedMetricsRequest({
      host: "dypai-pool-engine-svc.default.svc.cluster.local",
      configuredToken: "",
    })).toBe(true);
  });
});
