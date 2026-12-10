// Vite: `bun run dev` serves the panel on http://localhost:5173 and sends the
// API calls to a running box (DYPAI_PANEL_API, by default the one that
// `./dypai up` starts on this machine). `bun run build` writes dist/, which
// the api image serves at admin.<domain>/ (api/Dockerfile).
import { fileURLToPath, URL } from "node:url";
import { defineConfig, type ProxyOptions } from "vite";
import react from "@vitejs/plugin-react";

const target = process.env.DYPAI_PANEL_API || "http://admin.localhost";

// The box refuses writes whose Origin is not its own host (CSRF): present the
// proxied calls as coming from the box itself.
const proxy: ProxyOptions = { target, changeOrigin: true, headers: { origin: target } };

export default defineConfig({
  plugins: [react()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  server: { proxy: { "/panel/api": proxy, "/v1": proxy, "/dypai-mcp.ts": proxy } },
  build: {
    // No inline scripts or styles: the panel's CSP has no 'unsafe-inline'.
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    sourcemap: false,
  },
});
