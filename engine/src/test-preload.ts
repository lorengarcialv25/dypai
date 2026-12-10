/**
 * Test preload (see bunfig.toml) — keeps unit tests off the network.
 *
 * The egress guard (core/net-guard.ts) resolves every hostname before a node
 * may connect to it. Tests use made-up hosts (`db.test`, `smtp.test.com`) and
 * mock the transport, so a real lookup would only add a network dependency and
 * NXDOMAIN failures. Names resolve to a fixed public documentation address
 * here; IP literals keep their real behaviour. Tests that exercise the guard
 * itself install their own `spyOn(dns, "lookup")` on top of this.
 */
import dns from "node:dns/promises";
import { isIP } from "node:net";

const realLookup = dns.lookup.bind(dns) as (...args: any[]) => Promise<any>;

// `bun test` sets NODE_ENV=test. Anywhere else this file does nothing, so
// importing it by mistake can never switch the DNS check off in a server.
if (process.env.NODE_ENV === "test") {
  (dns as any).lookup = async (hostname: string, options?: any) => {
    if (isIP(String(hostname))) return realLookup(hostname, options);
    const entry = { address: "93.184.216.34", family: 4 };
    return options && typeof options === "object" && options.all ? [entry] : entry;
  };
}
