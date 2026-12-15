/**
 * Drives the MCP tool import_from_cloud over stdio (no LLM), against the box of
 * test/import.sh and its fake DYPAI cloud (test/fakecore.ts).
 *
 *   DYPAI_URL=... DYPAI_TOKEN=... MOVE_CODE=... bun mcp-import-drive.ts <runner> <dypai-mcp.ts>
 */
import { spawn } from "node:child_process";

const [runner, server] = process.argv.slice(2);
const code = process.env.MOVE_CODE || "";
const env = { ...process.env };
delete env.MOVE_CODE; // the MCP server gets the code only through the tool call
const child = spawn(runner, [server], { stdio: ["pipe", "pipe", "inherit"], env });
let buf = "";
const waiting = new Map<number, (m: any) => void>();
const progress: any[] = [];
child.stdout.setEncoding("utf8");
child.stdout.on("data", (c: string) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.method === "notifications/progress") progress.push(msg.params);
    else waiting.get(msg.id)?.(msg);
  }
});
let nextId = 1;
function rpc(method: string, params?: unknown): Promise<any> {
  const id = nextId++;
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  return new Promise((ok, fail) => {
    const t = setTimeout(() => fail(new Error(`timeout ${method}`)), 600_000);
    waiting.set(id, (m) => { clearTimeout(t); ok(m); });
  });
}
let n = 0;
function check(msg: string, cond: unknown) {
  if (!cond) { console.error(`FAIL ${msg}`); child.kill(); process.exit(1); }
  n++; console.log(`ok  ${msg}`);
}
async function call(name: string, args: Record<string, unknown>, progressToken?: string) {
  const m = await rpc("tools/call", { name, arguments: args, ...(progressToken ? { _meta: { progressToken } } : {}) });
  const text = m.result?.content?.[0]?.text ?? "";
  let data: any = text;
  try { data = JSON.parse(text); } catch {}
  return { isError: !!m.result?.isError, data, text };
}

await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mcp-import-drive", version: "0" } });
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
const list = await rpc("tools/list");
check("tools/list has import_from_cloud", list.result.tools.some((t: any) => t.name === "import_from_cloud"));
const guide = await call("how_to", { topic: "move_from_cloud" });
check("how_to move_from_cloud explains the code and the final move", /Preparar mi app/.test(guide.text) && /NEW code/.test(guide.text));

const bad = await call("import_from_cloud", { code: "hola" });
check(`a non-code is refused: ${bad.text.slice(0, 60)}`, bad.isError && /not a DYPAI move code/.test(bad.text));

const r = await call("import_from_cloud", { code }, "p1");
check(`import_from_cloud → ${r.data.state} ${r.data.web || r.text.slice(0, 300)}`, !r.isError && r.data.state === "done" && r.data.app === "shop");
check(`progress notifications (${progress.length}), steps 1..5`, progress.length >= 5 && progress.every((p) => p.progressToken === "p1")
  && progress[0].progress === 1 && progress[progress.length - 1].progress >= 4 && progress.some((p) => /Downloading/.test(p.message)));
check("it was an update of the same app", r.data.log.some((l: string) => /App 'shop' updated/.test(l)));
const sch = await call("list_schedules", { app: "shop" });
check("list_schedules: the cron switched on here stays on after the update, the bot stays off",
  !sch.isError && sch.data.schedules.some((x: any) => x.endpoint === "tick" && x.active) && sch.data.bots.some((x: any) => x.endpoint === "bot-in" && !x.active));
check("the code never appears in what the AI sees", !JSON.stringify(r.data).includes(code.slice(11, 40)) && !progress.some((p) => p.message.includes(code.slice(11, 40))));

const exp = await fetch(`${process.env.FAKECORE_URL}/__expire`, { method: "POST" });
check("fake cloud: code expired", exp.ok);
const r2 = await call("import_from_cloud", { code });
check(`expired code → plain message: ${r2.text.split("\n")[0].slice(0, 120)}`, r2.isError && /expired/.test(r2.text) && /prepare the move again/.test(r2.text));

child.kill();
console.log(`MCP import: ${n} checks`);
process.exit(0);
