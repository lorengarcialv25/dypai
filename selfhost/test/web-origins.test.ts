// A web hosted elsewhere, allowed for one app (admin/lib/web-origins.ts) → the Caddyfile.
// Run: cd selfhost && bun test test/web-origins.test.ts
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeOrigin, OriginInputError } from "../admin/lib/web-origins";
import { renderCaddyfile } from "../admin/lib/caddyfile";

test("origins are cleaned to scheme + host (+ port)", () => {
  expect(normalizeOrigin("https://Mi-Tienda.com/")).toBe("https://mi-tienda.com");
  expect(normalizeOrigin("mitienda.vercel.app")).toBe("https://mitienda.vercel.app");
  expect(normalizeOrigin("https://web.example.com:8443")).toBe("https://web.example.com:8443");
  expect(normalizeOrigin("http://localhost:5173")).toBe("http://localhost:5173");
});

test("anything else is refused with a reason", () => {
  for (const bad of ["", "http://mitienda.com", "https://mitienda.com/app", "https://a.com?x=1", "https://user:pw@a.com", "ftp://a.com", "https://*.a.com", "https://nodot"]) {
    expect(() => normalizeOrigin(bad)).toThrow(OriginInputError);
  }
});

test("the Caddyfile keeps Allow-Credentials for the app's allowed outside web only", async () => {
  const root = mkdtempSync(join(tmpdir(), "caddy-"));
  const fake = (strings: TemplateStringsArray) => {
    const q = strings.join("?");
    if (q.includes("FROM selfhost_apps")) return Promise.resolve([
      { slug: "shop", domain: "shop.example.org", project_id: "00000000-0000-4000-8000-000000000001" },
      { slug: "blog", domain: "blog.example.org", project_id: "00000000-0000-4000-8000-000000000002" },
    ]);
    if (q.includes("FROM selfhost_web_origins")) return Promise.resolve([{ app: "shop", origin: "https://mitienda.vercel.app" }]);
    return Promise.resolve([]);
  };
  try {
    process.env.PUBLIC_SCHEME = "https";
    await renderCaddyfile(fake as any, root);
    const caddy = readFileSync(join(root, ".state/Caddyfile"), "utf8");
    const shop = caddy.slice(caddy.indexOf("api.shop.example.org"), caddy.indexOf("# app blog"));
    const blog = caddy.slice(caddy.indexOf("api.blog.example.org"));
    expect(shop).toContain("not header Origin https://shop.example.org");
    expect(shop).toContain("not header Origin https://mitienda.vercel.app");
    expect(blog).not.toContain("mitienda.vercel.app");
  } finally {
    delete process.env.PUBLIC_SCHEME;
    rmSync(root, { recursive: true, force: true });
  }
});
