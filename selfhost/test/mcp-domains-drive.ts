/**
 * The own-domain tools of selfhost/mcp/dypai-mcp.ts over stdio (raw JSON-RPC,
 * no LLM): add_domain, check_domain, list_domains, remove_domain and the
 * how_to recipe. Expects the box of test/domains.sh (app `other`) and its fake
 * public DNS (RECORDS = the JSON file it answers from, SERVER_IP = PUBLIC_IP).
 *
 *   DYPAI_URL=... DYPAI_TOKEN=... RECORDS=... SERVER_IP=... bun mcp-domains-drive.ts <runner> <dypai-mcp.ts>
 */
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const [runner, server] = process.argv.slice(2);
const RECORDS = process.env.RECORDS!;
const IP = process.env.SERVER_IP!;
const otra = (r: any) => r.data.domains.filter((d: any) => d.host.endsWith("otra.test"));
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
async function call(name: string, args: Record<string, unknown>) {
  const m = await rpc("tools/call", { name, arguments: args });
  const text = m.result?.content?.[0]?.text ?? "";
  let data: any = text;
  try { data = JSON.parse(text); } catch {}
  return { isError: !!m.result?.isError, data, text };
}
let failed = 0, passed = 0;
function check(msg: string, cond: boolean) {
  if (cond) { passed++; console.log(`ok  ${msg}`); } else { failed++; console.log(`FAIL ${msg}`); }
}
function setDns(host: string, rec: { a?: string[]; cname?: string }) {
  const db = JSON.parse(readFileSync(RECORDS, "utf8"));
  db[host] = rec;
  writeFileSync(RECORDS, JSON.stringify(db));
  Bun.sleepSync?.(1500); // Docker Desktop's file sharing shows the change a moment later
}

await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
const tools = (await rpc("tools/list")).result.tools.map((t: any) => t.name);
check("tools/list has add_domain, check_domain, remove_domain, list_domains",
  ["add_domain", "check_domain", "remove_domain", "list_domains"].every((t) => tools.includes(t)));

const recipe = await call("how_to", { topic: "domain" });
check("how_to domain: asks where they bought it, per provider, MX warning",
  /Where did you buy your domain/.test(recipe.text) && /GoDaddy/.test(recipe.text) && /Cloudflare/.test(recipe.text) && /MX/.test(recipe.text));
const topics = await call("how_to", {});
check("how_to lists the domain topic", topics.data.topics.includes("domain"));

let r = await call("add_domain", { app: "other", domain: "otra tienda.test" });
check(`add_domain with a space → error in plain words (${r.text.slice(0, 60)})`, r.isError && /espacios/.test(r.text));

r = await call("add_domain", { app: "other", domain: "HTTPS://Otra.test/" });
check("add_domain cleans the input → otra.test + www.otra.test", !r.isError && r.data.main === "otra.test" && r.data.added.includes("www.otra.test"));
check("…pending, not live: the DNS does not point here yet", otra(r).length === 2 && otra(r).every((d: any) => d.status === "pending") && r.data.checks.every((c: any) => c.verdict === "waiting"));
const rec = r.data.domains.find((d: any) => d.host === "otra.test").record;
check(`…with the record to create (A @ ${IP})`, rec.type === "A" && rec.name === "@" && rec.value === IP);

setDns("otra.test", { a: [IP] });
setDns("www.otra.test", { cname: "otra.test" });
r = await call("check_domain", { app: "other" });
check("check_domain: both point here now → active", !r.isError && otra(r).every((d: any) => d.status === "active") && r.data.checks.every((c: any) => c.verdict === "ok"));
check("…a www CNAME to the domain counts as pointing here", r.data.checks.find((c: any) => c.host === "www.otra.test")?.verdict === "ok");

r = await call("list_domains", { app: "other" });
check("list_domains: otra.test active, www redirects to it",
  r.data.domains.find((d: any) => d.host === "otra.test")?.status === "active" && r.data.domains.find((d: any) => d.host === "www.otra.test")?.redirects_to === "otra.test");
const apps = await call("list_apps", {});
check("list_apps shows the app's own domain", JSON.stringify(apps.data).includes("otra.test"));

r = await call("remove_domain", { app: "other", domain: "www.otra.test" });
check("remove_domain (given the www) removes the pair", !r.isError && r.data.removed.length === 2);
r = await call("list_domains", { app: "other" });
check("…nothing left of otra.test", otra(r).length === 0);

child.stdin.end();
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
