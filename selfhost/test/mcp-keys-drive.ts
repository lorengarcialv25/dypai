/**
 * Drives the credential tools of selfhost/mcp/dypai-mcp.ts over stdio with
 * raw JSON-RPC (no LLM). Expects the box of test/credentials.sh (app `demo`
 * with credential `fake` and secret FAKE_KEY). EXPECT_HIDDEN: values that must
 * never appear in any tool answer.
 *
 *   DYPAI_URL=... DYPAI_TOKEN=... EXPECT_HIDDEN=a,b bun mcp-keys-drive.ts <runner> <dypai-mcp.ts>
 */
import { spawn } from "node:child_process";

const [runner, server] = process.argv.slice(2);
const hidden = (process.env.EXPECT_HIDDEN || "").split(",").filter(Boolean);
const child = spawn(runner, [server], { stdio: ["pipe", "pipe", "inherit"], env: process.env });
let buf = "";
const waiting = new Map<number, (m: any) => void>();
child.stdout.setEncoding("utf8");
child.stdout.on("data", (c: string) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    waiting.get(msg.id)?.(msg);
  }
});
let nextId = 1;
function rpc(method: string, params?: unknown): Promise<any> {
  const id = nextId++;
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  return new Promise((ok, fail) => {
    const t = setTimeout(() => fail(new Error(`timeout ${method}`)), 120_000);
    waiting.set(id, (m) => { clearTimeout(t); ok(m); });
  });
}
let n = 0;
function check(msg: string, cond: unknown) {
  if (!cond) { console.error(`FAIL ${msg}`); child.kill(); process.exit(1); }
  n++; console.log(`ok  ${msg}`);
}
async function call(name: string, args: Record<string, unknown>) {
  const m = await rpc("tools/call", { name, arguments: args });
  const text = m.result?.content?.[0]?.text ?? JSON.stringify(m.error ?? "");
  check(`${name}: answer reveals no stored value`, !hidden.some((h) => text.includes(h)));
  let data: any = text;
  try { data = JSON.parse(text); } catch {}
  return { isError: !!m.result?.isError, data, text };
}

const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mcp-keys-drive", version: "0" } });
check("instructions tell the AI to use plain words and how_to", /plain/.test(init.result?.instructions) && /how_to/.test(init.result?.instructions));
const names = (await rpc("tools/list")).result.tools.map((t: any) => t.name);
for (const t of ["list_credentials", "credential_types", "save_credential", "save_secret", "set_sign_in", "sign_in_status", "how_to"]) {
  check(`tool ${t} listed`, names.includes(t));
}

const list = await call("list_credentials", { app: "demo" });
check("list_credentials: fake + FAKE_KEY, names only", !list.isError
  && list.data.credentials.some((c: any) => c.name === "fake" && c.type === "http_request")
  && list.data.secrets.some((c: any) => c.name === "FAKE_KEY")
  && !/data_encrypted|gAAAA/.test(list.text));
const types = await call("credential_types", { app: "demo" });
check(`credential_types: ${types.data.length} kinds incl. openai`, types.data.some((t: any) => t.type === "openai"));
const stripe = await call("credential_types", { app: "demo", type: "stripe" });
check("credential_types stripe → field apiKey required + secret", stripe.data.fields?.some((f: any) => f.name === "apiKey" && f.required && f.secret));
const bad = await call("save_credential", { app: "demo", name: "s", type: "stripe", data: {} });
check("save_credential without the key → error naming apiKey", bad.isError && /apiKey/.test(bad.text));
const good = await call("save_credential", { app: "demo", name: "stripe", type: "stripe", data: { apiKey: "sk_test_fake" } });
check(`save_credential stripe → ${good.data.status}`, !good.isError && good.data.status === "created");
const sec = await call("save_secret", { app: "demo", name: "FAKE_KEY", value: "changed-by-the-mcp" });
check("save_secret replaces FAKE_KEY", !sec.isError && sec.data.status === "updated");
const st = await call("sign_in_status", { app: "demo" });
check("sign_in_status gives the google callback URL", /\/api\/v0\/auth\/callback\/google$/.test(st.data.callback_urls?.google));
const topics = await call("how_to", {});
check(`how_to topics: ${topics.data.topics?.join(", ")}`, ["apps", "edit_endpoint", "web", "connect_service", "undo", "why_failing", "stuck"].every((t) => topics.data.topics?.includes(t)));
const recipe = await call("how_to", { topic: "connect_service" });
check("how_to connect_service explains OpenRouter, Resend, Stripe and Google", ["openrouter.ai/keys", "resend.com", "stripe.com", "console.cloud.google.com"].every((s) => recipe.text.includes(s)));
const del = await call("delete_credential", { app: "demo", name: "stripe" });
check("delete_credential", !del.isError);

child.kill();
console.log(`MCP keys: ${n} checks`);
process.exit(0);
