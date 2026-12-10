import { describe, it, expect } from "bun:test";
import { detectNeedsCf, extractReferencedSecrets } from "../javascript-code/cf-detect";

describe("detectNeedsCf — runtime selection (vm vs CF)", () => {
  it("static named import from an npm package → CF + specifier", () => {
    const d = detectNeedsCf(`import { z } from "zod";\nexport function main(data){ return z; }`);
    expect(d.needsCf).toBe(true);
    expect(d.specifiers).toContain("zod");
  });

  it("default import → CF + specifier", () => {
    const d = detectNeedsCf(`import Stripe from "stripe";\nexport function main(){ return 1; }`);
    expect(d.needsCf).toBe(true);
    expect(d.specifiers).toEqual(["stripe"]);
  });

  it("bare side-effect import → CF", () => {
    const d = detectNeedsCf(`import "polyfill";\nexport function main(){}`);
    expect(d.needsCf).toBe(true);
    expect(d.specifiers).toEqual(["polyfill"]);
  });

  it("dynamic import() → CF", () => {
    const d = detectNeedsCf(`export async function main(){ const m = await import("dayjs"); return m; }`);
    expect(d.needsCf).toBe(true);
    expect(d.specifiers).toContain("dayjs");
  });

  it("require() of a bare package → CF", () => {
    const d = detectNeedsCf(`const _ = require("lodash"); function main(d){ return d; }`);
    expect(d.needsCf).toBe(true);
    expect(d.specifiers).toContain("lodash");
  });

  it("scoped package keeps only @scope/name (drops subpath)", () => {
    const d = detectNeedsCf(`import x from "@aws-sdk/client-s3/dist/foo";\nexport function main(){}`);
    expect(d.specifiers).toEqual(["@aws-sdk/client-s3"]);
  });

  it("node: builtin import → CF but NOT installed (empty specifiers)", () => {
    const d = detectNeedsCf(`import { createHash } from "node:crypto";\nexport function main(){}`);
    expect(d.needsCf).toBe(true);
    expect(d.specifiers).toEqual([]);
    expect(d.reasons.join(" ")).toContain("node:");
  });

  it("ESM export with no imports → CF (vm can't run module syntax)", () => {
    const d = detectNeedsCf(`export async function main(ctx){ return ctx.input; }`);
    expect(d.needsCf).toBe(true);
    expect(d.specifiers).toEqual([]);
  });

  // ── vm cases (the common, unchanged path) ──
  it("plain code with no imports/exports → vm", () => {
    const d = detectNeedsCf(`function main(data, ctx){ return { x: data.a + 1, who: ctx.user }; }`);
    expect(d.needsCf).toBe(false);
    expect(d.specifiers).toEqual([]);
  });

  it("relative import is NOT treated as npm → vm", () => {
    const d = detectNeedsCf(`import x from "./helper";\nfunction main(d){ return d; }`);
    expect(d.needsCf).toBe(false); // export-less + relative → stays vm
    expect(d.specifiers).toEqual([]);
  });

  // ── helper detection (informative; the bridge must support these) ──
  it("detects ctx.db usage", () => {
    const d = detectNeedsCf(`import {z} from "zod";\nexport async function main(data, ctx){ return ctx.db.query("select 1"); }`);
    expect(d.usesHelpers).toContain("db");
  });

  it("detects destructured helper in main's 2nd param", () => {
    const d = detectNeedsCf(`import {z} from "zod";\nexport async function main(data, { dypai }){ return dypai.run("x", {}); }`);
    expect(d.usesHelpers).toContain("dypai");
  });

  // ── force escape hatch ──
  it("force vm overrides detection", () => {
    const d = detectNeedsCf(`import x from "stripe";`, { force: "vm" });
    expect(d.needsCf).toBe(false);
  });

  it("force cf overrides detection", () => {
    const d = detectNeedsCf(`function main(d){ return d; }`, { force: "cf" });
    expect(d.needsCf).toBe(true);
  });
});

describe("extractReferencedSecrets", () => {
  it("finds direct and bracket secret references", () => {
    expect(extractReferencedSecrets(`
      ctx.secrets.CLIENT_ID;
      secrets["CLIENT_SECRET"];
    `).sort()).toEqual(["CLIENT_ID", "CLIENT_SECRET"]);
  });

  it("finds secret references through a local alias", () => {
    expect(extractReferencedSecrets(`
      const sec = ctx.secrets || {};
      return [sec.CLIENT_ID, sec["REFRESH_TOKEN"]];
    `).sort()).toEqual(["CLIENT_ID", "REFRESH_TOKEN"]);
  });

  it("finds aliases declared after other variables in the same statement", () => {
    expect(extractReferencedSecrets(`
      const input = ctx.input || {}, dbx = ctx.db, httpx = ctx.http, sec = ctx.secrets || {};
      return [sec.CLIENT_ID, sec.CLIENT_SECRET, sec.REFRESH_TOKEN];
    `).sort()).toEqual(["CLIENT_ID", "CLIENT_SECRET", "REFRESH_TOKEN"]);
  });

  it("finds optional-chained secret references", () => {
    expect(extractReferencedSecrets(`
      const sec = ctx?.secrets || {};
      return [sec?.CLIENT_ID, sec?.["CLIENT_SECRET"], ctx.secrets?.REFRESH_TOKEN];
    `).sort()).toEqual(["CLIENT_ID", "CLIENT_SECRET", "REFRESH_TOKEN"]);
  });

  it("finds destructured secret references", () => {
    expect(extractReferencedSecrets(`
      const { CLIENT_ID, CLIENT_SECRET: clientSecret } = ctx.secrets || {};
    `).sort()).toEqual(["CLIENT_ID", "CLIENT_SECRET"]);
  });

  it("rejects dynamic secret keys instead of injecting every project secret", () => {
    expect(() => extractReferencedSecrets(`
      const sec = ctx.secrets || {};
      return sec[input.secretName];
    `)).toThrow(/Dynamic secret access/);
  });
});
