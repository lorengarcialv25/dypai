import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import postgres from "postgres";
import { analyseUserSql, runUserSql } from "../sql-guard";
import { tokenizeSql } from "../sql-lexer";

// Only opt in against a DISPOSABLE test database. No project/production URL fallback.
const url = process.env.TEST_SQL_GUARD_DATABASE_URL;

describe.skipIf(!url)("sql guard against a real PostgreSQL", () => {
  let sql: ReturnType<typeof postgres>;
  beforeAll(() => { sql = postgres(url!, { max: 1, onnotice: () => {} }); });
  afterAll(async () => { if (sql) await sql.end(); });

  it("the simple protocol runs several statements; runUserSql does not", async () => {
    const simple = await sql.unsafe("SELECT 1 AS a; SELECT 2 AS b");
    expect(simple.length).toBe(2);
    // postgres.js queries are lazy thenables: await them, do not hand them to `expect().rejects`.
    let rejection: unknown;
    try { await runUserSql(sql, "SELECT 1 AS a; SELECT 2 AS b"); } catch (error) { rejection = error; }
    expect(String((rejection as Error)?.message)).toMatch(/multiple commands/);
    expect(await runUserSql(sql, "SELECT 1 AS a;")).toEqual([{ a: 1 }] as any);
    expect(await runUserSql(sql, "SELECT $1::int AS a", [7])).toEqual([{ a: 7 }] as any);
  });

  it("transactions still work one statement at a time", async () => {
    const rows = await sql.begin(async (tx) => {
      await runUserSql(tx, "CREATE TEMP TABLE guard_probe (a int) ON COMMIT DROP");
      await runUserSql(tx, "INSERT INTO guard_probe VALUES (1), (2)");
      return runUserSql(tx, "SELECT count(*)::int AS n FROM guard_probe");
    });
    expect(rows).toEqual([{ n: 2 }] as any);
  });

  // The guard is only as good as its reading of the text. For every literal
  // form, the value the server computes must be the value the lexer decoded.
  const literals = [
    "'plain'", "'it''s'", "'semi;colon -- not a comment /* nor this */'", "''",
    "E'a\\'b'", "E'tab\\there\\nnew'", "E'\\x41\\101\\u0042\\U00000043'", "E'back\\\\slash'", "e'lower'",
    "$$dollar 'quoted'$$", "$tag$ $$ inner $other$ $tag$", "$a1$x$a1$", "$_$y$_$",
    "U&'d\\0061t\\+000061'", "U&'d!0061t!+000061' UESCAPE '!'", "u&'\\00e9'",
    "N'national'",
    // In a plain string a backslash is just a character…
    "'\\'", "'a\\'", "'\\\\'", "'\\\\\\'", "'\\n\\;\\,'", "'C:\\dir\\'", "'\\'''", "'''\\'", "'\\''\\'", "'%\\_%'",
    // …in an escape string it takes the next character with it.
    "E'\\\\'", "E'\\''", "E'\\\\\\''", "E'''\\''", "E'a''b\\'c'", "E'\\' ; SELECT 2 --'", "E'\\r\\n'", "E'\\b\\f\\q\\x\\7'",
    "E'\\303\\251 \\xc3\\xa9 \\u00e9 \\U000000E9'", "E'\\uD83D\\uDE00 \\U0001F600'", "e'\\x4a\\112\\1123'",
    // A string continued across a newline keeps the rules of the string it continues.
    "'a'\n'b'", "'a'  \r\n\t 'b'\n'c'", "'a' -- note\n -- more\n 'b'", "E'a'\n'b\\'c'", "E'\\303'\n'\\251'", "'a'\n'b\\'",
    "U&'d\\0061'\n't\\0061'", "U&'d!0061ta' /* c */ UESCAPE -- c\n '!'", "U&'d!0061ta' UESCAPE $$!$$", "U&'d!0061ta' UESCAPE E'\\041'",
    "U&'d!!ta' UESCAPE '!'", "U&'\\D83D\\DE00'", "U&'\\005C'",
    "$$\\' ; SELECT 2 --$$", "$q$it's \\$q$",
  ];
  for (const literal of literals) {
    it(`reads the literal ${literal} as the server does`, async () => {
      const query = `SELECT ${literal}::text AS v`;
      const strings = tokenizeSql(query).filter((t) => t.t === "string");
      expect(strings.length).toBe(1);
      const [row] = await runUserSql<any[]>(sql, query);
      expect(strings[0]!.v).toBe(row.v);
    });
  }

  const identifiers = ['"Mixed Case"', '"with""quote"', '"semi;colon"', 'U&"d\\0061ta"', "U&\"d!0061ta\" UESCAPE '!'", '"pg_read_file"'];
  for (const identifier of identifiers) {
    it(`reads the identifier ${identifier} as the server does`, async () => {
      const query = `SELECT 1 AS ${identifier}`;
      const quoted = tokenizeSql(query).filter((t) => t.t === "qident");
      expect(quoted.length).toBe(1);
      const [row] = await runUserSql<any[]>(sql, query);
      expect(Object.keys(row)).toEqual([quoted[0]!.v]);
    });
  }

  it("comments are skipped exactly as the server skips them", async () => {
    const query = "SELECT /* a /* nested */ still */ 1 AS a -- ; SELECT 2\n , 2 AS b";
    expect(analyseUserSql(query, "tenant")).toEqual({ ok: true });
    expect(await runUserSql(sql, query)).toEqual([{ a: 1, b: 2 }] as any);
  });

  /** What the lexer sees: how many statements, and the string constants in order. */
  const guardView = (query: string): { statements: number; strings: string[] } | { error: string } => {
    try {
      let statements = 0;
      let open = false;
      const strings: string[] = [];
      for (const token of tokenizeSql(query)) {
        if (token.t === "op" && token.v === ";") { open = false; continue; }
        if (!open) { statements++; open = true; }
        if (token.t === "string") strings.push(token.v);
      }
      return { statements, strings };
    } catch (error) {
      return { error: String((error as Error).message) };
    }
  };

  /** What the server does with it over the simple protocol: one result set per statement. */
  const serverView = async (query: string, db = sql): Promise<{ statements: number; values: string[] } | { error: string }> => {
    try {
      const result: any = await db.unsafe(query).values();
      const sets: any[][][] = Array.isArray(result[0]?.[0]) ? result : [result];
      return { statements: sets.length, values: sets.flatMap((rows) => rows.flatMap((row) => row.map(String))) };
    } catch (error) {
      return { error: String((error as Error).message) };
    }
  };

  // Errors the server raises while READING the text (as opposed to parsing it).
  const SERVER_LEX_ERROR = /^(unterminated |zero-length delimited identifier|invalid Unicode|invalid byte sequence|unsafe use of|UESCAPE must be|Unicode escapes must be)/i;

  // Every query here is a SELECT of constants on purpose: what is under test is
  // WHERE the server ends each string, which decides how many statements it runs.
  const boundaries: Array<[string, string, number, string[]]> = [
    ["a plain string ending in a backslash ends there", "SELECT '\\' ; SELECT 'second' --'", 2, ["\\", "second"]],
    ["two backslashes in a plain string", "SELECT '\\\\' ; SELECT 'second' --'", 2, ["\\\\", "second"]],
    ["an E'' string swallows the quote after a backslash", "SELECT E'\\' ; SELECT ''second'' --'", 1, ["' ; SELECT 'second' --"]],
    ["an E'' string ending in an escaped backslash ends there", "SELECT E'\\\\' ; SELECT 'second' --'", 2, ["\\", "second"]],
    ["an E'' string: an escaped quote, then the real one", "SELECT E'\\'' ; SELECT 'second' --'", 2, ["'", "second"]],
    ["plain, then E''", "SELECT '\\', E'\\'' ; SELECT 'second' --'", 2, ["\\", "'", "second"]],
    ["E'', then plain", "SELECT E'\\'', '\\' ; SELECT 'second' --'", 2, ["'", "\\", "second"]],
    ["a continued plain string stays plain", "SELECT 'a'\n'\\' ; SELECT 'second' --'", 2, ["a\\", "second"]],
    ["a continued E'' string stays an E'' string", "SELECT E'a'\n'b\\'' || 'visible' || '' --'", 1, ["ab'", "visible", ""]],
    ["a continued E'' string, across a comment", "SELECT E'a' -- note\n 'b\\' ; SELECT ''second'' --'", 1, ["ab' ; SELECT 'second' --"]],
    ["a block comment does not continue a string", "SELECT 'a' /* c */ ; SELECT\n'b'", 2, ["a", "b"]],
    ["a dollar-quoted string ignores both", "SELECT $$\\' ; SELECT 2 --$$ ; SELECT 'second'", 2, ["\\' ; SELECT 2 --", "second"]],
    ["a comment hides a quote", "SELECT 'a' -- ' ; SELECT 'hidden'\n ; SELECT 'second'", 2, ["a", "second"]],
    ["a nested comment hides a statement", "SELECT 'a' /* ' /* ; */ SELECT 'hidden' ; */ ; SELECT 'second'", 2, ["a", "second"]],
  ];
  for (const [label, query, statements, strings] of boundaries) {
    it(`string boundaries: ${label}`, async () => {
      expect(guardView(query)).toEqual({ statements, strings });
      const server = await serverView(query);
      expect(server).toMatchObject({ statements });
      // `||` only concatenates, so the constants joined are the values joined.
      expect((server as { values: string[] }).values.join("")).toBe(strings.join(""));
      // …and the guard refuses a second statement from a tenant, wherever it hides.
      expect(analyseUserSql(query, "tenant").ok).toBe(statements === 1);
    });
  }

  const unreadable = [
    "SELECT '\\'' ; SELECT 'second'", "SELECT E'\\' ; SELECT 'second'", "SELECT E'abc\\", "SELECT U&'a\\'", "SELECT 'abc",
    "SELECT E'\\u12'", "SELECT E'\\uDE00'", "SELECT E'\\uD83Dx'", "SELECT E'\\0'", "SELECT E'\\400'", "SELECT E'\\351'", "SELECT E'\\303x\\251'",
    "SELECT U&'\\12'", "SELECT U&'\\0000'", "SELECT U&'\\DE00'", "SELECT U&'x' UESCAPE 'ab'", "SELECT U&'x' UESCAPE '+'",
    "SELECT U&'x' UESCAPE U&'!'", "SELECT U&'x' UESCAPE B'1'", 'SELECT 1 AS ""', 'SELECT 1 AS U&""', "SELECT 1 /* /* */", "SELECT $a$ x $b$",
  ];
  for (const query of unreadable) {
    it(`neither the lexer nor the server can read ${JSON.stringify(query)}`, async () => {
      expect(guardView(query)).toHaveProperty("error");
      expect(await serverView(query)).toHaveProperty("error");
    });
  }

  it("differential fuzz: quotes, backslashes, comments and dollar quotes read the same on both sides", async () => {
    // Deterministic: same seed, same cases. Raise the count locally to dig deeper.
    const cases = Number(process.env.TEST_SQL_GUARD_FUZZ_CASES ?? 4000);
    let seed = 20261130;
    const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
    const pieces = [
      "'", "'", "'", "''", "\\", "\\\\", "\\'", "E'", "e'", " ", "\n", "\r", "\t", "\v", "\f", "--", "/*", "*/", ";", "x", "||", ",",
      "$$", "$t$", "$", '"', '""', "U&'", 'U&"', "u&'", "\\0041", "\\+000041", "!0041", "UESCAPE", " uescape ", "'!'",
      "\\n", "\\x41", "\\101", "\\u0041", "\\u", "\\U0001F600", "\\uD83D\\uDE00", "\\uDE00", "\\303\\251", "\\351", "\\0",
      " AS ", "(", ")", "é", "'\n'", "' --c\n '", "'\n", ";SELECT ", ";SELECT '", "';SELECT ",
    ];
    const failures: string[] = [];
    let accepted = 0;
    let unreadableByBoth = 0;
    for (let k = 0; k < cases; k++) {
      let query = "SELECT ";
      const length = 1 + Math.floor(random() * 9);
      for (let j = 0; j < length; j++) query += pieces[Math.floor(random() * pieces.length)];
      const guard = guardView(query);
      const server = await serverView(query);
      if ("error" in server) {
        // A syntax error says nothing about lexing; a lexical error must be one here too.
        if (SERVER_LEX_ERROR.test(server.error)) {
          if ("error" in guard) unreadableByBoth++;
          else failures.push(`server: ${server.error}, but the lexer read ${JSON.stringify(query)}`);
        }
        continue;
      }
      accepted++;
      if ("error" in guard) failures.push(`the server ran it, the lexer refused (${guard.error}): ${JSON.stringify(query)}`);
      else if (guard.statements !== server.statements) failures.push(`statements ${guard.statements} != ${server.statements}: ${JSON.stringify(query)}`);
      else if (guard.strings.join("") !== server.values.join("")) failures.push(`values differ: ${JSON.stringify(query)}`);
    }
    expect(failures).toEqual([]);
    // The fuzz is only worth something if it reaches both outcomes.
    expect(accepted).toBeGreaterThan(cases / 50);
    expect(unreadableByBoth).toBeGreaterThan(cases / 50);
  }, 300_000);

  it("\\v in an E'' string depends on the server version (so the lexer refuses it)", async () => {
    expect(guardView("SELECT E'a\\vb'")).toHaveProperty("error");
    const [{ major }] = await sql.unsafe("SELECT current_setting('server_version_num')::int / 10000 AS major") as any;
    const server = await serverView("SELECT E'a\\vb'");
    expect(server).toEqual({ statements: 1, values: [major >= 17 ? "a\vb" : "avb"] });
  });

  it("N'…' is NCHAR plus a string: a statement that needs a string constant does not accept it", async () => {
    expect(tokenizeSql("DO N'BEGIN END'").map((t) => `${t.t}:${t.v}`)).toEqual(["word:do", "word:nchar", "string:BEGIN END"]);
    for (const query of ["DO N'BEGIN PERFORM 1; END'", "CREATE FUNCTION pg_temp.nf() RETURNS int LANGUAGE sql AS N'SELECT 1'"]) {
      expect(await serverView(query)).toMatchObject({ error: expect.stringMatching(/syntax error/) });
    }
  });

  // The lexer reads plain strings as standard_conforming_strings = on does. The
  // next two tests are WHY the guard rejects every way of changing that setting
  // or the client encoding: with either changed, the same text is different SQL.
  it("with standard_conforming_strings = off a routine's body is different SQL (so that SET clause is rejected)", async () => {
    // As the lexer reads it, 'a\'' || upper(' is ONE string (a backslash, then a doubled quote): upper is never called.
    const body = "SELECT 'a\\'' || upper('visible') || '' --'";
    const create = (set: string) => `CREATE OR REPLACE FUNCTION pg_temp.guard_scs() RETURNS text LANGUAGE sql ${set} AS $b$ ${body} $b$`;
    expect(guardView(body)).toEqual({ statements: 1, strings: ["a\\' || upper(", ") || ' --"] });

    const routine = create("SET standard_conforming_strings = off");
    expect(analyseUserSql(routine, "admin")).toMatchObject({ ok: false, rule: "set_parameter" });
    expect(analyseUserSql("ALTER FUNCTION pg_temp.guard_scs() SET standard_conforming_strings = off", "admin")).toMatchObject({ ok: false, rule: "set_parameter" });
    expect(analyseUserSql("SET standard_conforming_strings = off", "tenant")).toMatchObject({ ok: false, rule: "set_parameter" });
    expect(analyseUserSql("SELECT set_config('standard_conforming_strings', 'off', false)", "tenant")).toMatchObject({ ok: false, rule: "set_config" });

    await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL check_function_bodies = off");
      // Without the SET clause the server reads the body as the lexer does: it is not valid SQL and nothing runs.
      await tx.unsafe(create(""));
      let failure: unknown;
      try { await tx.savepoint((sp) => sp.unsafe("SELECT pg_temp.guard_scs() AS v")); } catch (error) { failure = error; }
      expect(String((failure as Error)?.message)).toMatch(/syntax error/);
      // With it, the body is parsed with backslash escapes and upper() is called.
      await tx.unsafe(routine);
      const [row] = await tx.unsafe("SELECT pg_temp.guard_scs() AS v");
      expect(row!.v).toBe("a'VISIBLE");
    });
  });

  it("in a multi-byte client encoding an E'' string ends early (so SET client_encoding is rejected)", async () => {
    // U+0081 is C2 81 in UTF-8. Read as SJIS, 81 5C (the backslash) is ONE character.
    // As the lexer (and a UTF-8 session) reads it, upper( is inside the E'' string.
    const query = "SELECT E'\u0081\\' || upper('visible') --' AS v";
    expect(guardView(query)).toEqual({ statements: 1, strings: ["\u0081' || upper(", ") --"] });
    for (const setting of ["SET client_encoding = 'SJIS'", "SET NAMES 'SJIS'", "SELECT set_config('client_encoding', 'SJIS', false)"]) {
      expect(analyseUserSql(setting, "tenant").ok).toBe(false);
    }

    const other = postgres(url!, { max: 1, onnotice: () => {} });
    try {
      expect(await serverView(query, other)).toMatchObject({ error: expect.stringMatching(/syntax error/) });
      await other.unsafe("SET client_encoding = 'SJIS'");
      const sjis = await serverView(query, other);
      expect((sjis as { values: string[] }).values.join("")).toContain("VISIBLE");
    } finally {
      await other.end();
    }
  });

  it("accepted statements parse on the server the way the guard read them", async () => {
    await sql.unsafe('CREATE TEMP TABLE ads (id int PRIMARY KEY, copy text, program text, role text, "do" text, data jsonb)');
    const accepted = [
      "SELECT 'copy this and do that; DO $$ x $$' AS note",
      'SELECT program, role, copy, "do" FROM ads WHERE role = $1',
      "UPDATE ads SET role = 'admin', program = $1 WHERE id = $2",
      "INSERT INTO ads (id, role) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET role = EXCLUDED.role",
      "SELECT trim(copy FROM 'x'), substring(copy FROM '^a') FROM ads",
      "SELECT CASE WHEN id > 0 THEN copy ELSE program END FROM ads",
      "SELECT set_config('app.user_id', $1, true)",
      "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 3) SELECT * FROM r",
    ];
    for (const query of accepted) {
      expect(analyseUserSql(query, "tenant")).toEqual({ ok: true });
      // Parse + describe only: nothing is executed.
      await sql.unsafe(query).describe();
    }
  });
});
