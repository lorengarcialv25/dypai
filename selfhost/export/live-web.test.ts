import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { downloadLiveWeb } from "./live-web";

function fake(tree: Record<string, string>) {
  const dist = mkdtempSync(`${tmpdir()}/live-`);
  const download = async (skip: (rel: string) => boolean) => Object.entries(tree).filter(([rel]) => !skip(rel)).map(([rel, body]) => {
    mkdirSync(dirname(`${dist}/${rel}`), { recursive: true });
    writeFileSync(`${dist}/${rel}`, body);
    return { rel, size: body.length };
  });
  return { dist, download };
}
const ignore = (rel: string) => rel.startsWith("releases/");

test("takes today's web and leaves the files of earlier publishes", async () => {
  const { dist, download } = fake({
    "index.html": '<script src="/assets/index-AAAAAAAA.js"></script><link href="/assets/index-CCCCCCCC.css">',
    "assets/index-AAAAAAAA.js": 'import("./Clients-BBBB_-BB.js");const m=["assets/chart-DDDDDDDD.js"]',
    "assets/index-AAAAAAAA.js.gz": "gz",
    "assets/Clients-BBBB_-BB.js": 'new URL("engine-EEEEEEEE.wasm",import.meta.url)',
    "assets/chart-DDDDDDDD.js": "1",
    "assets/engine-EEEEEEEE.wasm": "w",
    "assets/index-CCCCCCCC.css": "a{background:url(/assets/foto%20uno-FFFFFFFF.png)}",
    "assets/foto uno-FFFFFFFF.png": "p",
    "assets/logo.png": "no hash: kept",
    "mediapipe/x.wasm": "w",
    "assets/index-00000000.js": 'import("./Clients-11111111.js")',
    "assets/Clients-11111111.js": "old",
    "releases/r/index.html": "ignored",
  });
  const r = await downloadLiveWeb(dist, download, ignore);
  expect(r.got.map((o) => o.rel).sort()).toEqual([
    "assets/Clients-BBBB_-BB.js", "assets/chart-DDDDDDDD.js", "assets/engine-EEEEEEEE.wasm", "assets/foto uno-FFFFFFFF.png",
    "assets/index-AAAAAAAA.js", "assets/index-AAAAAAAA.js.gz", "assets/index-CCCCCCCC.css", "assets/logo.png", "index.html", "mediapipe/x.wasm",
  ]);
  expect(r.left).toBe(2);
});

test("without index.html everything comes", async () => {
  const { dist, download } = fake({ "app/main.js": "x", "assets/old-00000000.js": "y" });
  expect((await downloadLiveWeb(dist, download, ignore)).got.length).toBe(2);
});
