/**
 * Drives selfhost/mcp/dypai-mcp.ts over stdio with raw JSON-RPC, like an AI
 * client would (no LLM). Expects the box of test/edit.sh (app `demo`).
 *
 *   DYPAI_URL=... DYPAI_TOKEN=... DYPAI_APPS_DIR=... bun mcp-drive.ts <runner> <dypai-mcp.ts>
 */
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [runner, server] = process.argv.slice(2);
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
    const t = setTimeout(() => fail(new Error(`timeout ${method}`)), 300_000);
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
let n = 0;
function check(msg: string, cond: unknown) {
  if (!cond) { console.error(`FAIL ${msg}`); child.kill(); process.exit(1); }
  n++; console.log(`ok  ${msg}`);
}

const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mcp-drive", version: "0" } });
check(`initialize → ${init.result?.serverInfo?.name}`, init.result?.capabilities?.tools && init.result?.serverInfo?.name === "dypai-box");
check("instructions name the server dypai-box", String(init.result?.instructions || "").startsWith("dypai-box:"));
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
const list = await rpc("tools/list");
const names = list.result.tools.map((t: any) => t.name).sort();
check(`tools/list → ${names.join(", ")}`, names.length === 29 && ["import_from_cloud", "add_domain", "check_domain", "list_domains", "remove_domain", "list_schedules", "set_schedules", "list_web_origins", "add_web_origin", "remove_web_origin"].every((n) => names.includes(n)));

const apps = await call("list_apps", {});
check("list_apps sees demo", !apps.isError && apps.data.some((a: any) => a.app === "demo"));
const pulled = await call("pull", { app: "demo" });
check(`pull → version ${pulled.data.version} in ${pulled.data.folder}`, !pulled.isError && pulled.data.version >= 4);
const again = await call("pull", { app: "demo" });
check("pull into a non-empty folder asks for overwrite", again.isError && /overwrite/.test(again.text));

const folder = pulled.data.folder;
const hello = join(folder, "dypai/endpoints/hello.yaml");
writeFileSync(hello, readFileSync(hello, "utf8").replace(/message: .*/, "message: Hola desde el MCP"));
const pushed = await call("push", { app: "demo", message: "from MCP" });
check(`push → version ${pushed.data.version}, updated ${pushed.data.endpoints?.updated} ${pushed.isError ? pushed.text : ""}`, !pushed.isError && pushed.data.endpoints.updated.includes("hello"));

const t = await call("test_endpoint", { app: "demo", endpoint: "hello", as: "public" });
check(`test_endpoint hello → ${t.data.status} ${JSON.stringify(t.data.response)}`, t.data.status === 200 && t.data.response.message === "Hola desde el MCP");
const t2 = await call("test_endpoint", { app: "demo", endpoint: "notes-list", as: "public" });
check(`test_endpoint jwt endpoint as public → ${t2.data.status}`, t2.data.status === 401);
const dbg = await call("test_endpoint", { app: "demo", endpoint: "items-list", debug: true });
check(`test_endpoint debug → ${dbg.data.status}`, !dbg.isError && dbg.data.status === 200);

const sel = await call("execute_sql", { app: "demo", query: "SELECT count(*)::int AS n FROM public.items" });
check(`execute_sql read → ${JSON.stringify(sel.data.rows)}`, sel.data.rows?.[0]?.n === 2);
const del = await call("execute_sql", { app: "demo", query: "DELETE FROM public.items WHERE id = 1" });
check("execute_sql write without confirm → refused, asks to confirm", del.isError && /confirm/.test(del.text));
const del2 = await call("execute_sql", { app: "demo", query: "DELETE FROM public.items WHERE id = 1", confirm: true });
check(`execute_sql write with confirm → affected ${del2.data.affected}`, !del2.isError && del2.data.affected === 1);
const sys = await call("execute_sql", { app: "demo", query: "DELETE FROM system.endpoints", confirm: true });
check("execute_sql on system schema → refused", sys.isError);

const v = await call("versions", { app: "demo" });
check(`versions → ${v.data.length}`, v.data.length === 5 && v.data[0].message === "from MCP");
const logs = await call("logs", { app: "demo", limit: 5 });
check("logs answers", !logs.isError && Array.isArray(logs.data.executions));
const mig = await call("migrate", { app: "demo" });
check("migrate → nothing pending", !mig.isError && mig.data.applied.length === 0);

child.kill();
console.log(`MCP: ${n} checks`);
process.exit(0);
