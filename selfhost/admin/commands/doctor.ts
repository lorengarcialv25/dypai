/**
 * `./dypai doctor`: is every app reachable on its real domain?
 *
 * For each host Caddy serves (app, api.app, files host):
 *   DNS     A/AAAA records exist and include this server's public IP (--ip,
 *           found by ./dypai; skipped when unknown)
 *   HTTP    the host answers on port 80 through this server (and redirects to
 *           HTTPS on a real domain)
 *   HTTPS   a certificate is served for the name: issuer, days left, trusted?
 *
 * Runs inside the admin container; connects to the hosts' public addresses
 * like a visitor would (hairpin through the server's own IP).
 */
import postgres from "postgres";
import dns from "node:dns/promises";
import tls from "node:tls";

const env = (name: string, fallback = ""): string => (process.env[name] || "").trim() || fallback;

type Level = "ok" | "warn" | "fail" | "info";
let problems = 0;
const say = (level: Level, msg: string) => {
  if (level === "fail") problems++;
  console.log(`  ${{ ok: "ok  ", warn: "WARN", fail: "FAIL", info: "    " }[level]} ${msg}`);
};

async function resolveAll(host: string): Promise<string[]> {
  const out: string[] = [];
  for (const fn of [dns.resolve4, dns.resolve6]) {
    try { out.push(...(await fn(host))); } catch {}
  }
  return out;
}

function certInfo(host: string, port: number, connectTo = host): Promise<{ issuer: string; validTo: Date; trusted: boolean; error?: string }> {
  return new Promise((resolve) => {
    const socket = tls.connect({ host: connectTo, port, servername: host, rejectUnauthorized: false, timeout: 8000 }, () => {
      const cert = socket.getPeerCertificate();
      const issuer = String(cert?.issuer?.O || cert?.issuer?.CN || "?");
      resolve({ issuer, validTo: new Date(cert?.valid_to || 0), trusted: socket.authorized, error: socket.authorized ? undefined : String(socket.authorizationError || "") });
      socket.end();
    });
    socket.on("error", (e) => resolve({ issuer: "", validTo: new Date(0), trusted: false, error: e.message }));
    socket.on("timeout", () => { socket.destroy(); resolve({ issuer: "", validTo: new Date(0), trusted: false, error: "timeout" }); });
  });
}

async function hostsToCheck(): Promise<{ label: string; host: string }[]> {
  const db = postgres(`postgresql://postgres:${encodeURIComponent(env("POSTGRES_PASSWORD"))}@postgres:5432/dypai_registry`, { max: 1, onnotice: () => {} });
  try {
    const apps = await db`SELECT slug, domain FROM selfhost_apps ORDER BY slug`;
    const hosts = apps.flatMap((a: any) => [
      { label: `${a.slug} (web)`, host: a.domain },
      { label: `${a.slug} (api)`, host: `api.${a.domain}` },
    ]);
    if (env("STORAGE_MODE", "bundled") === "bundled") hosts.push({ label: "files", host: env("FILES_HOST") });
    return hosts;
  } finally {
    await db.end();
  }
}

export async function doctor(args: string[]) {
  const ipArg = args.indexOf("--ip");
  const publicIp = ipArg >= 0 ? (args[ipArg + 1] || "") : "";
  const base = env("BASE_DOMAIN", "localhost");
  const https = env("PUBLIC_SCHEME", "http") === "https";
  const httpPort = Number(env("HTTP_PORT", "80"));
  const httpsPort = Number(env("HTTPS_PORT", "443"));
  const internalCa = env("TLS_MODE") === "internal";

  const hosts = await hostsToCheck();
  if (!hosts.length) { console.log("No apps yet: nothing to check (./dypai new-app <name>)."); return; }
  if (base === "localhost") {
    console.log("Local mode (BASE_DOMAIN=localhost): no DNS or certificates to check.");
    console.log("To publish on the internet install on a server with a domain (README, «Instalación en un servidor»).");
  }

  // *.localhost names resolve to the container itself: talk to Caddy directly.
  const local = base === "localhost";
  for (const { label, host } of hosts) {
    console.log(`\n${label}: ${host}`);
    // DNS
    if (base !== "localhost" && !host.endsWith(".localhost")) {
      const addrs = await resolveAll(host);
      if (!addrs.length) say("fail", `DNS: no A/AAAA record. Create an A record ${host} → ${publicIp || "<this server's IP>"}`);
      else if (publicIp && !addrs.includes(publicIp)) say("fail", `DNS: points to ${addrs.join(", ")}, this server is ${publicIp}`);
      else say("ok", `DNS: ${addrs.join(", ")}${publicIp ? "" : " (this server's IP unknown: not compared)"}`);
    }
    // HTTP (port 80)
    try {
      const target = local ? `http://caddy:${httpPort}/` : `http://${host}${httpPort === 80 ? "" : `:${httpPort}`}/`;
      const res = await fetch(target, { redirect: "manual", signal: AbortSignal.timeout(8000), headers: local ? { host: `${host}:${httpPort}` } : {} });
      const loc = res.headers.get("location") || "";
      if (https && !(res.status >= 300 && res.status < 400 && loc.startsWith("https://"))) say("warn", `HTTP: ${res.status}, expected a redirect to HTTPS`);
      else say("ok", `HTTP: ${res.status}${loc ? ` → ${loc}` : ""}`);
    } catch (e: any) {
      say("fail", `HTTP: port ${httpPort} not reachable (${e?.cause?.code || e?.message || e}). Open ports 80 and 443 in the firewall.`);
    }
    // HTTPS certificate
    if (https) {
      const c = await certInfo(host, httpsPort, local ? "caddy" : host);
      if (c.error && !c.issuer) say("fail", `HTTPS: no certificate (${c.error}). Caddy gets it once DNS points here and ports 80/443 are open: ./dypai logs caddy`);
      else {
        const days = Math.floor((c.validTo.getTime() - Date.now()) / 86_400_000);
        const msg = `HTTPS: certificate by ${c.issuer}, ${days} day(s) left`;
        if (c.trusted) say(days < 10 ? "warn" : "ok", msg);
        else if (internalCa) say("ok", `${msg} (internal CA, TLS_MODE=internal: browsers will warn)`);
        else say("fail", `${msg}, NOT trusted (${c.error})`);
      }
    }
  }
  console.log(problems ? `\n${problems} problem(s) found.` : "\nAll good.");
  if (problems) process.exitCode = 1;
}
