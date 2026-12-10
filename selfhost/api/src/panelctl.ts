/**
 * `./dypai panel` and `./dypai token`, run inside the api container
 * (docker compose exec api bun src/panelctl.ts <cmd>):
 *
 *   init           first start: user `admin` + generated password; prints
 *                  PANEL_PASSWORD=<pw> once, nothing when it already exists
 *   show           PANEL_USER=<user>
 *   set-password   new password from stdin (empty = generate one); prints it
 *                  when generated; closes every open session
 *   token          the live admin token
 *   rotate-token   a new admin token (printed); the old one stops working
 */
import { adminToken, ensurePanelTables, generatePassword, initPanelUser, panelUser, rotateAdminToken, setPanelPassword } from "./panel/auth";
import { registry } from "./box";

async function stdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
}

const cmd = process.argv[2];
try {
  await ensurePanelTables();
  switch (cmd) {
    case "init": {
      const pw = await initPanelUser();
      if (pw) console.log(`PANEL_PASSWORD=${pw}`);
      break;
    }
    case "show":
      console.log(`PANEL_USER=${(await panelUser()) || ""}`);
      break;
    case "set-password": {
      let pw = await stdin();
      const generated = !pw;
      if (generated) pw = generatePassword();
      await setPanelPassword(pw, (await panelUser()) || "admin");
      if (generated) console.log(`PANEL_PASSWORD=${pw}`);
      break;
    }
    case "token":
      console.log(await adminToken());
      break;
    case "rotate-token":
      console.log(await rotateAdminToken());
      break;
    default:
      console.error("usage: panelctl.ts init|show|set-password|token|rotate-token");
      process.exitCode = 2;
  }
} catch (e: any) {
  console.error(`error: ${e?.message || e}`);
  process.exitCode = 1;
} finally {
  await registry.end({ timeout: 2 });
}
