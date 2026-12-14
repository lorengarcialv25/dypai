/**
 * A fake DYPAI cloud for test/import.sh: the two HTTP pieces of «Llevarte tu
 * app» that a box and the exporter Job touch. Synthetic; never a real cloud.
 *
 *   PUT /upload/<UPLOAD_SIG>      what the exporter Job does with its presigned URL (R2)
 *   GET /app-moves/download       Core: Authorization: Bearer <TOKEN> → 302 to /r2/…
 *   GET /r2/<sig>                 the presigned R2 GET; refuses requests that carry
 *                                 an Authorization header (R2 does too)
 *   GET /files/templates/…        files the cloud shares between apps (static.dypai.es)
 *   POST /__expire                from now on the code is expired (404)
 *   GET  /__stats                 counters + every request path, for the checks
 *
 *   TOKEN=… UPLOAD_SIG=… bun fakecore.ts      (port 8787, file in /data)
 */
const TOKEN = process.env.TOKEN || "";
const UPLOAD_SIG = process.env.UPLOAD_SIG || "";
const FILE = "/data/bundle.dypai";
const stats = { uploads: 0, downloads: 0, r2_gets: 0, r2_with_auth: 0, bad_tokens: 0, paths: [] as string[] };
let expired = false;
let r2Sig = "";

Bun.serve({
  port: 8787,
  hostname: "0.0.0.0",
  idleTimeout: 120,
  async fetch(req) {
    const url = new URL(req.url);
    stats.paths.push(`${req.method} ${url.pathname}${url.search}`);
    if (req.method === "PUT" && url.pathname === `/upload/${UPLOAD_SIG}`) {
      await Bun.write(FILE, await req.arrayBuffer());
      stats.uploads++;
      return new Response("", { status: 200 });
    }
    if (req.method === "GET" && url.pathname === "/app-moves/download") {
      const auth = req.headers.get("authorization") || "";
      if (expired || auth !== `Bearer ${TOKEN}` || !(await Bun.file(FILE).exists())) {
        stats.bad_tokens++;
        return Response.json({ detail: "Código de mudanza no válido o caducado." }, { status: 404 });
      }
      stats.downloads++;
      r2Sig = crypto.randomUUID();
      return new Response(null, { status: 302, headers: { location: `http://fakecore:8787/r2/${r2Sig}?X-Amz-Signature=x` } });
    }
    if (req.method === "GET" && url.pathname.startsWith("/r2/")) {
      stats.r2_gets++;
      if (req.headers.get("authorization")) { stats.r2_with_auth++; return new Response("two auth mechanisms", { status: 400 }); }
      if (url.pathname !== `/r2/${r2Sig}`) return new Response("expired", { status: 403 });
      return new Response(Bun.file(FILE));
    }
    if (req.method === "GET" && url.pathname.startsWith("/files/")) {
      const name = decodeURIComponent(url.pathname.slice("/files/".length));
      if (["templates/pack/receta.png", "templates/pack/assets/icons/pesa.png"].includes(name)) {
        return new Response(`SHARED ${name}`, { headers: { "content-type": "image/png" } });
      }
    }
    if (url.pathname === "/__expire") { expired = true; return Response.json({ ok: true }); }
    if (url.pathname === "/__unexpire") { expired = false; return Response.json({ ok: true }); }
    if (url.pathname === "/__stats") return Response.json(stats);
    return new Response("not found", { status: 404 });
  },
});
console.log("fakecore on :8787");
