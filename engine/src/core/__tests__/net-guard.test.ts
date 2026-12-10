import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import dns from "node:dns/promises";
import { logger } from "../logger";
import {
  assertSafeHostName,
  assertSafeUrlTarget,
  assertSafeUrlTargetGuarded,
  isBlockedAddress,
  isBlockedHost,
  resolveSafeTcpTarget,
} from "../net-guard";
import { connectorFetch } from "../../workflow/connector-runtime";
import { fetchWebPageText } from "../../workflow/nodes/ai/web-search-backend";
import { createRedisConnection, redisConnectionOptions } from "../../workflow/nodes/redis/utils";
import { createExternalPostgresConnection } from "../../workflow/nodes/postgresql/utils";
import { createMySqlConnection } from "../../workflow/nodes/mysql/utils";
import { createMsSqlConnection } from "../../workflow/nodes/microsoft-sql/utils";
import { createMongoClient, mongoUriHosts } from "../../workflow/nodes/mongodb/utils";

const PUBLIC = [{ address: "93.184.216.34", family: 4 }];

let lookup: ReturnType<typeof spyOn>;
let warn: ReturnType<typeof spyOn>;
const savedEnv = { mode: process.env.EGRESS_GUARD_MODE, allow: process.env.EGRESS_GUARD_ALLOW_HOSTS };

beforeEach(() => {
  delete process.env.EGRESS_GUARD_MODE;
  delete process.env.EGRESS_GUARD_ALLOW_HOSTS;
  lookup = spyOn(dns, "lookup").mockResolvedValue(PUBLIC as any);
  warn = spyOn(logger, "warn").mockImplementation(() => {});
});

afterEach(() => {
  lookup.mockRestore();
  warn.mockRestore();
  if (savedEnv.mode === undefined) delete process.env.EGRESS_GUARD_MODE; else process.env.EGRESS_GUARD_MODE = savedEnv.mode;
  if (savedEnv.allow === undefined) delete process.env.EGRESS_GUARD_ALLOW_HOSTS;
  else process.env.EGRESS_GUARD_ALLOW_HOSTS = savedEnv.allow;
});

describe("net guard — addresses", () => {
  const blocked = [
    "10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.255", "192.168.0.1", "192.168.255.255",
    "100.64.0.1", "100.127.255.255", "169.254.169.254", "127.0.0.1", "127.255.255.254", "0.0.0.0",
    "224.0.0.1", "255.255.255.255", "198.18.0.1",
    "::1", "::", "fc00::1", "fd12:3456::1", "fe80::1", "fe80::1%eth0", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:7f00:1", "::ffff:a00:1", "::ffff:100.64.0.1",
    "::127.0.0.1", "64:ff9b::10.0.0.1", "64:ff9b::a00:1", "2002:a00:1::1", "[::1]", "[fc00::1]",
  ];
  for (const address of blocked) {
    it(`blocks ${address}`, () => {
      expect(isBlockedAddress(address)).toBe(true);
      expect(isBlockedHost(address)).toBe(true);
    });
  }

  const allowed = [
    "8.8.8.8", "93.184.216.34", "1.1.1.1", "172.15.255.255", "172.32.0.1", "100.63.255.255", "100.128.0.1",
    "169.253.0.1", "192.167.0.1", "11.0.0.1", "2606:4700:4700::1111", "2001:4860:4860::8888",
    "::ffff:8.8.8.8", "64:ff9b::808:808",
  ];
  for (const address of allowed) {
    it(`allows ${address}`, () => {
      expect(isBlockedAddress(address)).toBe(false);
      expect(isBlockedHost(address)).toBe(false);
    });
  }
});

describe("net guard — names", () => {
  const blocked = [
    "localhost", "LOCALHOST", "localhost.", "api.localhost",
    "redis-ha", "dypai-postgres-free-rw", "kubernetes", "postgres",
    "redis-ha.dypai.svc", "redis-ha.dypai.svc.cluster.local", "redis-ha.dypai.svc.cluster.local.",
    "x.cluster.local", "db.dypai.svc.k8s.example", "printer.local", "metadata.google.internal",
    "service.internal", "",
  ];
  for (const host of blocked) {
    it(`blocks ${JSON.stringify(host)}`, () => expect(isBlockedHost(host)).toBe(true));
  }

  for (const host of ["api.example.com", "db.acme.io", "cluster0.abcde.mongodb.net", "svc.example.com", "local.example.com", "my-svc.example.org"]) {
    it(`allows ${host}`, () => expect(isBlockedHost(host)).toBe(false));
  }
});

describe("net guard — resolution", () => {
  it("returns the vetted address so the caller can connect to exactly that", async () => {
    const target = await resolveSafeTcpTarget("db.example.com", "test");
    expect(target).toEqual({ hostname: "db.example.com", address: "93.184.216.34", family: 4 });
    expect(lookup).toHaveBeenCalledWith("db.example.com", { all: true, verbatim: true });
  });

  it("blocks a public name that resolves to an internal address", async () => {
    lookup.mockResolvedValue([{ address: "10.42.0.7", family: 4 }] as any);
    await expect(resolveSafeTcpTarget("innocent.example.com", "test")).rejects.toThrow("not allowed");
    await expect(assertSafeUrlTarget(new URL("https://innocent.example.com/x"))).rejects.toThrow("not allowed");
  });

  it("blocks a name when ANY of its addresses is internal", async () => {
    lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }, { address: "::ffff:10.0.0.9", family: 6 }] as any);
    await expect(resolveSafeTcpTarget("mixed.example.com", "test")).rejects.toThrow("not allowed");
  });

  it("does not ask DNS about a name it already refuses", async () => {
    await expect(resolveSafeTcpTarget("redis-ha", "test")).rejects.toThrow("not allowed");
    await expect(resolveSafeTcpTarget("redis-ha.dypai.svc.cluster.local", "test")).rejects.toThrow("not allowed");
    expect(lookup).not.toHaveBeenCalled();
  });

  it("fails closed when the name cannot be resolved", async () => {
    lookup.mockRejectedValue(new Error("ENOTFOUND"));
    await expect(resolveSafeTcpTarget("nope.example.com", "test")).rejects.toThrow("Could not safely resolve");
    lookup.mockResolvedValue([] as any);
    await expect(resolveSafeTcpTarget("empty.example.com", "test")).rejects.toThrow("Could not safely resolve");
  });

  it("rejects values that are not a bare hostname", async () => {
    for (const host of ["", "  ", "user@redis-ha", "example.com/path", "a b.example.com", "example.com?x", undefined, 42]) {
      await expect(resolveSafeTcpTarget(host as any, "test")).rejects.toThrow();
    }
  });

  it("the URL form handles bracketed IPv6 literals", async () => {
    await expect(assertSafeUrlTarget(new URL("http://[::1]:6379/"))).rejects.toThrow("not allowed");
    await expect(assertSafeUrlTarget(new URL("http://[::ffff:10.0.0.1]/"))).rejects.toThrow("not allowed");
    await expect(assertSafeUrlTarget(new URL("http://2130706433/"))).rejects.toThrow("not allowed");
    await expect(assertSafeUrlTarget(new URL("http://0x7f.0.0.1/"))).rejects.toThrow("not allowed");
  });
});

describe("net guard — switches and logging", () => {
  it("logs a block with the surface and the host", async () => {
    await expect(resolveSafeTcpTarget("redis-ha", "log-probe")).rejects.toThrow();
    // The project id is resolved asynchronously, so the line arrives a tick later
    // (and lines from earlier tests may still be arriving: match on the surface).
    let line: string | undefined;
    for (let attempt = 0; attempt < 50 && !line; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      line = warn.mock.calls.map((c: unknown[]) => String(c[0])).find((l: string) => l.includes("surface=log-probe"));
    }
    expect(line).toContain("[egress-guard] blocked");
    expect(line).toContain('host="redis-ha"');
    expect(line).toMatch(/project_id=\S+/);
  });

  it("shadow mode reports and lets the caller connect as before", async () => {
    process.env.EGRESS_GUARD_MODE = "shadow";
    expect(await resolveSafeTcpTarget("redis-ha", "redis")).toBeNull();
    await expect(assertSafeUrlTargetGuarded(new URL("http://redis-ha:6379/"), "connector")).resolves.toBeUndefined();
    expect(() => assertSafeHostName("redis-ha", "mongodb")).not.toThrow();
  });

  it("off mode skips the new call sites entirely", async () => {
    process.env.EGRESS_GUARD_MODE = "off";
    expect(await resolveSafeTcpTarget("redis-ha", "redis")).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
  });

  it("the checks that already existed are enforced whatever the mode", async () => {
    process.env.EGRESS_GUARD_MODE = "off";
    await expect(assertSafeUrlTarget(new URL("http://169.254.169.254/latest/meta-data"))).rejects.toThrow("not allowed");
  });

  it("EGRESS_GUARD_ALLOW_HOSTS exempts exact names only", async () => {
    process.env.EGRESS_GUARD_ALLOW_HOSTS = "partner.internal, other.example.com";
    expect(isBlockedHost("partner.internal")).toBe(false);
    expect(isBlockedHost("evil.partner.internal")).toBe(true);
    expect(isBlockedHost("redis-ha")).toBe(true);
  });
});

describe("net guard — every node that takes a host from a tenant", () => {
  const internalHosts = ["redis-ha", "dypai-postgres-free-rw.dypai.svc.cluster.local", "10.43.0.10", "127.0.0.1", "localhost"];

  for (const host of internalHosts) {
    it(`redis refuses ${host}`, async () => {
      await expect(createRedisConnection({ host, port: 6379 })).rejects.toThrow("not allowed");
    });
    it(`postgresql refuses ${host}`, async () => {
      await expect(createExternalPostgresConnection({ host, port: 5432, database: "d", username: "u", password: "p" }))
        .rejects.toThrow("not allowed");
    });
    it(`mysql refuses ${host}`, async () => {
      await expect(createMySqlConnection({ host, port: 3306, database: "d", username: "u", password: "p" }))
        .rejects.toThrow("not allowed");
    });
    it(`microsoft_sql refuses ${host}`, async () => {
      await expect(createMsSqlConnection({ host, database: "d", username: "u", password: "p" })).rejects.toThrow("not allowed");
    });
    it(`mongodb refuses ${host}`, async () => {
      await expect(createMongoClient({ host, database: "d" })).rejects.toThrow("not allowed");
    });
  }

  it("mongodb checks every host of a connection string, and the SRV seed name", async () => {
    await expect(createMongoClient({ connectionString: "mongodb://user:p%40ss@db.example.com:27017,redis-ha:27017/app?replicaSet=rs" }))
      .rejects.toThrow("not allowed");
    await expect(createMongoClient({ connectionString: "mongodb+srv://user:pass@mongo.dypai.svc.cluster.local/app" }))
      .rejects.toThrow("not allowed");
    await expect(createMongoClient({ connectionString: "mongodb://[::1]:27017/app" })).rejects.toThrow("not allowed");
    expect(mongoUriHosts("mongodb://u:p@a.example.com:1,b.example.com/db?x=1")).toEqual({ srv: false, hosts: ["a.example.com", "b.example.com"] });
    expect(mongoUriHosts("mongodb+srv://c.example.net/db")).toEqual({ srv: true, hosts: ["c.example.net"] });
    expect(mongoUriHosts("mongodb://[2001:db8::1]:27017/db")).toEqual({ srv: false, hosts: ["2001:db8::1"] });
  });

  it("a database name that resolves inside the cluster is refused before any connection", async () => {
    lookup.mockResolvedValue([{ address: "10.42.3.15", family: 4 }] as any);
    await expect(createRedisConnection({ host: "cache.attacker.example", port: 6379 })).rejects.toThrow("not allowed");
    await expect(createExternalPostgresConnection({ host: "db.attacker.example", port: 5432, database: "d", username: "u" }))
      .rejects.toThrow("not allowed");
  });

  it("redis connects to the vetted address and keeps the hostname for TLS", async () => {
    const target = await resolveSafeTcpTarget("cache.example.com", "redis");
    const options = redisConnectionOptions({ host: "cache.example.com", port: 6380, tls: "true", password: "p" }, target);
    expect(options.host).toBe("93.184.216.34");
    expect(options.port).toBe(6380);
    expect((options.tls as any)?.servername).toBe("cache.example.com");
    // Without TLS there is no server name to keep; with the guard off the host is used as given.
    expect(redisConnectionOptions({ host: "cache.example.com" }, target).tls).toBeUndefined();
    expect(redisConnectionOptions({ host: "cache.example.com", tls: true }, null)).toMatchObject({ host: "cache.example.com", tls: {} });
  });
});

describe("net guard — HTTP call sites that had no destination check", () => {
  let fetchSpy: ReturnType<typeof spyOn>;
  afterEach(() => fetchSpy?.mockRestore());

  it("web_fetch refuses internal URLs without sending a request", async () => {
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response("secret") as any);
    for (const url of [
      "http://redis-ha:6379/", "http://169.254.169.254/latest/meta-data/", "http://127.0.0.1:8080/admin",
      "http://dypai-core-api-svc/internal", "http://[::1]/", "http://service.dypai.svc.cluster.local/",
    ]) {
      await expect(fetchWebPageText(url)).rejects.toThrow("not allowed");
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("web_fetch refuses a public name that resolves inside", async () => {
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response("secret") as any);
    lookup.mockResolvedValue([{ address: "10.42.0.9", family: 4 }] as any);
    await expect(fetchWebPageText("https://looks-public.example.com/")).rejects.toThrow("not allowed");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("web_fetch checks every redirect hop", async () => {
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } }) as any,
    );
    await expect(fetchWebPageText("https://public.example.com/")).rejects.toThrow("not allowed");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("web_fetch still reads a public page and follows a public redirect", async () => {
    fetchSpy = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: "/final" } }) as any)
      .mockResolvedValueOnce(new Response("<p>Hello <b>world</b></p>", { headers: { "content-type": "text/html" } }) as any);
    expect(await fetchWebPageText("https://public.example.com/start")).toBe("Hello world");
    expect(String(fetchSpy.mock.calls[1]![0])).toBe("https://public.example.com/final");
  });

  it("web_fetch only speaks http and https, also after a redirect", async () => {
    await expect(fetchWebPageText("file:///etc/passwd")).rejects.toThrow("http/https");
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 302, headers: { location: "ftp://public.example.com/x" } }) as any,
    );
    await expect(fetchWebPageText("https://public.example.com/")).rejects.toThrow("http/https");
  });

  it("the connector runtime refuses a credential host that resolves inside", async () => {
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}") as any);
    lookup.mockResolvedValue([{ address: "10.42.0.9", family: 4 }] as any);
    await expect(connectorFetch("https://jira.attacker.example/rest/api/3/myself", { maxRetries: 0 })).rejects.toThrow("not allowed");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("the connector runtime refuses a redirect to an internal address", async () => {
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 302, headers: { location: "http://10.43.0.1/" } }) as any,
    );
    await expect(connectorFetch("https://api.vendor.example/v1/x", { maxRetries: 0 })).rejects.toThrow("not allowed");
  });

  it("the connector runtime still reaches a public API", async () => {
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response('{"ok":true}') as any);
    const res = await connectorFetch("https://api.vendor.example/v1/x", { maxRetries: 0 });
    expect(res.body).toEqual({ ok: true });
  });
});
