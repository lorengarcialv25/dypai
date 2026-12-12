// bun test selfhost/test/bundle-paths.test.ts
// Object storage allows a key that is both a file and a "folder"; a disk does
// not. A real cloud app (12-dic-2026) had `downloads/fr/certificado.pdf` and
// `downloads/fr/certificado.pdf/1-b41671b4.pdf`: its export failed with EISDIR.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { CLASHING_OBJECTS_DIR, downloadPrefix } from "../admin/commands/bundle.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A fake S3 bucket: lists keys in order (like S3, lexicographic) and serves their bytes. */
function fakeBucket(objects: Record<string, string>) {
  const keys = Object.keys(objects).sort();
  return {
    list: async ({ prefix }: { prefix: string }) => ({
      contents: keys.filter((k) => k.startsWith(prefix)).map((key) => ({ key, size: objects[key].length })),
      isTruncated: false,
    }),
    file: (key: string) => Object.assign(new Blob([objects[key]]), { stat: async () => ({ type: "application/pdf" }) }),
  };
}

async function download(objects: Record<string, string>) {
  const dest = mkdtempSync(`${tmpdir()}/bundle-paths-`);
  dirs.push(dest);
  const got = await downloadPrefix(fakeBucket(objects), "p/public/", dest, { withType: true });
  const bytes = (o: { rel: string; file?: string }) => readFileSync(`${dest}/${o.file ?? o.rel}`, "utf8");
  return { got, bytes };
}

describe("downloadPrefix with keys a disk cannot hold", () => {
  test("a file and a folder with the same name: both kept, with their keys", async () => {
    const { got, bytes } = await download({
      "p/public/downloads/fr/certificado.pdf": "small",
      "p/public/downloads/fr/certificado.pdf/1-b41671b4.pdf": "big pdf",
      "p/public/downloads/fr/guia.pdf": "guia",
    });
    expect(got.map((o) => o.rel)).toEqual([
      "downloads/fr/certificado.pdf",
      "downloads/fr/certificado.pdf/1-b41671b4.pdf",
      "downloads/fr/guia.pdf",
    ]);
    for (const o of got) expect(bytes(o)).toBe(
      { "downloads/fr/certificado.pdf": "small", "downloads/fr/certificado.pdf/1-b41671b4.pdf": "big pdf", "downloads/fr/guia.pdf": "guia" }[o.rel]!,
    );
    // Only the one that does not fit moves; the rest stay at their own path.
    expect(got.filter((o) => o.file).map((o) => o.rel)).toEqual(["downloads/fr/certificado.pdf/1-b41671b4.pdf"]);
    expect(got.find((o) => o.file)!.file!.startsWith(`${CLASHING_OBJECTS_DIR}/`)).toBe(true);
  });

  test("the folder listed first: the file goes aside", async () => {
    const { got, bytes } = await download({ "p/public/a/b": "inner", "p/public/a": "outer" });
    // "a" sorts before "a/b", so it is written first as a file and "a/b" moves; still both survive.
    expect(got).toHaveLength(2);
    for (const o of got) expect(bytes(o)).toBe(o.rel === "a" ? "outer" : "inner");
  });

  test("a key inside our own folder name never overwrites a moved file", async () => {
    const { got, bytes } = await download({
      "p/public/x.pdf": "1", "p/public/x.pdf/y.pdf": "2", [`p/public/${CLASHING_OBJECTS_DIR}/1`]: "3",
    });
    expect(got).toHaveLength(3);
    const seen = new Set(got.map((o) => o.file ?? o.rel));
    expect(seen.size).toBe(3);
    for (const o of got) expect(bytes(o)).toBe({ "x.pdf": "1", "x.pdf/y.pdf": "2", [`${CLASHING_OBJECTS_DIR}/1`]: "3" }[o.rel]!);
  });

  test("normal keys: no `file`, same layout as before", async () => {
    const { got } = await download({ "p/public/a/1.png": "x", "p/public/b.txt": "y" });
    expect(got.every((o) => !o.file)).toBe(true);
  });
});
