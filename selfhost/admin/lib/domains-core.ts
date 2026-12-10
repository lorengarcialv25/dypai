/**
 * Own domains of an app (mitienda.com, www.mitienda.com): what the person
 * typed → a clean host name, its www/no-www sibling, and what the PUBLIC DNS
 * says about it compared with this server's address.
 *
 * No dependencies beyond node:dns, so both images use it: the admin tool
 * (`./dypai doctor`, engine image) and the admin API (api/src/domains.ts).
 *
 * Public DNS: PUBLIC_DNS (default 1.1.1.1, 8.8.8.8, 9.9.9.9), never Docker's
 * resolver (it knows internal aliases). Tests point PUBLIC_DNS at a fake
 * server (test/fakedns.ts), so this file has no test-only switch.
 */
import dns from "node:dns/promises";

const env = (name: string, fallback = ""): string => (process.env[name] || "").trim() || fallback;

export class DomainInputError extends Error {}

/** Two-label public suffixes common among our users (mitienda.com.es is an apex). */
const SECOND_LEVEL = new Set([
  "com.es", "org.es", "nom.es", "gob.es", "edu.es", "co.uk", "org.uk", "me.uk", "com.mx", "org.mx", "com.ar",
  "com.br", "com.co", "com.pe", "com.ve", "com.ec", "com.uy", "com.py", "com.bo", "com.gt", "com.do", "com.pa",
  "co.cr", "com.au", "co.nz", "co.za", "com.tr", "co.jp", "com.pt", "co.in", "com.cn",
]);

/**
 * What the person typed («https://www.MiTienda.com/inicio», «mitienda.com.»,
 * «españa.com») → «www.mitienda.com», «mitienda.com», «xn--espaa-rta.com».
 * Messages are plain Spanish: the panel shows them as they are.
 */
export function normalizeDomain(input: unknown): string {
  let s = String(input ?? "").trim().toLowerCase();
  if (!s) throw new DomainInputError("Escribe tu dominio, por ejemplo mitienda.com.");
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, ""); // https://, http://
  s = s.replace(/^\/+/, "");
  s = s.split(/[/?#]/)[0];                      // path, query
  if (/\s/.test(s)) throw new DomainInputError("El dominio no lleva espacios. Escríbelo así: mitienda.com");
  if (s.includes("@")) throw new DomainInputError("Eso parece un correo. Escribe solo el dominio, por ejemplo mitienda.com.");
  s = s.replace(/:\d+$/, "").replace(/\.+$/, "");
  if (s.startsWith("*.")) throw new DomainInputError("Escribe el dominio sin asterisco, por ejemplo mitienda.com.");
  let host: string;
  try {
    host = new URL(`http://${s}`).hostname; // punycode for accents (españa.com)
  } catch {
    throw new DomainInputError(`«${String(input).trim().slice(0, 80)}» no parece un dominio. Escríbelo así: mitienda.com`);
  }
  if (/^[\d.]+$/.test(host) || host.includes(":") || host.startsWith("[")) {
    throw new DomainInputError("Eso es una dirección IP. Escribe el nombre de tu dominio, por ejemplo mitienda.com.");
  }
  const labels = host.split(".");
  if (labels.length < 2) throw new DomainInputError("Falta la terminación (.com, .es…). Escríbelo así: mitienda.com");
  if (host.length > 253 || labels.some((l) => !l || l.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(l))) {
    throw new DomainInputError(`«${host}» no es un dominio válido: solo letras, números, guiones y puntos.`);
  }
  const tld = labels[labels.length - 1];
  if (!/^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/.test(tld)) {
    throw new DomainInputError(`La terminación «.${tld}» no existe. Revisa cómo lo has escrito.`);
  }
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new DomainInputError("Ese nombre solo funciona dentro de un ordenador. Escribe el dominio que compraste.");
  }
  return host;
}

/** mitienda.com and mitienda.com.es are apex domains; tienda.mitienda.com is not. */
export function isApex(host: string): boolean {
  const labels = host.split(".");
  if (labels.length === 2) return true;
  return labels.length === 3 && SECOND_LEVEL.has(labels.slice(1).join("."));
}

/** The registered domain (what you bought) and the record name inside it: @, www, tienda. */
export function recordName(host: string): { zone: string; name: string } {
  const labels = host.split(".");
  const zoneLen = labels.length >= 3 && SECOND_LEVEL.has(labels.slice(-2).join(".")) ? 3 : 2;
  const zone = labels.slice(-zoneLen).join(".");
  const name = labels.slice(0, -zoneLen).join(".");
  return { zone, name: name || "@" };
}

/** www.mitienda.com ↔ mitienda.com; null for other subdomains (tienda.mitienda.com). */
export function wwwSibling(host: string): string | null {
  if (host.startsWith("www.")) {
    const apex = host.slice(4);
    return isApex(apex) ? apex : null;
  }
  return isApex(host) ? `www.${host}` : null;
}

// ─── Public DNS ──────────────────────────────────────────────────────────────

/** A new resolver per question: one Resolver keeps a cache, and «Comprobar» must ask afresh. */
function publicResolver(): dns.Resolver {
  const r = new dns.Resolver({ timeout: 4000, tries: 2 });
  r.setServers(env("PUBLIC_DNS", "1.1.1.1,8.8.8.8,9.9.9.9").split(",").map((s) => s.trim()).filter(Boolean));
  return r;
}

const NO_RECORD = ["ENOTFOUND", "ENODATA", "NXDOMAIN", "ENONAME", "NOTFOUND", "NODATA"];

export interface PublicRecords { a: string[]; aaaa: string[]; cname: string | null; unreachable: boolean }

/** A, AAAA and CNAME as the internet sees them; `unreachable` when no public resolver answered. */
export async function resolvePublic(host: string): Promise<PublicRecords> {
  const r = publicResolver();
  let answered = false;
  const ask = async <T>(fn: () => Promise<T>, empty: T): Promise<T> => {
    try { const v = await fn(); answered = true; return v; } catch (e: any) {
      if (NO_RECORD.includes(String(e?.code))) answered = true;
      return empty;
    }
  };
  const [a, aaaa, cnames] = await Promise.all([
    ask(() => r.resolve4(host), [] as string[]),
    ask(() => r.resolve6(host), [] as string[]),
    ask(() => r.resolveCname(host), [] as string[]),
  ]);
  return { a: [...new Set(a)].sort(), aaaa: [...new Set(aaaa)].sort(), cname: cnames[0] ? cnames[0].replace(/\.$/, "") : null, unreachable: !answered };
}

/** Where DYPAI cloud asked people to point their domain (Core: deploy_providers/r2_worker.py, vercel.py). */
const CLOUD_NAMES = ["edge.dypai.app", "custom.dypai.app", "cname.vercel-dns.com"];
const CLOUD_IPS = ["167.233.11.188", "76.76.21.21"];
export function isDypaiCloud(rec: Pick<PublicRecords, "a" | "cname">): boolean {
  const c = (rec.cname || "").toLowerCase();
  return CLOUD_NAMES.includes(c) || c.endsWith(".dypai.app") || c.endsWith(".vercel-dns.com") || rec.a.some((ip) => CLOUD_IPS.includes(ip));
}

export type DnsVerdict = "ok" | "waiting" | "elsewhere" | "mixed" | "no_answer";
export interface DnsCheck {
  host: string;
  verdict: DnsVerdict;
  now: PublicRecords;
  /** Records to delete in the domain's panel. */
  remove: { type: "A" | "AAAA" | "CNAME"; value: string }[];
  cloud: boolean;
  message: string;
}

/**
 * Does `host` point here? ok = every A record is this server (and any AAAA is
 * too: Let's Encrypt prefers IPv6, a stray AAAA makes the certificate fail).
 * `server` = this server's public IPv4 (and IPv6 when it has one).
 */
export function judge(host: string, now: PublicRecords, server: { v4: string; v6?: string }): DnsCheck {
  const cloud = isDypaiCloud(now);
  const remove: DnsCheck["remove"] = [];
  const foreignA = now.a.filter((ip) => ip !== server.v4);
  const foreignAAAA = now.aaaa.filter((ip) => !server.v6 || ip !== server.v6);
  const pointsHere = !!server.v4 && now.a.includes(server.v4);
  // Behind a CNAME the addresses are the target's: the record to delete is the CNAME itself.
  if (now.cname && !pointsHere) remove.push({ type: "CNAME", value: now.cname });
  else {
    for (const ip of foreignA) remove.push({ type: "A", value: ip });
    for (const ip of foreignAAAA) remove.push({ type: "AAAA", value: ip });
  }
  const where = now.cname ? now.cname : [...now.a, ...now.aaaa].join(", ");
  const base = { host, now, remove, cloud };
  if (now.unreachable) {
    return { ...base, verdict: "no_answer", message: "No hemos podido preguntar a Internet ahora mismo. Vuelve a pulsar «Comprobar» en un rato." };
  }
  if (!now.a.length && !now.aaaa.length) {
    return { ...base, verdict: "waiting", message: `${host} todavía no apunta a ningún sitio. Los cambios pueden tardar de 5 minutos a unas horas: vuelve a pulsar «Comprobar» luego.` };
  }
  if (pointsHere && !foreignA.length && !foreignAAAA.length) {
    return { ...base, verdict: "ok", message: `${host} ya apunta a tu servidor.` };
  }
  if (pointsHere) {
    return { ...base, verdict: "mixed", message: `${host} apunta a tu servidor, pero también a ${[...foreignA, ...foreignAAAA].join(", ")}. Borra ese registro viejo para que funcione siempre.` };
  }
  const label = cloud ? `la nube de DYPAI (${where})` : where;
  return { ...base, verdict: "elsewhere", message: `${host} todavía apunta a ${label}. Tiene que apuntar a ${server.v4 || "la IP de tu servidor"}. Si ya lo has cambiado, espera un poco: los cambios pueden tardar de 5 minutos a unas horas.` };
}

export async function checkHost(host: string, server: { v4: string; v6?: string }): Promise<DnsCheck> {
  return judge(host, await resolvePublic(host), server);
}

// ─── Which hosts to register ─────────────────────────────────────────────────

export interface PlannedHost { host: string; redirect_to: string | null }

/**
 * The hosts for what the person typed. mitienda.com → mitienda.com serves the
 * web and www.mitienda.com redirects to it (the one they typed is the main
 * one). `main: "www" | "apex"` picks the other way round; `www: false` only
 * registers the typed host. A subdomain (tienda.mitienda.com) goes alone.
 */
export function planHosts(typed: string, opts: { main?: string; www?: boolean } = {}): PlannedHost[] {
  const host = normalizeDomain(typed);
  const sibling = opts.www === false ? null : wwwSibling(host);
  if (!sibling) return [{ host, redirect_to: null }];
  const apex = host.startsWith("www.") ? sibling : host;
  const www = host.startsWith("www.") ? host : sibling;
  const main = opts.main === "www" ? www : opts.main === "apex" ? apex : host;
  const other = main === apex ? www : apex;
  return [{ host: main, redirect_to: null }, { host: other, redirect_to: main }];
}

/**
 * How a serving host goes into project_domains (the engine trusts those
 * origins for auth redirects): a bare host means https://host, so anything
 * else (http, a port: test boxes) is stored as the full origin.
 */
export function trustedDomainValue(host: string, publicUrl: (h: string) => string): string {
  const url = publicUrl(host);
  return url === `https://${host}` ? host : url;
}
