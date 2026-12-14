import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { CLOUD_FILE_HOSTS, copyFiles, keyOf, moves, rewriteFolder, rewriteText } from "../admin/lib/cloud-urls";

const FILES = "https://files.mibox.es/public";
const PID = "00000000-0000-4000-8000-000000000001";
const list = moves([
  ...CLOUD_FILE_HOSTS.map((h) => ({ from: h, to: FILES })),
  { from: "tienda.dypai.app", to: "https://tienda.mibox.es" },
  { from: `${PID}.dypai.dev`, to: "https://api.tienda.mibox.es" },
]);

test("both file addresses, the API and the free web name", () => {
  expect(rewriteText(`https://static.dypai.es/${PID}/public/a b.pdf`, list)).toBe(`${FILES}/${PID}/public/a b.pdf`);
  expect(rewriteText(`http://static.dypai.app/${PID}/x.png?v=2`, list)).toBe(`${FILES}/${PID}/x.png?v=2`);
  expect(rewriteText(`url(https://${PID}.dypai.dev/api/v0/x)`, list)).toBe("url(https://api.tienda.mibox.es/api/v0/x)");
  expect(rewriteText("Entra en https://tienda.dypai.app.", list)).toBe("Entra en https://tienda.mibox.es.");
});

test("addresses built at run time", () => {
  expect(rewriteText("`https://static.dypai.es/${id}/media`", list)).toBe(`\`${FILES}/\${id}/media\``);
  expect(rewriteText('"https://static.dypai.es/"+p', list)).toBe(`"${FILES}/"+p`);
  expect(rewriteText("const B='https://static.dypai.es'", list)).toBe(`const B='${FILES}'`);
});

test("escaped once, twice and percent-encoded", () => {
  const inner = JSON.stringify({ u: "https://static.dypai.es/x/y.png" }).replace(/\//g, "\\/");
  expect(JSON.parse(rewriteText(inner, list)).u).toBe(`${FILES}/x/y.png`);
  const outer = JSON.stringify({ raw: inner });
  expect(JSON.parse(JSON.parse(rewriteText(outer, list)).raw).u).toBe(`${FILES}/x/y.png`);
  const proxied = `https://img.example/?url=${encodeURIComponent("https://static.dypai.es/x/y.png")}`;
  expect(new URL(rewriteText(proxied, list)).searchParams.get("url")).toBe(`${FILES}/x/y.png`);
});

test("other people's addresses stay; running it twice changes nothing more", () => {
  for (const u of ["https://static.dypai.es.evil.com/x", "https://mi-tienda.dypai.app/", "https://xstatic.dypai.es/a.png", "static.dypai.es"]) {
    expect(rewriteText(u, list)).toBe(u);
  }
  const once = rewriteText(`https://static.dypai.es/${PID}/a.png`, list);
  expect(rewriteText(once, list)).toBe(once);
  expect(moves([{ from: "files.mibox.es/public", to: FILES }])).toEqual([]);
});

test("keyOf: only addresses of files, without what surrounds them", () => {
  expect(keyOf("a/b%20c.JPG?v=1#x")).toBe("a/b c.JPG");
  expect(keyOf("a/b.png).")).toBe("a/b.png");
  expect(keyOf("a/b(1).png")).toBe("a/b(1).png");
  for (const bad of ["a/assets", "a/../b.png", "a//b.png", "%E0%A4%A.png", ""]) expect(keyOf(bad)).toBeNull();
});

test("rewriteFolder changes text files and drops their stale compressed copies", () => {
  const d = mkdtempSync(`${tmpdir()}/urls-`);
  mkdirSync(`${d}/assets`);
  writeFileSync(`${d}/assets/a.js`, 'x="https://static.dypai.es/"'); writeFileSync(`${d}/assets/a.js.gz`, "old");
  writeFileSync(`${d}/b.js`, "nothing"); writeFileSync(`${d}/b.js.gz`, "keep"); writeFileSync(`${d}/c.png`, "https://static.dypai.es/");
  expect(rewriteFolder(d, list)).toBe(1);
  expect(readFileSync(`${d}/assets/a.js`, "utf8")).toBe(`x="${FILES}/"`);
  expect(existsSync(`${d}/assets/a.js.gz`)).toBe(false);
  expect(existsSync(`${d}/b.js.gz`)).toBe(true);
  expect(readFileSync(`${d}/c.png`, "utf8")).toBe("https://static.dypai.es/");
});

test("copyFiles: copies what is lacking, retries, tells missing from failed", async () => {
  let flaky = 0, stubborn = 0;
  const srv = Bun.serve({ port: 0, fetch(req) {
    const p = decodeURIComponent(new URL(req.url).pathname);
    if (p === "/t/ok 1.png") return new Response("img", { headers: { "content-type": "image/png" } });
    if (p === "/t/flaky.png") return flaky++ ? new Response("late") : new Response("", { status: 503 });
    if (p === "/t/stubborn.png") return stubborn++ < 6 ? new Response("", { status: 503 }) : new Response("at last");
    if (p === "/t/down.png") return new Response("", { status: 503 });
    return new Response("", { status: 404 });
  } });
  const stored = new Map<string, string | null>([["t/here.png", null]]);
  const r = await copyFiles(["t/ok 1.png", "t/flaky.png", "t/stubborn.png", "t/down.png", "t/gone.png", "t/here.png"], `http://127.0.0.1:${srv.port}`, {
    exists: async (k) => stored.has(k), write: async (k, _b, type) => { stored.set(k, type); },
  }, undefined, 1);
  srv.stop(true);
  expect(r).toMatchObject({ copied: 3, already: 1, missing: 1, failed: ["t/down.png"], reason: "HTTP 503" });
  expect(stored.get("t/ok 1.png")).toBe("image/png");
});
