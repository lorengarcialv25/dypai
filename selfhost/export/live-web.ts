/**
 * The web of an app published before immutable releases lives in one folder
 * where every publish left its files behind: a real app had 54,000 files
 * (2.7 GB) for a web of 47 MB. The names carry a hash of their content
 * (`Clients-a1b2c3d4.js`), so an old one is simply never mentioned again: take
 * every file without a hash, then only the hashed ones that the files already
 * taken mention, until nothing new appears.
 */
import { existsSync, readFileSync } from "node:fs";

type Got = { rel: string; size: number; file?: string };
export type Download = (skip: (rel: string) => boolean) => Promise<Got[]>;

const HASHED = /^(?:.*\/)?assets\/(?:.*\/)?[^/]+[-.][A-Za-z0-9_-]{8,}\.[a-z0-9]+(?:\.map)?(?:\.gz|\.br)?$/;
const TEXT = /\.(m?js|cjs|html?|css|json|webmanifest|svg|txt|xml)$/i;
const NAME = /[A-Za-z0-9_.@~$%+-]+\.[a-z0-9]{2,12}/gi;
const base = (rel: string) => rel.slice(rel.lastIndexOf("/") + 1).replace(/\.(gz|br)$/, "");

export async function downloadLiveWeb(dist: string, download: Download, ignore: (rel: string) => boolean): Promise<{ got: Got[]; left: number }> {
  const taken = new Set<string>(), names = new Set<string>();
  let left = 0;
  const wave = async (want: (rel: string) => boolean) => {
    left = 0;
    const got = await download((rel) => {
      if (ignore(rel) || taken.has(rel)) return true;
      if (want(rel)) return false;
      left++;
      return true;
    });
    for (const o of got) {
      taken.add(o.rel);
      if (!TEXT.test(o.rel)) continue;
      for (const m of readFileSync(`${dist}/${o.file || o.rel}`, "utf8").matchAll(NAME)) {
        names.add(m[0]);
        try { names.add(decodeURIComponent(m[0])); } catch {}
      }
    }
    return got;
  };
  const all = await wave((rel) => !HASHED.test(rel));
  // Without a start page there is nothing to follow: take everything.
  if (!existsSync(`${dist}/index.html`)) return { got: [...all, ...(await wave(() => true))], left: 0 };
  for (;;) {
    const more = left ? await wave((rel) => names.has(base(rel))) : [];
    if (!more.length) return { got: all, left };
    all.push(...more);
  }
}
