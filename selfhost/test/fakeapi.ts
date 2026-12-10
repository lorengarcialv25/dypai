/**
 * A fake paid API for test/credentials.sh: checks the auth it receives and
 * says only whether it matched (never echoes what it got). Lets the test prove
 * an endpoint really used the saved credential/secret without calling any real
 * (paid) service. Runs as the `fakeapi` service of the throwaway install.
 *
 *   POST /check          Authorization: Bearer <EXPECT_TOKEN>
 *   GET  /check-header   x-api-key: <EXPECT_SECRET>
 */
const EXPECT_TOKEN = process.env.EXPECT_TOKEN || "";
const EXPECT_SECRET = process.env.EXPECT_SECRET || "";
let calls = 0;

Bun.serve({
  port: 8099,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/calls") return Response.json({ calls });
    calls++;
    if (url.pathname === "/check") {
      const ok = !!EXPECT_TOKEN && req.headers.get("authorization") === `Bearer ${EXPECT_TOKEN}`;
      const body = await req.text();
      return Response.json({ ok, auth: req.headers.get("authorization") ? "present" : "missing", body_length: body.length }, { status: ok ? 200 : 401 });
    }
    if (url.pathname === "/check-header") {
      const ok = !!EXPECT_SECRET && req.headers.get("x-api-key") === EXPECT_SECRET;
      return Response.json({ ok, header: req.headers.get("x-api-key") ? "present" : "missing" }, { status: ok ? 200 : 401 });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  },
});
console.log("fakeapi on :8099");
