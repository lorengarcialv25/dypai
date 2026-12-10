/**
 * Tests for middleware/project.ts — Layer 2 ENVIRONMENTS_PLAN.md.
 *
 * Focus: subdomain parsing for the `dev-` preview prefix. The middleware
 * itself wires this into AsyncLocalStorage which is harder to test in
 * isolation, but the parsing primitives are pure and exhaustively covered
 * here.
 */

import { describe, it, expect } from "bun:test";
import { stripDevPrefix, parseProjectFromHost } from "../project";

describe("stripDevPrefix", () => {
  it("strips the dev- prefix and flips draftMode on", () => {
    expect(stripDevPrefix("dev-abc-123")).toEqual({
      projectId: "abc-123",
      draftMode: true,
    });
  });

  it("leaves the label intact when no prefix", () => {
    expect(stripDevPrefix("abc-123")).toEqual({
      projectId: "abc-123",
      draftMode: false,
    });
  });

  it("matches the prefix case-insensitively (DNS labels are case-insensitive)", () => {
    expect(stripDevPrefix("DEV-abc-123")).toEqual({
      projectId: "abc-123",
      draftMode: true,
    });
  });

  it("does not strip a label that merely contains 'dev-' later", () => {
    expect(stripDevPrefix("my-dev-project")).toEqual({
      projectId: "my-dev-project",
      draftMode: false,
    });
  });

  it("works on a real UUID-style project id (most common case in production)", () => {
    const uuid = "11111111-2222-3333-4444-555555555555";
    expect(stripDevPrefix(`dev-${uuid}`)).toEqual({
      projectId: uuid,
      draftMode: true,
    });
  });
});

describe("parseProjectFromHost", () => {
  it("parses production engine subdomain", () => {
    expect(parseProjectFromHost("abc-123.dypai.dev")).toEqual({
      projectId: "abc-123",
      draftMode: false,
    });
  });

  it("parses preview engine subdomain (dev- prefix)", () => {
    expect(parseProjectFromHost("dev-abc-123.dypai.dev")).toEqual({
      projectId: "abc-123",
      draftMode: true,
    });
  });

  it("ignores port suffixes", () => {
    expect(parseProjectFromHost("dev-abc-123.dypai.dev:443")).toEqual({
      projectId: "abc-123",
      draftMode: true,
    });
  });

  it("supports the localhost dev shortcut without a TLD", () => {
    expect(parseProjectFromHost("abc-123.localhost:8000")).toEqual({
      projectId: "abc-123",
      draftMode: false,
    });
    expect(parseProjectFromHost("dev-abc-123.localhost")).toEqual({
      projectId: "abc-123",
      draftMode: true,
    });
  });

  it("returns null when no project subdomain is present", () => {
    expect(parseProjectFromHost("dypai.dev")).toBeNull();
    expect(parseProjectFromHost("localhost:8000")).toBeNull();
  });
});
