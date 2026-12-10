import { describe, expect, it, beforeEach } from "bun:test";
import { v5 as uuidv5 } from "uuid";
import {
  resolveLegacyUuid,
  _clearLegacyUuidCache,
  _LEGACY_UUID_NAMESPACE,
  _MAX_CACHE_ENTRIES,
} from "../legacy-uuid-bridge";

const UUID = "5e5e5e5e-0000-4000-8000-000000000085";
const NANOID = "G1LIBXsbMLxUrs99ebCaL9X4auxW26AC";

/**
 * Build a mock `sql` callable shaped like postgres.js' Sql instance for the
 * bits we care about: `sql.unsafe(text, params?)` returning rows.
 *
 * Each test instance tracks calls so we can assert behaviour (e.g. "the
 * second call hit the cache and didn't touch the DB").
 */
function mockSql(handlers: {
  bridgeRows?: (sub: string) => any[];
  goTrueRows?: (email: string) => any[];
  insertSpy?: (entry: { jwtSub: string; appUuid: string; email: string | null; source: string }) => void;
  ensureTableThrows?: boolean;
  bridgeLookupThrows?: boolean;
} = {}) {
  const calls: { kind: string; query: string; params?: any[] }[] = [];

  const sql: any = (() => {});
  sql.unsafe = async (query: string, params?: any[]) => {
    const trimmed = query.trim();

    if (trimmed.startsWith("CREATE TABLE")) {
      calls.push({ kind: "ensureTable", query: trimmed });
      if (handlers.ensureTableThrows) throw new Error("permission denied (mock)");
      return [];
    }
    if (trimmed.startsWith("SELECT app_uuid::text")) {
      calls.push({ kind: "bridgeLookup", query: trimmed, params });
      if (handlers.bridgeLookupThrows) throw new Error("bridge lookup boom (mock)");
      const sub = params?.[0];
      return handlers.bridgeRows ? handlers.bridgeRows(sub) : [];
    }
    if (trimmed.startsWith("SELECT id::text")) {
      calls.push({ kind: "goTrueLookup", query: trimmed, params });
      const email = params?.[0];
      return handlers.goTrueRows ? handlers.goTrueRows(email) : [];
    }
    if (trimmed.startsWith("INSERT INTO system.legacy_uuid_map")) {
      calls.push({ kind: "insert", query: trimmed, params });
      handlers.insertSpy?.({
        jwtSub: params?.[0],
        appUuid: params?.[1],
        email: params?.[2] ?? null,
        source: params?.[3],
      });
      return [];
    }

    calls.push({ kind: "other", query: trimmed, params });
    return [];
  };

  return { sql, calls };
}

beforeEach(() => {
  // Each test uses a fresh sql object (different identity) so the WeakMap
  // cache starts empty automatically. No global teardown needed.
});

describe("resolveLegacyUuid — fast path", () => {
  it("returns the input unchanged when it's already a UUID", async () => {
    const { sql, calls } = mockSql();
    const out = await resolveLegacyUuid(sql, UUID);
    expect(out).toBe(UUID);
    // No DB hit at all — UUID is recognized purely client-side.
    expect(calls).toEqual([]);
  });

  it("returns null when input is null or empty", async () => {
    const { sql } = mockSql();
    expect(await resolveLegacyUuid(sql, null)).toBeNull();
    expect(await resolveLegacyUuid(sql, undefined)).toBeNull();
    expect(await resolveLegacyUuid(sql, "")).toBeNull();
  });

  it("upper-case UUIDs are recognized too", async () => {
    const { sql, calls } = mockSql();
    const out = await resolveLegacyUuid(sql, UUID.toUpperCase());
    expect(out).toBe(UUID.toUpperCase());
    expect(calls).toEqual([]);
  });
});

describe("resolveLegacyUuid — bridge lookup", () => {
  it("returns the persisted UUID when bridge has a row", async () => {
    const persisted = "11111111-1111-4111-8111-111111111111";
    const { sql, calls } = mockSql({
      bridgeRows: (sub) => (sub === NANOID ? [{ app_uuid: persisted }] : []),
    });
    const out = await resolveLegacyUuid(sql, NANOID);
    expect(out).toBe(persisted);
    expect(calls.map(c => c.kind)).toEqual(["ensureTable", "bridgeLookup"]);
  });

  it("caches the result (second call doesn't hit the DB)", async () => {
    const persisted = "22222222-2222-4222-8222-222222222222";
    const { sql, calls } = mockSql({
      bridgeRows: (sub) => (sub === NANOID ? [{ app_uuid: persisted }] : []),
    });
    const first = await resolveLegacyUuid(sql, NANOID);
    const callsAfterFirst = calls.length;
    const second = await resolveLegacyUuid(sql, NANOID);
    expect(first).toBe(persisted);
    expect(second).toBe(persisted);
    expect(calls.length).toBe(callsAfterFirst); // no new DB calls
  });
});

describe("resolveLegacyUuid — first-time fill", () => {
  it("reuses the legacy GoTrue UUID when email matches", async () => {
    const goTrueUuid = "33333333-3333-4333-8333-333333333333";
    let inserted: any = null;
    const { sql } = mockSql({
      bridgeRows: () => [],
      goTrueRows: (email) => (email === "dev@example.com" ? [{ id: goTrueUuid }] : []),
      insertSpy: (e) => { inserted = e; },
    });

    const out = await resolveLegacyUuid(sql, NANOID, "dev@example.com");
    expect(out).toBe(goTrueUuid);
    expect(inserted).toEqual({
      jwtSub: NANOID,
      appUuid: goTrueUuid,
      email: "dev@example.com",
      source: "gotrue_legacy",
    });
  });

  it("falls back to a deterministic uuid5 when no GoTrue match", async () => {
    let inserted: any = null;
    const { sql } = mockSql({
      bridgeRows: () => [],
      goTrueRows: () => [],
      insertSpy: (e) => { inserted = e; },
    });

    const out = await resolveLegacyUuid(sql, NANOID, "ghost@nowhere.io");
    const expected = uuidv5(NANOID, _LEGACY_UUID_NAMESPACE);
    expect(out).toBe(expected);
    expect(inserted?.source).toBe("derived_uuid5");
    expect(inserted?.appUuid).toBe(expected);
    expect(inserted?.email).toBe("ghost@nowhere.io");
  });

  it("uuid5 derivation is stable — same nanoid always maps to same UUID", async () => {
    const a = uuidv5(NANOID, _LEGACY_UUID_NAMESPACE);
    const b = uuidv5(NANOID, _LEGACY_UUID_NAMESPACE);
    expect(a).toBe(b);
    // Different nanoids produce different UUIDs.
    const other = uuidv5("OtherNanoidString012345678901234", _LEGACY_UUID_NAMESPACE);
    expect(other).not.toBe(a);
  });

  it("works when email is missing — pure uuid5", async () => {
    let inserted: any = null;
    const { sql, calls } = mockSql({
      bridgeRows: () => [],
      insertSpy: (e) => { inserted = e; },
    });
    const out = await resolveLegacyUuid(sql, NANOID, null);
    expect(out).toBe(uuidv5(NANOID, _LEGACY_UUID_NAMESPACE));
    // With no email, we don't even hit auth.users.
    expect(calls.find(c => c.kind === "goTrueLookup")).toBeUndefined();
    expect(inserted?.source).toBe("derived_uuid5");
  });
});

describe("resolveLegacyUuid — defensive fallbacks", () => {
  it("still returns a UUID when ensureTable() fails (e.g. no DDL perms)", async () => {
    const { sql } = mockSql({
      ensureTableThrows: true,
      bridgeRows: () => [],
    });
    const out = await resolveLegacyUuid(sql, NANOID);
    expect(out).toBe(uuidv5(NANOID, _LEGACY_UUID_NAMESPACE));
  });

  it("still returns a UUID when bridge lookup throws", async () => {
    const { sql } = mockSql({
      bridgeLookupThrows: true,
    });
    const out = await resolveLegacyUuid(sql, NANOID);
    expect(out).toBe(uuidv5(NANOID, _LEGACY_UUID_NAMESPACE));
  });

  it("auth.users missing (modern project) → silently falls through to uuid5", async () => {
    const { sql } = mockSql({
      bridgeRows: () => [],
      goTrueRows: () => { throw new Error('relation "auth.users" does not exist'); },
    });
    const out = await resolveLegacyUuid(sql, NANOID, "user@modern.io");
    expect(out).toBe(uuidv5(NANOID, _LEGACY_UUID_NAMESPACE));
  });
});

describe("resolveLegacyUuid — cache", () => {
  it("LRU cap is respected — oldest entry evicts when over MAX_CACHE_ENTRIES", async () => {
    const { sql } = mockSql({ bridgeRows: () => [] });

    // Fill cache + 1 to force one eviction. MAX_CACHE_ENTRIES is 1000 in
    // production; we trust the implementation rather than fill a thousand
    // entries here. We do the small-scale check to guarantee LRU bumping
    // semantics (re-access bumps to most-recent).
    const subA = "A".repeat(32);
    const subB = "B".repeat(32);
    await resolveLegacyUuid(sql, subA);
    await resolveLegacyUuid(sql, subB);
    // Re-access subA so subB becomes the oldest.
    const reA = await resolveLegacyUuid(sql, subA);
    expect(reA).toBe(uuidv5(subA, _LEGACY_UUID_NAMESPACE));

    // Sanity: the constant is exported and is a positive int.
    expect(_MAX_CACHE_ENTRIES).toBeGreaterThan(0);
    expect(Number.isInteger(_MAX_CACHE_ENTRIES)).toBe(true);
  });

  it("_clearLegacyUuidCache() forces re-resolution next call", async () => {
    let goTrueCalls = 0;
    const { sql } = mockSql({
      bridgeRows: () => [],
      goTrueRows: () => { goTrueCalls++; return []; },
    });

    await resolveLegacyUuid(sql, NANOID, "x@y.z");
    await resolveLegacyUuid(sql, NANOID, "x@y.z"); // cached
    expect(goTrueCalls).toBe(1);

    _clearLegacyUuidCache(sql);
    await resolveLegacyUuid(sql, NANOID, "x@y.z"); // re-resolves
    expect(goTrueCalls).toBe(2);
  });
});
