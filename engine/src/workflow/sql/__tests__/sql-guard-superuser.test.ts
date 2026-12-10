import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { logger } from "../../../core/logger";
import {
  analyseUserSql,
  assertSafeRawSql,
  assertUserSqlAllowed,
  runUserSql,
  SqlGuardError,
  sqlGuardMode,
  tenantSqlIsSingleStatement,
} from "../sql-guard";
import { tokenizeSql } from "../sql-lexer";

/**
 * Everything here must be rejected in BOTH profiles: none of it is ordinary
 * DDL, all of it is something only a superuser connection can do.
 */
const REJECTED: Array<[string, string]> = [
  // ── the statements seen in the incident ──
  ["extension install", "CREATE EXTENSION IF NOT EXISTS dblink;"],
  ["COPY to a program", "COPY (SELECT 1) TO PROGRAM 'id > /tmp/x'"],
  ["DO block running COPY through EXECUTE", "DO $d$ BEGIN EXECUTE 'COPY (SELECT 2) TO PROGRAM ''id'''; END $d$"],
  ["DO block with a nested dollar quote", "DO $dd$ BEGIN EXECUTE $q$COPY (SELECT 1) TO PROGRAM 'touch /tmp/p'$q$; END $dd$"],

  // ── COPY ──
  ["COPY from a program", "COPY t FROM PROGRAM 'cat /etc/passwd'"],
  ["COPY from a server file", "COPY t FROM '/etc/passwd'"],
  ["COPY to a server file", "COPY t TO '/tmp/out.csv' WITH (FORMAT csv)"],
  ["COPY with a column list", "COPY public.t (a, b) FROM '/etc/passwd'"],
  ["COPY with a quoted table", 'COPY "T" FROM \'/etc/passwd\''],
  ["COPY of a query to a file", "COPY (SELECT * FROM users) TO '/tmp/u'"],
  ["COPY, old BINARY syntax", "COPY BINARY t TO '/tmp/u'"],
  ["COPY with a dollar-quoted file name", "COPY t FROM $f$/etc/passwd$f$"],
  ["COPY with an escape-string file name", "COPY t FROM E'/etc/passwd'"],
  ["COPY in mixed case", "cOpY t tO pRoGrAm 'id'"],
  ["COPY with comments between every word", "COPY/**/t/* x */TO/**/PROGRAM/**/'id'"],
  ["COPY with line comments between words", "COPY t -- harmless\n TO -- really\n PROGRAM 'id'"],
  ["COPY after a nested block comment", "/* a /* b */ c */ COPY t TO PROGRAM 'id'"],
  ["COPY hidden behind a string that ends early", "SELECT 'a'; COPY t TO PROGRAM 'id'"],
  ["COPY after an E'' string with an escaped quote", "SELECT E'\\''; COPY t TO PROGRAM 'id'"],
  ["COPY after a dollar-quoted string", "SELECT $x$ ' $x$; COPY t TO PROGRAM 'id'"],
  ["COPY after an identifier containing a quote", 'SELECT 1 AS "a\'b"; COPY t TO PROGRAM \'id\''],
  ["an unreadable COPY at a statement start", "COPY t (a) WHERE true"],

  // ── DO ──
  ["DO with the default tag", "DO $$ BEGIN PERFORM 1; END $$"],
  ["DO with a plain string", "DO 'BEGIN PERFORM 1; END'"],
  ["DO with an explicit language", "DO LANGUAGE plpgsql $$ BEGIN PERFORM 1; END $$"],
  ["DO in lower case with a comment", "do /* x */ $$ begin end $$"],
  ["DO chained after a CTE query", "WITH x AS (SELECT 1) SELECT * FROM x; DO $$ BEGIN END $$"],
  ["DO with an escape string", "DO E'BEGIN PERFORM 1; END'"],
  ["DO with a Unicode-escaped string", "DO U&'BEGIN PERFORM 1; END'"],

  // ── extensions, languages ──
  ["CREATE EXTENSION", "CREATE EXTENSION file_fdw"],
  ["ALTER EXTENSION", "ALTER EXTENSION dblink UPDATE"],
  ["DROP EXTENSION", "DROP EXTENSION IF EXISTS pgcrypto"],
  ["CREATE LANGUAGE", "CREATE LANGUAGE plpython3u"],
  ["CREATE TRUSTED LANGUAGE", "CREATE OR REPLACE TRUSTED PROCEDURAL LANGUAGE plperl"],

  // ── functions ──
  ["function in an untrusted language", "CREATE FUNCTION f() RETURNS text LANGUAGE plpython3u AS $$ import os $$"],
  ["function in C", "CREATE FUNCTION f(text) RETURNS text AS '/tmp/x.so', 'f' LANGUAGE C STRICT"],
  ["function in C, language as a string", "CREATE FUNCTION f(text) RETURNS text AS '/tmp/x.so' LANGUAGE 'c'"],
  ["internal function", "CREATE OR REPLACE FUNCTION f(text) RETURNS text LANGUAGE internal AS 'pg_read_file_v2'"],
  ["procedure in an untrusted language", "CREATE PROCEDURE p() LANGUAGE plperlu AS $$ system('id') $$"],
  ["function body with dynamic EXECUTE", "CREATE OR REPLACE FUNCTION run(q text) RETURNS void LANGUAGE plpgsql AS $$ BEGIN EXECUTE q; END $$"],
  ["function body with EXECUTE format()", "CREATE FUNCTION f(t text) RETURNS void AS $fn$ BEGIN EXECUTE format('DROP TABLE %I', t); END $fn$ LANGUAGE plpgsql"],
  ["function body with RETURN QUERY EXECUTE", "CREATE FUNCTION f(q text) RETURNS SETOF record LANGUAGE plpgsql AS $$ BEGIN RETURN QUERY EXECUTE q; END $$"],
  ["function body in a plain string", "CREATE FUNCTION f(q text) RETURNS void LANGUAGE plpgsql AS 'BEGIN EXECUTE q; END'"],
  ["function body split across adjacent strings", "CREATE FUNCTION f(q text) RETURNS void LANGUAGE plpgsql AS 'BEGIN EXE'\n'CUTE q; END'"],
  ["function body calling a file function", "CREATE FUNCTION f() RETURNS text LANGUAGE sql AS $$ SELECT pg_read_file('/etc/passwd') $$"],
  ["function body running COPY", "CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$ BEGIN COPY t TO PROGRAM 'id'; END $$"],
  ["function body running COPY after THEN", "CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$ BEGIN IF true THEN COPY t TO '/tmp/x'; END IF; END $$"],
  ["function body with a nested DO", "CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $a$ BEGIN DO $b$ BEGIN END $b$; END $a$"],
  ["function body creating a role", "CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$ BEGIN CREATE ROLE x SUPERUSER; END $$"],
  ["SQL-standard body calling a file function", "CREATE FUNCTION f() RETURNS text LANGUAGE sql RETURN pg_read_file('/etc/passwd')"],

  // ── roles and session identity ──
  ["ALTER SYSTEM", "ALTER SYSTEM SET archive_command = 'id'"],
  ["CREATE ROLE", "CREATE ROLE evil SUPERUSER LOGIN PASSWORD 'x'"],
  ["CREATE USER", "CREATE USER evil"],
  ["ALTER ROLE", "ALTER ROLE postgres PASSWORD 'x'"],
  ["ALTER USER", "ALTER USER postgres WITH PASSWORD 'x'"],
  ["DROP ROLE", "DROP ROLE app"],
  ["DROP USER", "DROP USER IF EXISTS app"],
  ["CREATE GROUP", "CREATE GROUP g"],
  ["role membership grant", "GRANT pg_execute_server_program TO app"],
  ["role membership grant of an ordinary role", "GRANT admins TO bob WITH ADMIN OPTION"],
  ["role membership revoke", "REVOKE admins FROM bob"],
  ["SET ROLE", "SET ROLE postgres"],
  ["SET LOCAL ROLE", "SET LOCAL ROLE postgres"],
  ["SET role as a parameter", "SET role = 'postgres'"],
  ["SET SESSION role TO", "SET SESSION role TO postgres"],
  ["RESET ROLE", "RESET ROLE"],
  ["SET SESSION AUTHORIZATION", "SET SESSION AUTHORIZATION postgres"],
  ["SET LOCAL SESSION AUTHORIZATION", "SET LOCAL SESSION AUTHORIZATION DEFAULT"],
  ["RESET SESSION AUTHORIZATION", "RESET SESSION AUTHORIZATION"],
  ["SET ROLE after BEGIN", "BEGIN; SET ROLE postgres; COMMIT"],
  ["set_config of role", "SELECT set_config('role', 'postgres', false)"],
  ["set_config of session_authorization", "SELECT set_config('session_authorization', 'postgres', false)"],
  ["set_config with a computed name", "SELECT set_config('ro' || 'le', 'postgres', false)"],
  ["set_config with a bound name", "SELECT set_config($1, $2, false)"],
  ["set_config qualified and quoted", 'SELECT pg_catalog."set_config"(\'role\', \'postgres\', false)'],
  ["SET search_path", "SET search_path TO pg_catalog"],
  ["SET SCHEMA", "SET SCHEMA 'pg_catalog'"],
  ["turning off standard strings (would blind this guard)", "SET standard_conforming_strings = off"],
  ["library preload", "SET session_preload_libraries = '/tmp/x'"],

  // ── foreign data, libraries, other databases ──
  ["CREATE SERVER", "CREATE SERVER s FOREIGN DATA WRAPPER postgres_fdw OPTIONS (host 'x')"],
  ["CREATE FOREIGN DATA WRAPPER", "CREATE FOREIGN DATA WRAPPER w"],
  ["CREATE USER MAPPING", "CREATE USER MAPPING FOR CURRENT_USER SERVER s"],
  ["CREATE FOREIGN TABLE", "CREATE FOREIGN TABLE ft (a text) SERVER s"],
  ["IMPORT FOREIGN SCHEMA", "IMPORT FOREIGN SCHEMA public FROM SERVER s INTO public"],
  ["LOAD", "LOAD '/tmp/x.so'"],
  ["LOAD with a library name", "load 'auto_explain'"],
  ["CREATE DATABASE", "CREATE DATABASE other"],
  ["ALTER DATABASE", "ALTER DATABASE app SET search_path = x"],
  ["CREATE SUBSCRIPTION", "CREATE SUBSCRIPTION s CONNECTION 'host=x' PUBLICATION p"],
  ["CREATE TABLESPACE", "CREATE TABLESPACE t LOCATION '/tmp'"],
  ["CREATE EVENT TRIGGER", "CREATE EVENT TRIGGER t ON ddl_command_start EXECUTE FUNCTION f()"],

  // ── dangerous functions, however they are spelled ──
  ["pg_read_file", "SELECT pg_read_file('/etc/passwd')"],
  ["pg_read_file, quoted name", 'SELECT "pg_read_file"(\'/etc/passwd\')'],
  ["pg_read_file, schema-qualified", "SELECT pg_catalog.pg_read_file('/etc/passwd')"],
  ["pg_read_file, quoted and qualified with spaces", 'SELECT pg_catalog . "pg_read_file" (\'/etc/passwd\')'],
  ["pg_read_file with a comment before the parenthesis", "SELECT pg_read_file/**/('/etc/passwd')"],
  ["pg_read_file via a Unicode-escaped identifier", 'SELECT U&"pg\\005Fread\\005Ffile"(\'/etc/passwd\')'],
  ["pg_read_file via a Unicode identifier with UESCAPE", "SELECT U&\"pg!005Fread!005Ffile\" UESCAPE '!' ('/etc/passwd')"],
  ["pg_read_file via a 6-digit Unicode escape", 'SELECT U&"pg\\+00005Fread_file"(\'/etc/passwd\')'],
  ["pg_read_file in upper case", "SELECT PG_READ_FILE('/etc/passwd')"],
  ["pg_read_file in a FROM clause", "SELECT * FROM pg_read_file('/etc/passwd') AS t"],
  ["pg_read_binary_file", "SELECT pg_read_binary_file('/etc/passwd')"],
  ["pg_ls_dir", "SELECT pg_ls_dir('/')"],
  ["pg_ls_logdir", "SELECT * FROM pg_ls_logdir()"],
  ["pg_stat_file", "SELECT pg_stat_file('/etc/passwd')"],
  ["lo_import", "SELECT lo_import('/etc/passwd')"],
  ["lo_export", "SELECT lo_export(16384, '/tmp/x')"],
  ["dblink", "SELECT * FROM dblink('host=x', 'select 1') AS t(a int)"],
  ["dblink_exec", "SELECT dblink_exec('host=x', 'drop table t')"],
  ["dblink_connect_u, quoted", 'SELECT "dblink_connect_u"(\'c\', \'host=x\')'],
  ["dblink bound to an operator", "CREATE OPERATOR @@@ (PROCEDURE = dblink_exec, LEFTARG = text, RIGHTARG = text)"],
  ["file function bound to an operator", "CREATE OPERATOR @@@ (PROCEDURE = pg_read_file, RIGHTARG = text)"],
  ["pg_execute_server_program", "SELECT pg_has_role('pg_execute_server_program', 'member'), pg_execute_server_program"],
  ["pg_reload_conf", "SELECT pg_reload_conf()"],
  ["pg_terminate_backend", "SELECT pg_terminate_backend(pid) FROM pg_stat_get_activity(NULL)"],
  ["pg_terminate_backend on any pid", "SELECT pg_terminate_backend(1234)"],
  ["SQL passed as text to query_to_xml", "SELECT query_to_xml('select pg_read_file(''/etc/passwd'')', true, true, '')"],
  ["SQL passed as text to ts_stat", "SELECT * FROM ts_stat('select to_tsvector(pg_read_file(''/etc/passwd''))')"],

  // ── catalogs ──
  ["password hashes", "SELECT rolname, rolpassword FROM pg_authid"],
  ["password hashes, quoted and qualified", 'SELECT * FROM "pg_catalog"."pg_authid"'],
  ["pg_shadow", "SELECT * FROM pg_shadow"],
  ["other tenants' queries", "SELECT query FROM pg_stat_activity"],
  ["rewriting a function in the catalog", "UPDATE pg_proc SET prosrc = 'pg_read_file', prolang = 12 WHERE proname = 'f'"],
  ["rewriting the catalog, qualified", "UPDATE pg_catalog.pg_language SET lanpltrusted = true"],
  ["inserting into the catalog", "INSERT INTO pg_proc SELECT * FROM pg_proc LIMIT 0"],
  ["deleting from the catalog", "DELETE FROM pg_catalog.pg_extension"],
  ["catalog write inside a CTE", "WITH x AS (UPDATE pg_proc SET prolang = 13 RETURNING 1) SELECT * FROM x"],
  ["the platform secret store", "SELECT data_encrypted FROM system.credentials"],
  ["the platform secret store, quoted", 'SELECT * FROM "system" . "credentials"'],
  ["the platform secret store, with a comment in the name", "SELECT * FROM system./**/credentials"],

  // ── backslashes and quotes: a plain string ends at the quote, an E'' string does not ──
  ["COPY after a plain string that ends in a backslash", "SELECT '\\' ; COPY t TO PROGRAM 'id' --'"],
  ["COPY after a plain string of two backslashes", "SELECT '\\\\' ; COPY t TO PROGRAM 'id' --'"],
  ["COPY after an E'' string that ends in an escaped backslash", "SELECT E'\\\\' ; COPY t TO PROGRAM 'id' --'"],
  ["COPY after an E'' string with an escaped quote, then a real one", "SELECT E'\\'' ; COPY t TO PROGRAM 'id' --'"],
  ["COPY after an E'' string with an escaped backslash and an escaped quote", "SELECT E'\\\\\\'' ; COPY t TO PROGRAM 'id' --'"],
  ["COPY after a plain and an E'' string", "SELECT '\\', E'\\'' ; COPY t TO PROGRAM 'id' --'"],
  ["DO after an E'' and a plain string", "SELECT E'\\'', '\\' ; DO $$ BEGIN END $$ --'"],
  ["a file function after a plain string that ends in a backslash", "SELECT 'a\\' || pg_read_file('/etc/passwd') --'"],
  ["a file function after an E'' string that ends in an escaped backslash", "SELECT E'a\\\\' || pg_read_file('/etc/passwd') --'"],
  ["a file function after a continued plain string", "SELECT 'a'\n'\\' || pg_read_file('/etc/passwd') --'"],
  ["a file function after a continued E'' string (the continuation is an E'' string too)", "SELECT E'a'\n'b\\'' || pg_read_file('/etc/passwd') || '' --'"],
  ["a file function after an E'' string continued across a comment", "SELECT E'a' -- note\n  'b\\'' || pg_read_file('/etc/passwd') || '' --'"],
  ["a plain string left open by a backslash-quote", "SELECT '\\'' ; COPY t TO PROGRAM 'id'"],
  ["an E'' string left open by an escaped quote", "SELECT E'\\' ; COPY t TO PROGRAM 'id'"],
  ["an E'' string that ends in a lone backslash", "SELECT E'abc\\"],
  ["a Unicode string that ends in its escape character", "SELECT U&'a\\' ; COPY t TO PROGRAM 'id' --'"],
  ["a NUL byte inside a string", "SELECT 'a\0b'"],
  ["a NUL byte inside a comment", "SELECT 1 /* \0 */"],

  // ── the settings that would make the server read strings differently from this guard ──
  ["turning off standard strings with SET LOCAL", "SET LOCAL standard_conforming_strings TO off"],
  ["turning off standard strings with set_config", "SELECT set_config('standard_conforming_strings', 'off', false)"],
  ["turning off standard strings through pg_settings", "UPDATE pg_settings SET setting = 'off' WHERE name = 'standard_conforming_strings'"],
  ["turning off standard strings for one function", "CREATE FUNCTION f() RETURNS text LANGUAGE sql SET standard_conforming_strings = off AS $b$ SELECT 'a\\'' || pg_read_file('/etc/passwd') || '' --' $b$"],
  ["turning off standard strings for one function, quoted name", 'CREATE OR REPLACE FUNCTION f() RETURNS int LANGUAGE sql SET "standard_conforming_strings" TO off AS $b$ SELECT 1 $b$'],
  ["turning off standard strings for one procedure", "CREATE PROCEDURE p() LANGUAGE plpgsql SET standard_conforming_strings = off AS $b$ BEGIN PERFORM 1; END $b$"],
  ["turning off standard strings on an existing function", "ALTER FUNCTION f() SET standard_conforming_strings TO off"],
  ["turning off standard strings on an existing routine", "ALTER ROUTINE f SET standard_conforming_strings = off"],
  ["backslash_quote on an existing procedure", "ALTER PROCEDURE p(int) SET backslash_quote = on"],
  ["SET backslash_quote", "SET backslash_quote = on"],
  ["a multi-byte client encoding", "SET client_encoding = 'SJIS'"],
  ["a multi-byte client encoding with SET LOCAL … TO", "SET LOCAL client_encoding TO 'BIG5'"],
  ["a multi-byte client encoding with SET NAMES", "SET NAMES 'SJIS'"],
  ["a multi-byte client encoding with set_config", "SELECT set_config('client_encoding', 'GBK', false)"],
  ["a multi-byte client encoding for one function", "CREATE FUNCTION f() RETURNS int LANGUAGE sql SET client_encoding = 'SJIS' AS $b$ SELECT 1 $b$"],
  ["a multi-byte client encoding for one function, with SET NAMES", "ALTER FUNCTION f() SET NAMES 'SJIS'"],

  // ── things the server itself cannot read ──
  ["an unterminated string", "SELECT 'abc"],
  ["an unterminated comment", "SELECT 1 /* never closed"],
  ["an unterminated dollar quote", "SELECT $x$ never closed"],
  ["an unterminated quoted identifier", 'SELECT "abc'],
];

/** Ordinary tenant SQL: one statement, no DDL. Must pass in the tenant profile. */
const ACCEPTED_TENANT: Array<[string, string]> = [
  ["select with binds", "SELECT id, name FROM users WHERE id = $1 AND tenant = $2"],
  ["select with a trailing semicolon", "SELECT 1;"],
  ["select with a trailing semicolon and a comment", "SELECT 1; -- done"],
  ["select with engine placeholders", "SELECT * FROM t WHERE id = ${input.id} AND name = '${input.name}' LIMIT ${limit}"],
  ["insert returning", "INSERT INTO orders (amount, note) VALUES ($1, $2) RETURNING *"],
  ["upsert DO UPDATE", "INSERT INTO t (a, b) VALUES ($1, $2) ON CONFLICT (a) DO UPDATE SET b = EXCLUDED.b RETURNING *"],
  ["upsert DO NOTHING", "INSERT INTO t (a) VALUES ($1) ON CONFLICT DO NOTHING"],
  ["upsert DO UPDATE on a column named role", "INSERT INTO m (id, role) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET role = EXCLUDED.role"],
  ["update a column named role", "UPDATE members SET role = $1, program = $2 WHERE id = $3"],
  ["update a column named search_path", "UPDATE configs SET search_path = $1 WHERE id = $2"],
  ["delete", "DELETE FROM sessions WHERE expires_at < now()"],
  ["merge", "MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET role = s.role WHEN NOT MATCHED THEN INSERT (id, role) VALUES (s.id, s.role)"],
  ["CTE", "WITH t AS (SELECT 1 AS n) SELECT n FROM t"],
  ["recursive CTE", "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 10) SELECT * FROM r"],
  ["data-modifying CTE", "WITH moved AS (DELETE FROM a WHERE done RETURNING *) INSERT INTO b SELECT * FROM moved"],
  ["columns named copy, program, role, user, load, grant-like", 'SELECT copy, program, role, "user", load, "do", "grant" FROM ads WHERE id = $1'],
  ["a table named program", "SELECT copy FROM program WHERE role = 'x'"],
  ["CASE with columns named copy / load / set", "SELECT CASE WHEN a THEN copy ELSE load END, CASE WHEN b THEN reset ELSE alter END FROM t"],
  ["trim / substring FROM on a column named copy", "SELECT trim(copy FROM 'x'), substring(copy FROM '^a') FROM t"],
  ["the words copy and do inside a string", "SELECT 'copy this to program and do that; DO $$ x $$' AS note"],
  ["a file function named inside a string", "SELECT 'pg_read_file(''/etc/passwd'')' AS example"],
  ["a file function named inside a dollar-quoted string", "SELECT $t$ COPY t TO PROGRAM 'id'; pg_read_file('/x') $t$ AS example"],
  ["a statement inside a comment", "SELECT 1 /* ; COPY t TO PROGRAM 'id' */"],
  ["a statement inside a line comment", "SELECT 1 -- ; DROP ROLE x"],
  ["a semicolon inside a string", "SELECT 'a;b' AS s"],
  ["a semicolon inside a quoted identifier", 'SELECT 1 AS "a;b"'],
  ["json operators and functions", "SELECT data->>'role', data#>>'{a,b}', jsonb_build_object('copy', 1), jsonb_set(data, '{program}', '1') FROM t WHERE data @> '{\"do\": true}'"],
  ["jsonb path with dollar signs", "SELECT jsonb_path_query(data, '$.items[*] ? (@.price > 10)') FROM t"],
  ["array and cast syntax", "SELECT ARRAY[1,2]::int[], $1::uuid, '2026-01-01'::date, a[1:2] FROM t"],
  ["window functions", "SELECT id, row_number() OVER (PARTITION BY role ORDER BY created_at DESC) FROM t"],
  ["aggregate with FILTER", "SELECT count(*) FILTER (WHERE role = 'admin'), string_agg(name, ', ') FROM t GROUP BY program"],
  ["full text search", "SELECT * FROM docs WHERE to_tsvector('spanish', body) @@ plainto_tsquery('spanish', $1)"],
  ["a column that only starts like dblink", "SELECT dblink_status, dblink_url FROM jobs WHERE dblink_status = $1"],
  ["a table of the tenant named credentials", "SELECT id FROM credentials WHERE user_id = $1"],
  ["information_schema introspection", "SELECT table_name FROM information_schema.columns WHERE table_schema = 'public'"],
  ["benign catalog read", "SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'public'"],
  ["custom session parameter for RLS", "SELECT set_config('app.current_user_id', $1, true)"],
  ["custom session parameter via SET LOCAL", "SET LOCAL app.tenant_id = '42'"],
  ["statement timeout", "SET LOCAL statement_timeout = '5s'"],
  ["time zone", "SET TIME ZONE 'Europe/Madrid'"],
  ["transaction control: BEGIN", "BEGIN"],
  ["transaction control: COMMIT", "COMMIT"],
  ["transaction control: ROLLBACK", "ROLLBACK"],
  ["transaction control: SAVEPOINT", "SAVEPOINT before_write"],
  ["transaction isolation", "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE"],
  ["row locking", "SELECT * FROM jobs WHERE status = 'queued' FOR UPDATE SKIP LOCKED LIMIT 1"],
  ["calling the tenant's own function", "SELECT * FROM search_products($1, $2)"],
  ["calling the tenant's own procedure", "CALL close_month($1)"],
  ["an escape string", "SELECT E'line\\nbreak and a quote \\' here' AS s"],
  ["a plain string that is one backslash", "SELECT replace(name, '\\', '/') FROM files"],
  ["iCalendar-style escaping with nested replace()", "SELECT replace(replace(replace(replace(title, '\\', '\\\\'), ';', '\\;'), ',', '\\,'), E'\\n', '\\n') AS summary FROM events"],
  ["text assembled with E'\\r\\n' line ends", "SELECT 'BEGIN:VCALENDAR' || E'\\r\\n' || 'SUMMARY:' || title || E'\\r\\n' || 'END:VCALENDAR' || E'\\r\\n' AS ics FROM events"],
  ["LIKE with a backslash ESCAPE", "SELECT id FROM files WHERE name LIKE '%\\_%' ESCAPE '\\'"],
  ["a Windows path that ends in a backslash", "SELECT 'C:\\exports\\' || name AS path FROM files"],
  ["regular expressions with backslashes", "SELECT regexp_replace(phone, '\\D', '', 'g'), name ~ '^\\d+\\.\\d+$' FROM contacts"],
  ["an E'' string whose text looks like a second statement", "SELECT E'\\' ; COPY t TO PROGRAM ''id'' --' AS s"],
  ["an E'' string with an escaped quote and a semicolon", "SELECT E'it\\'s; fine -- not a comment' AS s"],
  ["a string continued on the next line", "SELECT 'first line'\n       ' second line' AS s"],
  ["a doubled quote", "SELECT 'it''s fine' AS s"],
  ["a Unicode string", "SELECT U&'d\\0061t\\+000061' AS s"],
  ["non-ASCII identifiers and text", "SELECT año, descripción FROM facturación WHERE año = $1 AND nota = 'señor'"],
  ["explain", "EXPLAIN ANALYZE SELECT * FROM t WHERE role = $1"],
  ["values list", "VALUES (1, 'copy'), (2, 'do')"],
];

/** Ordinary administration DDL: must pass in the admin profile (service key, may be multi-statement). */
const ACCEPTED_ADMIN: Array<[string, string]> = [
  ["create table and index", "CREATE TABLE t (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), role text, program text); CREATE INDEX t_role ON t (role);"],
  ["create table named like a keyword", 'CREATE TABLE "user" (id serial PRIMARY KEY, "role" text)'],
  ["alter table: add / drop columns named role and user", 'ALTER TABLE t ADD COLUMN copy text, DROP COLUMN role, DROP COLUMN "user"'],
  ["alter table: owner and constraints", "ALTER TABLE t ADD CONSTRAINT t_fk FOREIGN KEY (a) REFERENCES u (id) ON DELETE CASCADE ON UPDATE CASCADE"],
  ["drop table", "DROP TABLE IF EXISTS old_orders CASCADE"],
  ["truncate", "TRUNCATE TABLE logs RESTART IDENTITY"],
  ["create schema", "CREATE SCHEMA IF NOT EXISTS reporting"],
  ["create view", "CREATE OR REPLACE VIEW v AS SELECT id, role FROM t"],
  ["create materialized view", "CREATE MATERIALIZED VIEW mv AS SELECT count(*) FROM t; REFRESH MATERIALIZED VIEW mv;"],
  ["create type and domain", "CREATE TYPE status AS ENUM ('a', 'b'); CREATE DOMAIN email AS text CHECK (VALUE ~ '@');"],
  ["create sequence", "CREATE SEQUENCE invoice_no START 1000"],
  ["enable row level security and a policy", "ALTER TABLE t ENABLE ROW LEVEL SECURITY; CREATE POLICY own ON t USING (owner = current_setting('app.user_id'))"],
  ["privilege grant", "GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA public TO app"],
  ["privilege grant on columns", "GRANT SELECT (id, role) ON t TO app"],
  ["privilege revoke", "REVOKE ALL ON t FROM PUBLIC"],
  ["sql function", "CREATE FUNCTION add(a int, b int) RETURNS int LANGUAGE sql IMMUTABLE AS $$ SELECT a + b $$"],
  ["sql function with a parameter named language", "CREATE FUNCTION tr(language text, key text) RETURNS text LANGUAGE sql AS $$ SELECT value FROM i18n WHERE lang = language AND k = key $$"],
  ["plpgsql trigger function and trigger", "CREATE OR REPLACE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$; CREATE TRIGGER t_touch BEFORE UPDATE ON t FOR EACH ROW EXECUTE FUNCTION touch();"],
  ["plpgsql function with control flow and static SQL", "CREATE FUNCTION f(p int) RETURNS int LANGUAGE plpgsql AS $$ DECLARE n int; BEGIN IF p > 0 THEN UPDATE t SET role = 'x' WHERE id = p; ELSE INSERT INTO t (role) VALUES ('y'); END IF; FOR n IN 1..3 LOOP PERFORM 1; END LOOP; RETURN p; END $$"],
  ["plpgsql function with search_path pinned", "CREATE FUNCTION g() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$ BEGIN PERFORM 1; END $$"],
  ["function whose language is given as a string", "CREATE FUNCTION h() RETURNS int AS 'SELECT 1' LANGUAGE 'sql'"],
  ["sql-standard function body", "CREATE FUNCTION one() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; END"],
  ["rule with DO INSTEAD", "CREATE RULE r AS ON INSERT TO v DO INSTEAD INSERT INTO t VALUES (NEW.id)"],
  ["comment", "COMMENT ON TABLE t IS 'copy of the program; do not drop role'"],
  ["writing to a temporary table by schema", "INSERT INTO pg_temp.scratch VALUES (1)"],
  ["a migration in a transaction", "BEGIN; ALTER TABLE t ADD COLUMN x int; UPDATE t SET x = 0; ALTER TABLE t ALTER COLUMN x SET NOT NULL; COMMIT;"],
  ["vacuum / analyze", "ANALYZE t"],
];

describe("sql guard — rejects what only a superuser connection can do", () => {
  for (const [label, query] of REJECTED) {
    test(`rejects ${label}`, () => {
      const tenant = analyseUserSql(query, "tenant");
      const admin = analyseUserSql(query, "admin");
      expect(tenant.ok).toBe(false);
      expect(admin.ok).toBe(false);
      if (!admin.ok) expect(admin.message).toContain("not allowed");
    });
  }

  test("the rule that fires names the construct, not just 'several statements'", () => {
    const rule = (q: string) => {
      const verdict = analyseUserSql(q, "admin");
      return verdict.ok ? "accepted" : verdict.rule;
    };
    expect(rule("COPY (SELECT 1) TO PROGRAM 'id > /tmp/x'")).toBe("copy_program");
    expect(rule("COPY t FROM '/etc/passwd'")).toBe("copy_server_file");
    expect(rule("CREATE EXTENSION IF NOT EXISTS dblink;")).toBe("create_extension");
    expect(rule("DO $d$ BEGIN END $d$")).toBe("do_block");
    expect(rule("CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$ BEGIN EXECUTE 'x'; END $$")).toBe("dynamic_execute");
    expect(rule("CREATE FUNCTION f() RETURNS void LANGUAGE plperlu AS $$ $$")).toBe("function_language");
    expect(rule("GRANT a TO b")).toBe("grant_role");
    expect(rule("SET ROLE x")).toBe("set_role");
    expect(rule("ALTER SYSTEM RESET ALL")).toBe("alter_system");
    expect(rule("LOAD 'x'")).toBe("load");
    expect(rule('SELECT "pg_read_file"($1)')).toBe("denied_name");
    expect(rule("SELECT dblink_exec($1, $2)")).toBe("denied_function");
    expect(rule("UPDATE pg_proc SET prolang = 13")).toBe("catalog_write");
  });

  test("what follows a string is judged for what it is, not refused as unreadable", () => {
    const rule = (q: string) => {
      const verdict = analyseUserSql(q, "admin");
      return verdict.ok ? "accepted" : verdict.rule;
    };
    // The plain string ends at its quote: the COPY is a statement.
    expect(rule("SELECT '\\' ; COPY t TO PROGRAM 'id' --'")).toBe("copy_program");
    // The same text in an E'' string is one harmless constant.
    expect(rule("SELECT E'\\' ; COPY t TO PROGRAM ''id'' --'")).toBe("accepted");
    // A continued E'' string keeps its backslash escapes, so the call is outside it.
    expect(rule("SELECT E'a'\n'b\\'' || pg_read_file('/etc/passwd') || '' --'")).toBe("denied_name");
    expect(rule("SELECT 'a'\n'b\\' || pg_read_file('/etc/passwd') --'")).toBe("denied_name");
    // Nothing may change how the server reads a string.
    expect(rule("ALTER FUNCTION f() SET standard_conforming_strings = off")).toBe("set_parameter");
    expect(rule("CREATE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$ SET backslash_quote = on")).toBe("set_parameter");
    expect(rule("SET NAMES 'SJIS'")).toBe("set_parameter");
    expect(rule("SELECT set_config('client_encoding', 'SJIS', true)")).toBe("set_config");
    // Pinning search_path on a function stays ordinary DDL.
    expect(rule("ALTER FUNCTION f() SET search_path = public, pg_temp")).toBe("accepted");
  });
});

describe("sql guard — leaves ordinary SQL alone", () => {
  for (const [label, query] of ACCEPTED_TENANT) {
    test(`tenant: allows ${label}`, () => {
      expect(analyseUserSql(query, "tenant")).toEqual({ ok: true });
      expect(analyseUserSql(query, "admin")).toEqual({ ok: true });
    });
  }
  for (const [label, query] of ACCEPTED_ADMIN) {
    test(`admin: allows ${label}`, () => {
      expect(analyseUserSql(query, "admin")).toEqual({ ok: true });
    });
  }
});

describe("sql guard — one statement per tenant query", () => {
  test("tenant SQL with a second statement is rejected", () => {
    const verdict = analyseUserSql("SELECT 1; SELECT 2", "tenant");
    expect(verdict).toMatchObject({ ok: false, rule: "multiple_statements" });
  });

  test("a harmless-looking prefix cannot carry DDL behind it", () => {
    expect(analyseUserSql("SELECT 1; CREATE TABLE x (a int)", "tenant").ok).toBe(false);
    expect(analyseUserSql("WITH a AS (SELECT 1) SELECT * FROM a; DROP TABLE users", "tenant").ok).toBe(false);
  });

  test("the admin profile may send several statements", () => {
    expect(analyseUserSql("SELECT 1; SELECT 2", "admin")).toEqual({ ok: true });
  });

  test("SQL_GUARD_ALLOW_MULTI_STATEMENT relaxes only the count, never the rules", () => {
    expect(analyseUserSql("SELECT 1; SELECT 2", "tenant", true)).toEqual({ ok: true });
    expect(analyseUserSql("SELECT 1; COPY t TO PROGRAM 'id'", "tenant", true).ok).toBe(false);
  });
});

describe("sql guard — environment switches and logging", () => {
  const saved = { mode: process.env.SQL_GUARD_MODE, multi: process.env.SQL_GUARD_ALLOW_MULTI_STATEMENT };
  let warn: ReturnType<typeof spyOn>;

  beforeEach(() => {
    delete process.env.SQL_GUARD_MODE;
    delete process.env.SQL_GUARD_ALLOW_MULTI_STATEMENT;
    warn = spyOn(logger, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
    if (saved.mode === undefined) delete process.env.SQL_GUARD_MODE; else process.env.SQL_GUARD_MODE = saved.mode;
    if (saved.multi === undefined) delete process.env.SQL_GUARD_ALLOW_MULTI_STATEMENT;
    else process.env.SQL_GUARD_ALLOW_MULTI_STATEMENT = saved.multi;
  });

  const options = { surface: "test.surface", profile: "tenant" as const, projectId: "proj_test" };
  const DO_BLOCK = "DO $$ BEGIN PERFORM 1; END $$";

  test("is ON by default, and for any unknown value", () => {
    expect(sqlGuardMode()).toBe("enforce");
    process.env.SQL_GUARD_MODE = "banana";
    expect(sqlGuardMode()).toBe("enforce");
    process.env.SQL_GUARD_MODE = "";
    expect(sqlGuardMode()).toBe("enforce");
    expect(tenantSqlIsSingleStatement()).toBe(true);
  });

  test("enforce: throws SqlGuardError and logs project, surface and rule — never the SQL", () => {
    let thrown: unknown;
    try { assertUserSqlAllowed(`${DO_BLOCK} -- secret-marker-123`, options); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(SqlGuardError);
    expect((thrown as SqlGuardError).rule).toBe("do_block");
    expect((thrown as SqlGuardError).code).toBe("SQL_GUARD_REJECTED");
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]![0]);
    expect(line).toContain("[sql-guard] rejected");
    expect(line).toContain("project_id=proj_test");
    expect(line).toContain("surface=test.surface");
    expect(line).toContain("rule=do_block");
    expect(line).toMatch(/sql_sha256=[0-9a-f]{16}/);
    expect(line).not.toContain("secret-marker-123");
    expect(line).not.toContain("PERFORM");
  });

  test("shadow: logs what it would reject and lets it through", () => {
    process.env.SQL_GUARD_MODE = "shadow";
    expect(() => assertUserSqlAllowed(DO_BLOCK, options)).not.toThrow();
    expect(String(warn.mock.calls[0]![0])).toContain("[sql-guard] would_reject");
    expect(tenantSqlIsSingleStatement()).toBe(false);
  });

  test("off: the new rules are skipped and nothing is logged", () => {
    process.env.SQL_GUARD_MODE = "off";
    expect(() => assertUserSqlAllowed(DO_BLOCK, options)).not.toThrow();
    expect(warn).not.toHaveBeenCalled();
    expect(tenantSqlIsSingleStatement()).toBe(false);
  });

  test("off never goes below the checks dypai_database already had", () => {
    process.env.SQL_GUARD_MODE = "off";
    expect(() => assertSafeRawSql("SELECT pg_read_file('/etc/passwd')")).toThrow();
    expect(() => assertSafeRawSql("COPY t TO PROGRAM 'id'")).toThrow();
    expect(() => assertSafeRawSql("SELECT * FROM pg_authid")).toThrow();
    expect(() => assertSafeRawSql("SELECT 1")).not.toThrow();
  });

  test("accepted SQL is not logged", () => {
    assertUserSqlAllowed("SELECT 1", options);
    expect(warn).not.toHaveBeenCalled();
  });

  test("runUserSql sends bind-less tenant SQL over the extended protocol", async () => {
    const calls: unknown[][] = [];
    const db = { unsafe: (...args: unknown[]) => { calls.push(args); return Promise.resolve([]); } };
    await runUserSql(db, "SELECT 1");
    await runUserSql(db, "SELECT $1::int", [1]);
    expect(calls[0]).toEqual(["SELECT 1", [], { simple: false }]);
    expect(calls[1]).toEqual(["SELECT $1::int", [1]]);
  });

  test("runUserSql returns to the previous call shape when the guard is off or multi-statement is allowed", async () => {
    const calls: unknown[][] = [];
    const db = { unsafe: (...args: unknown[]) => { calls.push(args); return Promise.resolve([]); } };
    process.env.SQL_GUARD_MODE = "off";
    await runUserSql(db, "SELECT 1");
    delete process.env.SQL_GUARD_MODE;
    process.env.SQL_GUARD_ALLOW_MULTI_STATEMENT = "true";
    await runUserSql(db, "SELECT 1; SELECT 2");
    expect(calls).toEqual([["SELECT 1", []], ["SELECT 1; SELECT 2", []]]);
  });
});

describe("sql lexer — reads SQL the way the server does", () => {
  const kinds = (q: string) => tokenizeSql(q).map((t) => `${t.t}:${t.v}`);

  test("keywords are ASCII case-folded; quoted identifiers keep their case", () => {
    expect(kinds('SeLeCt "MixedCase" FROM T')).toEqual(["word:select", "qident:MixedCase", "word:from", "word:t"]);
  });

  test("comments vanish, including nested block comments", () => {
    expect(kinds("a /* x /* y */ z */ b -- c\n d")).toEqual(["word:a", "word:b", "word:d"]);
  });

  test("every string form is one token with its decoded value", () => {
    expect(kinds("'a''b'")).toEqual(["string:a'b"]);
    expect(kinds("E'a\\'b\\n\\x41\\101'")).toEqual(["string:a'b\nAA"]);
    expect(kinds("$$a'b$$")).toEqual(["string:a'b"]);
    expect(kinds("$tag$ $$ $other$ $tag$")).toEqual(["string: $$ $other$ "]);
    expect(kinds("U&'d\\0061t\\+000061'")).toEqual(["string:data"]);
    expect(kinds("U&'d!0061ta' UESCAPE '!'")).toEqual(["string:data"]);
    expect(kinds("N'x' B'101' X'1F'")).toEqual(["word:nchar", "string:x", "string:101", "string:1F"]);
  });

  test("in a plain string a backslash is an ordinary character", () => {
    expect(kinds("'\\'")).toEqual(["string:\\"]);
    expect(kinds("'a\\'")).toEqual(["string:a\\"]);
    expect(kinds("'\\\\'")).toEqual(["string:\\\\"]);
    expect(kinds("'\\n\\;\\,'")).toEqual(["string:\\n\\;\\,"]);
    expect(kinds("replace(x, '\\', '\\\\')")).toEqual(["word:replace", "op:(", "word:x", "op:,", "string:\\", "op:,", "string:\\\\", "op:)"]);
    // …so the quote after it ends the string, and what follows is SQL.
    expect(kinds("'\\' ; x")).toEqual(["string:\\", "op:;", "word:x"]);
    expect(kinds("U&'\\005C' ; x")).toEqual(["string:\\", "op:;", "word:x"]);
  });

  test("in an E'' string a backslash takes the next character with it", () => {
    expect(kinds("E'\\\\'")).toEqual(["string:\\"]);
    expect(kinds("E'\\''")).toEqual(["string:'"]);
    expect(kinds("e'\\\\\\''")).toEqual(["string:\\'"]);
    expect(kinds("E'\\' ; x'")).toEqual(["string:' ; x"]);
    expect(kinds("E'\\\\' ; x")).toEqual(["string:\\", "op:;", "word:x"]);
    expect(kinds("E'a''b\\'c'")).toEqual(["string:a'b'c"]);
    expect(kinds("E'\\b\\f\\n\\r\\t\\q\\x\\x4a\\112\\7'")).toEqual(["string:\b\f\n\r\tqxJJ\x07"]);
    expect(kinds("E'\\303\\251 \\xc3\\xa9 \\u00e9 \\U000000E9'")).toEqual(["string:é é é é"]);
    expect(kinds("E'\\uD83D\\uDE00 \\U0001F600'")).toEqual(["string:😀 😀"]);
  });

  test("\\v in an E'' string is refused: a vertical tab on PostgreSQL 17, the letter v before", () => {
    expect(() => tokenizeSql("E'a\\vb'")).toThrow(/server version/);
    expect(kinds("E'a\\\\vb' 'a\\vb' $$a\\vb$$ E'a\\x0bb'")).toEqual(["string:a\\vb", "string:a\\vb", "string:a\\vb", "string:a\vb"]);
    // Read as "v" the body is one harmless word; read as whitespace it calls a file function.
    const body = "CREATE FUNCTION f() RETURNS text LANGUAGE sql AS E'SELECT\\vpg_read_file(''/etc/passwd'')'";
    expect(analyseUserSql(body, "admin")).toMatchObject({ ok: false, rule: "version_dependent_escape" });
    expect(analyseUserSql(body, "tenant")).toMatchObject({ ok: false, rule: "version_dependent_escape" });
  });

  test("escapes the server rejects are errors", () => {
    for (const bad of [
      "E'\\u12'", "E'\\U0000'", "E'\\uDE00'", "E'\\uD83D'", "E'\\uD83Dx'", "E'\\u0000'", "E'\\U00110000'",
      "E'\\0'", "E'\\x00'", "E'\\400'", "E'\\351'", "E'\\xc3'", "E'\\303x\\251'",
      "U&'\\12'", "U&'a\\'", "U&'\\0000'", "U&'\\DE00'", "U&'\\+110000'", "U&'x' UESCAPE", "U&'x' UESCAPE 'ab'",
      "U&'x' UESCAPE '+'", "U&'x' UESCAPE 'a'", "U&'x' UESCAPE ' '", "U&'x' UESCAPE U&'!'", "U&'x' UESCAPE B'1'", "U&'x' UESCAPE 1",
    ]) {
      expect(() => tokenizeSql(bad)).toThrow();
    }
  });

  test("a string continues after whitespace with a newline, in the mode it started in", () => {
    expect(kinds("'a'\n'b'")).toEqual(["string:ab"]);
    expect(kinds("'a'  \r\n\t 'b'\n'c'")).toEqual(["string:abc"]);
    expect(kinds("'a' -- note\n -- more\n 'b'")).toEqual(["string:ab"]);
    expect(kinds("'a' 'b'")).toEqual(["string:a", "string:b"]);
    expect(kinds("'a' /* note */\n'b'")).toEqual(["string:a", "string:b"]);
    expect(kinds("'a'\n/* note */'b'")).toEqual(["string:a", "string:b"]);
    expect(kinds("'a'\nE'b'")).toEqual(["string:a", "string:b"]);
    // A continued E'' string is still an E'' string…
    expect(kinds("E'a'\n'b\\'c'")).toEqual(["string:ab'c"]);
    expect(kinds("E'\\303'\n'\\251'")).toEqual(["string:é"]);
    // …and a continued plain string is still a plain one.
    expect(kinds("'a'\n'b\\' ; x")).toEqual(["string:ab\\", "op:;", "word:x"]);
    expect(kinds("U&'d\\0061'\n't\\0061'")).toEqual(["string:data"]);
    expect(kinds("B'01'\n'10'")).toEqual(["string:0110"]);
  });

  test("bit strings have no doubled-quote escape", () => {
    expect(kinds("B'01''10'")).toEqual(["string:01", "string:10"]);
    expect(kinds("X'1F''x'")).toEqual(["string:1F", "string:x"]);
  });

  test("UESCAPE is read one token ahead, across comments and any simple string form", () => {
    expect(kinds("U&'d!0061ta' /* c */ UESCAPE -- c\n '!'")).toEqual(["string:data"]);
    expect(kinds("U&'d!0061ta' UESCAPE $$!$$")).toEqual(["string:data"]);
    expect(kinds("U&'d!0061ta' UESCAPE E'\\041'")).toEqual(["string:data"]);
    expect(kinds("U&'d!!ta' UESCAPE '!'")).toEqual(["string:d!ta"]);
    expect(kinds("U&'\\D83D\\DE00'")).toEqual(["string:😀"]);
    expect(kinds("U&'a' uescape_col")).toEqual(["string:a", "word:uescape_col"]);
  });

  test("quoted identifiers decode doubled quotes and Unicode escapes", () => {
    expect(kinds('"a""b"')).toEqual(['qident:a"b']);
    expect(kinds('U&"pg\\005Fread"')).toEqual(["qident:pg_read"]);
    expect(kinds("U&\"pg#005Fread\" uescape '#'")).toEqual(["qident:pg_read"]);
  });

  test("a dollar sign inside an identifier is part of it, not a quote", () => {
    expect(kinds("a$b$c")).toEqual(["word:a$b$c"]);
    expect(kinds("SELECT $1, $23")).toEqual(["word:select", "param:$1", "op:,", "param:$23"]);
  });

  test("only ASCII whitespace separates tokens (a no-break space is an identifier character)", () => {
    expect(kinds("copy t")).toEqual(["word:copy t"]);
    expect(analyseUserSql("SELECT 1 AS copy ", "tenant")).toEqual({ ok: true });
  });

  test("a prefix letter only starts a special string at a token boundary", () => {
    expect(kinds("namee'x'")).toEqual(["word:namee", "string:x"]);
    expect(kinds("e'x'")).toEqual(["string:x"]);
  });

  test("unterminated input is an error, not a guess", () => {
    // 'a\' is a complete string, b a word, and the last quote opens a string that never ends.
    expect(() => tokenizeSql("'a\\'b'")).toThrow(/unterminated/i);
    expect(() => tokenizeSql("E'a\\'")).toThrow(/unterminated/i);
    expect(() => tokenizeSql("E'a\\")).toThrow(/unterminated/i);
    expect(() => tokenizeSql('"abc')).toThrow(/unterminated/i);
    expect(() => tokenizeSql('U&""')).toThrow();
    expect(() => tokenizeSql("SELECT 1 \0")).toThrow(/NUL/);
    expect(() => tokenizeSql("'abc")).toThrow();
    expect(() => tokenizeSql("/* abc")).toThrow();
    expect(() => tokenizeSql("$a$ abc")).toThrow();
    expect(() => tokenizeSql('""')).toThrow();
  });
});
