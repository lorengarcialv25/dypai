/**
 * `compileFolder` in its own process, run by untrusted.ts as the app's
 * unprivileged uid: the flow compiler executes the app's `*.flow.ts`.
 *   bun compile-child.ts <folder> <out.json>   (stdin: credentials name → id JSON)
 */
import { writeFile } from "node:fs/promises";
import { compileFolder } from "./compile";

const [dir, out] = process.argv.slice(2);
const creds = JSON.parse((await new Response(Bun.stdin.stream()).text()) || "{}");
const result = await compileFolder(dir, creds);
await writeFile(out, JSON.stringify(result));
process.exit(0);
