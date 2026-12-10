/**
 * sql-guard.ts — guard for SQL written by a tenant (endpoint nodes, the code
 * node's `ctx.db.query`, and the service-key `/admin/db/sql` route).
 *
 * WHY: in pool mode the project connection logs in as the cluster superuser.
 * Any statement a tenant can get executed therefore runs with the power to
 * read server files, start programs (`COPY … PROGRAM`), load libraries, create
 * roles or reach other databases. This guard rejects those constructs.
 *
 * WHAT IT IS NOT: a trust boundary. It reads SQL text; it cannot see what a
 * function that already exists in the database does, and a denylist is only as
 * complete as its author. The real fix is a NOSUPERUSER login role per project
 * (docs/security/PROJECT_DB_ROLE_NOSUPERUSER.md). Until that ships this is the
 * mitigation, together with running tenant SQL as ONE statement over the
 * extended protocol (`runUserSql`).
 *
 * HOW: the text is tokenized the way Postgres tokenizes it (sql-lexer.ts), so
 * comments, every string form, dollar quoting and quoted / Unicode-escaped
 * identifiers cannot hide a keyword or a function name. Rules then run on
 * tokens: statement-level rules are anchored to a statement start, function and
 * catalog rules apply anywhere. Function bodies are analysed recursively.
 *
 * The lexer reads strings as a session with `standard_conforming_strings = on`
 * and a UTF-8 `client_encoding` does. That holds only because nothing accepted
 * here can change either setting — see LEXER_SETTINGS before relaxing a rule
 * about SET, set_config or a routine's SET clause.
 *
 * SWITCHES (read on every call, so a rollout needs no restart of the logic):
 *   SQL_GUARD_MODE=enforce|shadow|off   default enforce
 *     shadow — log what would be rejected, reject nothing new.
 *     off    — the pre-existing regex checks only (the previous behaviour).
 *   SQL_GUARD_ALLOW_MULTI_STATEMENT=true  default false
 *     Lets tenant SQL carry several statements again (simple protocol).
 */
import { createHash } from "node:crypto";
import { logger } from "../../core/logger";
import { SqlLexError, tokenizeSql, type SqlToken } from "./sql-lexer";

export type SqlGuardProfile = "tenant" | "admin";

export interface SqlGuardOptions {
  /** Where the SQL came from, for the rejection log: "dypai_database.query", "code_node.db.query", "admin.db.sql"… */
  surface: string;
  /**
   * tenant — SQL that runs on behalf of an app endpoint: one statement only.
   * admin  — SQL sent with the project's service key: several statements and
   *          ordinary DDL are fine, the dangerous constructs are not.
   */
  profile: SqlGuardProfile;
  projectId?: string;
}

export class SqlGuardError extends Error {
  readonly code = "SQL_GUARD_REJECTED";
  constructor(readonly rule: string, message: string) {
    super(message);
    this.name = "SqlGuardError";
  }
}

export type SqlGuardMode = "enforce" | "shadow" | "off";

function envFlag(name: string): string {
  return String(process.env[name] ?? "").trim().replace(/^["']|["']$/g, "").toLowerCase();
}

export function sqlGuardMode(): SqlGuardMode {
  const value = envFlag("SQL_GUARD_MODE");
  if (value === "off" || value === "shadow") return value;
  return "enforce"; // default and any unknown value: enforce
}

export function sqlGuardAllowsMultiStatement(): boolean {
  const value = envFlag("SQL_GUARD_ALLOW_MULTI_STATEMENT");
  return value === "true" || value === "1" || value === "yes";
}

/** True when tenant SQL must be sent as a single statement over the extended protocol. */
export function tenantSqlIsSingleStatement(): boolean {
  return sqlGuardMode() === "enforce" && !sqlGuardAllowsMultiStatement();
}

// ─── Rule data ───────────────────────────────────────────────────────────────

/**
 * Names that are rejected wherever they appear as an identifier (call, cast,
 * `PROCEDURE = name`, catalog reference…). All use the reserved `pg_` prefix or
 * are large-object file functions, so no user object legitimately has them.
 */
const DENIED_NAMES = new Set([
  // server files and directories
  "pg_read_file", "pg_read_binary_file", "pg_stat_file", "pg_current_logfile", "pg_logdir_ls",
  "lo_import", "lo_export",
  // server control
  "pg_reload_conf", "pg_rotate_logfile", "pg_promote", "pg_switch_wal", "pg_create_restore_point",
  "pg_backup_start", "pg_backup_stop", "pg_start_backup", "pg_stop_backup",
  "pg_wal_replay_pause", "pg_wal_replay_resume", "pg_drop_replication_slot",
  "pg_create_physical_replication_slot", "pg_create_logical_replication_slot",
  // other sessions — the connection is a superuser, so "others" means every tenant
  "pg_terminate_backend", "pg_cancel_backend",
  // predefined roles that grant file / program access
  "pg_execute_server_program", "pg_read_server_files", "pg_write_server_files",
  // credential and server-configuration catalogs
  "pg_authid", "pg_shadow", "pg_user_mapping", "pg_user_mappings", "pg_largeobject",
  "pg_largeobject_metadata", "pg_hba_file_rules", "pg_ident_file_mappings", "pg_file_settings",
  // every tenant's running queries, visible to a superuser
  "pg_stat_activity", "pg_stat_get_activity", "pg_stat_statements",
]);

const DENIED_NAME_PREFIXES = ["pg_ls_", "pg_read_", "pg_file_", "pg_replication_origin_", "pg_logical_slot_"];

/**
 * Functions that execute SQL passed as text, or open other databases. Only
 * rejected in call position (`name(`), so a column that merely shares a prefix
 * (`dblink_status`) is untouched.
 */
const DENIED_CALLS = new Set([
  "query_to_xml", "query_to_xmlschema", "query_to_xml_and_xmlschema",
  "cursor_to_xml", "cursor_to_xmlschema",
  "ts_stat", "ts_rewrite",
  "connectby", "xpath_table",
]);
const DENIED_CALL_PREFIXES = ["dblink", "crosstab"];

/**
 * Parameters that decide where a string literal ENDS for the server:
 *   - standard_conforming_strings = off makes `\'` an escaped quote in a plain
 *     string, so in `'a\'' || f() || '' --'` the server would call f() while the
 *     lexer reads it inside a string;
 *   - in a multi-byte client_encoding (SJIS, BIG5, GBK…) a backslash can be the
 *     second byte of a character, so `E'<lead byte>\' || f() --'` ends early.
 * The lexer is exact only while these keep their defaults, so they may not be
 * set by any route: SET / SET NAMES, set_config(), or the SET clause of a
 * routine (which applies while its body is parsed).
 */
const LEXER_SETTINGS = new Set(["standard_conforming_strings", "backslash_quote", "client_encoding"]);

/** Run-time parameters a tenant may not change, by SET or by set_config(). */
const DENIED_SETTINGS = new Set([
  "role", "session_authorization", "search_path",
  ...LEXER_SETTINGS,
  // library loading
  "session_preload_libraries", "local_preload_libraries", "shared_preload_libraries", "dynamic_library_path",
  "allow_system_table_mods",
]);

const TRUSTED_FUNCTION_LANGUAGES = new Set(["sql", "plpgsql"]);

/** Object kinds whose CREATE / ALTER / DROP is never ordinary tenant DDL. */
const DENIED_OBJECT_KINDS = new Set([
  "extension", "role", "user", "group", "server", "language", "database", "tablespace", "subscription",
]);

const MAX_BODY_DEPTH = 4;

// ─── Token helpers ───────────────────────────────────────────────────────────

type Tok = SqlToken | undefined;

const isWord = (tok: Tok, ...values: string[]): boolean =>
  tok !== undefined && tok.t === "word" && (values.length === 0 || values.includes(tok.v));
const isOp = (tok: Tok, value: string): boolean => tok !== undefined && tok.t === "op" && tok.v === value;
const isName = (tok: Tok): tok is SqlToken => tok !== undefined && (tok.t === "word" || tok.t === "qident");
/** Identifier value for comparisons. Quoted names are compared case-insensitively on purpose (over-blocks, never under-blocks). */
const nameOf = (tok: Tok): string | null => (isName(tok) ? tok.v.toLowerCase() : null);

function reject(rule: string, message: string): never {
  throw new SqlGuardError(rule, message);
}

/** Index just past the `)` matching the `(` at `open`, or tokens.length. */
function skipParens(tokens: SqlToken[], open: number): number {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    if (isOp(tokens[i], "(")) depth++;
    else if (isOp(tokens[i], ")")) {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return tokens.length;
}

/** End (exclusive) of the statement that starts at `start`: the next `;` or the end. */
function statementEnd(tokens: SqlToken[], start: number): number {
  for (let i = start; i < tokens.length; i++) if (isOp(tokens[i], ";")) return i;
  return tokens.length;
}

// ─── Statement rules ─────────────────────────────────────────────────────────

/**
 * COPY [BINARY] { table [(cols)] | (query) } { FROM | TO } { 'file' | PROGRAM 'cmd' | STDIN | STDOUT }
 * Only STDIN / STDOUT are allowed. `strict` is true at a real statement start,
 * where an unreadable COPY is rejected; after BEGIN/THEN/ELSE/LOOP the word may
 * be a column, so only an exact match of the grammar counts.
 */
function checkCopy(tokens: SqlToken[], at: number, strict: boolean): void {
  let i = at + 1;
  if (isWord(tokens[i], "binary") && (isName(tokens[i + 1]) || isOp(tokens[i + 1], "("))) i++;
  if (isOp(tokens[i], "(")) {
    i = skipParens(tokens, i);
  } else if (isName(tokens[i])) {
    i++;
    while (isOp(tokens[i], ".") && isName(tokens[i + 1])) i += 2;
    if (isOp(tokens[i], "(")) i = skipParens(tokens, i);
  } else {
    if (strict) reject("copy", "COPY is not allowed here.");
    return;
  }
  const direction = tokens[i];
  if (!isWord(direction, "from", "to")) {
    if (strict) reject("copy", "COPY is not allowed here.");
    return;
  }
  const target = tokens[i + 1];
  if (isWord(target, "stdin", "stdout")) return;
  if (isWord(target, "program")) reject("copy_program", "COPY ... PROGRAM is not allowed.");
  if (target?.t === "string") reject("copy_server_file", "COPY from or to a server file is not allowed.");
  if (strict) reject("copy", "COPY with anything other than STDIN or STDOUT is not allowed.");
}

/** SET [SESSION|LOCAL] name … — rejects the parameters in DENIED_SETTINGS and the ROLE / SESSION AUTHORIZATION forms. */
function checkSet(tokens: SqlToken[], at: number): void {
  let i = at + 1;
  if (isWord(tokens[i], "session") && isWord(tokens[i + 1], "authorization")) {
    reject("set_session_authorization", "SET SESSION AUTHORIZATION is not allowed.");
  }
  if (isWord(tokens[i], "session", "local")) i++;
  if (isWord(tokens[i], "session") && isWord(tokens[i + 1], "authorization")) {
    reject("set_session_authorization", "SET SESSION AUTHORIZATION is not allowed.");
  }
  const name = nameOf(tokens[i]);
  if (name === null) return;
  if (isOp(tokens[i + 1], ".")) return; // custom namespaced parameter: app.user_id
  if (name === "role") reject("set_role", "SET ROLE is not allowed.");
  if (name === "schema" && tokens[i + 1]?.t === "string") reject("set_search_path", "SET search_path is not allowed.");
  if (name === "search_path") reject("set_search_path", "SET search_path is not allowed.");
  // SET NAMES 'x' is SET client_encoding.
  if (name === "names") reject("set_parameter", "SET NAMES is not allowed.");
  if (DENIED_SETTINGS.has(name)) reject("set_parameter", `SET ${name} is not allowed.`);
}

/**
 * The `SET name …` clauses of CREATE / ALTER FUNCTION | PROCEDURE | ROUTINE.
 * They apply while the routine runs AND while its body is parsed, so a routine
 * may not carry one of the LEXER_SETTINGS. Pinning `search_path` on a function
 * is ordinary (and recommended) DDL and stays allowed.
 */
function checkRoutineSetClauses(tokens: SqlToken[], at: number): void {
  const end = statementEnd(tokens, at);
  let parens = 0;
  for (let i = at; i < end; i++) {
    const tok = tokens[i];
    if (isOp(tok, "(")) { parens++; continue; }
    if (isOp(tok, ")")) { parens = Math.max(0, parens - 1); continue; }
    if (parens > 0 || !isWord(tok, "set")) continue;
    let j = i + 1;
    if (isWord(tokens[j], "session", "local")) j++;
    const name = nameOf(tokens[j]);
    if (name === null || isOp(tokens[j + 1], ".")) continue;
    if (name === "names" || LEXER_SETTINGS.has(name)) {
      reject("set_parameter", `SET ${name} on a routine is not allowed.`);
    }
  }
}

/** GRANT / REVOKE without ON is a role-membership change; privilege grants (… ON object …) are left alone. */
function checkGrant(tokens: SqlToken[], at: number): void {
  const end = statementEnd(tokens, at);
  let depth = 0;
  for (let i = at + 1; i < end; i++) {
    const tok = tokens[i];
    if (isOp(tok, "(")) depth++;
    else if (isOp(tok, ")")) depth = Math.max(0, depth - 1);
    else if (depth === 0 && isWord(tok, "on")) return;
    else if (depth === 0 && isWord(tok, "to", "from")) break;
  }
  reject("grant_role", "Granting or revoking role membership is not allowed.");
}

/**
 * CREATE [OR REPLACE] FUNCTION | PROCEDURE: only SQL and PL/pgSQL, and the body
 * is analysed with the same rules plus "no dynamic EXECUTE".
 */
function checkCreateRoutine(tokens: SqlToken[], at: number, depth: number): void {
  checkRoutineSetClauses(tokens, at);
  const end = statementEnd(tokens, at);
  let parens = 0;
  for (let i = at; i < end; i++) {
    const tok = tokens[i];
    // Only clauses of the routine itself: a parameter or column may be NAMED
    // `language` (`f(language text)`), and those live inside parentheses.
    if (isOp(tok, "(")) { parens++; continue; }
    if (isOp(tok, ")")) { parens = Math.max(0, parens - 1); continue; }
    if (parens > 0) continue;
    if (isWord(tok, "language")) {
      const lang = tokens[i + 1];
      const value = lang?.t === "string" ? lang.v.trim().toLowerCase() : nameOf(lang);
      if (value === null || !TRUSTED_FUNCTION_LANGUAGES.has(value)) {
        reject("function_language", "Function languages other than SQL and PL/pgSQL are not allowed.");
      }
    }
    if (isWord(tok, "as") && tokens[i + 1]?.t === "string") {
      // `AS 'obj_file', 'link_symbol'` is the C-language form.
      if (isOp(tokens[i + 2], ",") && tokens[i + 3]?.t === "string") {
        reject("function_language", "Function languages other than SQL and PL/pgSQL are not allowed.");
      }
      // Adjacent string constants are concatenated by the server.
      let body = "";
      let j = i + 1;
      while (tokens[j]?.t === "string") body += tokens[j++]!.v;
      analyse(body, { depth: depth + 1, inBody: true });
    }
  }
}

function checkCreateAlterDrop(tokens: SqlToken[], at: number, depth: number): void {
  const verb = tokens[at]!.v;
  let i = at + 1;
  if (verb === "create") {
    if (isWord(tokens[i], "or") && isWord(tokens[i + 1], "replace")) i += 2;
    while (isWord(tokens[i], "trusted", "procedural")) i++;
  } else {
    while (isWord(tokens[i], "procedural")) i++;
  }
  const kindTok = tokens[i];
  if (!isWord(kindTok)) return;
  const kind = kindTok!.v;
  const after = tokens[i + 1];

  if (verb === "alter" && kind === "system") reject("alter_system", "ALTER SYSTEM is not allowed.");
  if (DENIED_OBJECT_KINDS.has(kind)) {
    // `user` also covers CREATE / ALTER / DROP USER MAPPING.
    reject(`${verb}_${kind}`, `${verb.toUpperCase()} ${kind.toUpperCase()} is not allowed.`);
  }
  if (kind === "foreign" && isWord(after, "data", "table")) {
    reject(`${verb}_foreign`, `${verb.toUpperCase()} FOREIGN ${after!.v.toUpperCase()} is not allowed.`);
  }
  if (kind === "event" && isWord(after, "trigger")) {
    reject(`${verb}_event_trigger`, `${verb.toUpperCase()} EVENT TRIGGER is not allowed.`);
  }
  if (verb === "drop" && kind === "owned") reject("drop_owned", "DROP OWNED is not allowed.");
  if (verb === "create" && (kind === "function" || kind === "procedure")) {
    checkCreateRoutine(tokens, at, depth);
  }
  if (verb === "alter" && (kind === "function" || kind === "procedure" || kind === "routine")) {
    checkRoutineSetClauses(tokens, at);
  }
  if (verb === "create" && ["operator", "aggregate", "cast", "type"].includes(kind)) {
    // These bind a function by bare name (`PROCEDURE = dblink_exec`), with no call syntax to catch.
    const end = statementEnd(tokens, at);
    for (let j = i; j < end; j++) {
      const name = nameOf(tokens[j]);
      if (name !== null && isDeniedCallName(name)) {
        reject("denied_function", `Function ${name} is not allowed.`);
      }
    }
  }
}

function isDeniedCallName(name: string): boolean {
  return DENIED_CALLS.has(name) || DENIED_CALL_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function isDeniedName(name: string): boolean {
  return DENIED_NAMES.has(name) || DENIED_NAME_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function checkStatementStart(tokens: SqlToken[], at: number, strict: boolean, depth: number): void {
  const tok = tokens[at];
  if (!isWord(tok)) return;
  const next = tokens[at + 1];
  switch (tok!.v) {
    case "copy":
      checkCopy(tokens, at, strict);
      return;
    case "load":
      if (next?.t === "string") reject("load", "LOAD is not allowed.");
      return;
    case "create":
    case "alter":
    case "drop":
      checkCreateAlterDrop(tokens, at, depth);
      return;
    case "grant":
    case "revoke":
      checkGrant(tokens, at);
      return;
    case "set":
      checkSet(tokens, at);
      return;
    case "reset":
      if (isWord(next, "role", "all") || (isWord(next, "session") && isWord(tokens[at + 2], "authorization"))) {
        reject("reset_role", "RESET ROLE / SESSION AUTHORIZATION / ALL is not allowed.");
      }
      if (nameOf(next) !== null && DENIED_SETTINGS.has(nameOf(next)!)) {
        reject("set_parameter", `RESET ${nameOf(next)} is not allowed.`);
      }
      return;
    case "import":
      if (isWord(next, "foreign")) reject("import_foreign_schema", "IMPORT FOREIGN SCHEMA is not allowed.");
      return;
    case "reassign":
      if (isWord(next, "owned")) reject("reassign_owned", "REASSIGN OWNED is not allowed.");
      return;
  }
}

// ─── Rules that apply anywhere ───────────────────────────────────────────────

/** set_config('name', …): the name must be a literal, and not one of the denied parameters. */
function checkSetConfigCall(tokens: SqlToken[], at: number): void {
  if (!isOp(tokens[at + 1], "(")) reject("set_config", "set_config is not allowed here.");
  const arg = tokens[at + 2];
  if (arg?.t !== "string" || !isOp(tokens[at + 3], ",")) {
    reject("set_config", "set_config() with a non-literal parameter name is not allowed.");
  }
  const name = arg.v.trim().toLowerCase();
  if (DENIED_SETTINGS.has(name)) reject("set_config", `set_config('${name}', ...) is not allowed.`);
}

/** INSERT / UPDATE / DELETE / MERGE / TRUNCATE on a system catalog (a superuser may rewrite pg_proc, pg_language…). */
function checkCatalogWrite(tokens: SqlToken[], at: number): void {
  const tok = tokens[at]!;
  let i = at + 1;
  if (tok.v === "insert" || tok.v === "merge") {
    if (!isWord(tokens[i], "into")) return;
    i++;
  } else if (tok.v === "delete") {
    if (!isWord(tokens[i], "from")) return;
    i++;
  } else if (tok.v === "truncate") {
    if (isWord(tokens[i], "table")) i++;
  }
  if (isWord(tokens[i], "only")) i++;
  if (nameOf(tokens[i]) === "pg_catalog" && isOp(tokens[i + 1], ".")) i += 2;
  const target = nameOf(tokens[i]);
  // `pg_temp.my_table` is the session's own temporary schema, not a catalog.
  if (target === "pg_temp" && isOp(tokens[i + 1], ".")) return;
  if (target !== null && target.startsWith("pg_")) {
    reject("catalog_write", "Writing to system catalogs is not allowed.");
  }
}

interface AnalyseState {
  depth: number;
  /** True inside a function body: dynamic EXECUTE is rejected. */
  inBody: boolean;
}

/** Words after which a new statement begins inside a PL/pgSQL or BEGIN ATOMIC body. */
const SOFT_STATEMENT_STARTS = new Set(["begin", "then", "else", "loop", "atomic"]);

function analyse(sql: string, state: AnalyseState): { statements: number } {
  if (state.depth > MAX_BODY_DEPTH) reject("nesting_too_deep", "SQL nested this deeply is not allowed.");
  const tokens = tokenizeSql(sql);
  let statements = 0;
  let statementHasTokens = false;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (isOp(tok, ";")) {
      statementHasTokens = false;
      continue;
    }
    const prev = tokens[i - 1];
    const strictStart = !statementHasTokens;
    if (strictStart) {
      statements++;
      statementHasTokens = true;
    }
    const softStart = !strictStart && prev !== undefined && prev.t === "word" && SOFT_STATEMENT_STARTS.has(prev.v);
    if (strictStart || softStart) checkStatementStart(tokens, i, strictStart, state.depth);

    if (tok.t === "word") {
      // DO $$…$$ / DO LANGUAGE x '…'. (ON CONFLICT DO UPDATE and rule actions are followed by a keyword, not a string.)
      if (tok.v === "do" && (tokens[i + 1]?.t === "string" || isWord(tokens[i + 1], "language"))) {
        reject("do_block", "DO blocks are not allowed.");
      }
      if (state.inBody && tok.v === "execute" && !isWord(tokens[i + 1], "function", "procedure")) {
        reject("dynamic_execute", "Dynamic SQL (EXECUTE) inside a function body is not allowed.");
      }
      if (tok.v === "insert" || tok.v === "update" || tok.v === "delete" || tok.v === "merge" || tok.v === "truncate") {
        checkCatalogWrite(tokens, i);
      }
    }

    const name = nameOf(tok);
    if (name === null) continue;
    if (isDeniedName(name)) reject("denied_name", `Access to ${name} is not allowed.`);
    if (name === "set_config") checkSetConfigCall(tokens, i);
    if (isOp(tokens[i + 1], "(") && isDeniedCallName(name)) {
      reject("denied_function", `Function ${name} is not allowed.`);
    }
    // The platform secret store, however it is quoted or commented.
    if (name === "system" && isOp(tokens[i + 1], ".") && nameOf(tokens[i + 2]) === "credentials") {
      reject("system_credentials", "Access to system.credentials is not allowed.");
    }
  }
  return { statements };
}

// ─── Public API ──────────────────────────────────────────────────────────────

export type SqlGuardVerdict = { ok: true } | { ok: false; rule: string; message: string };

/** Pure analysis: no environment switches, no logging. */
export function analyseUserSql(query: string, profile: SqlGuardProfile, allowMultiStatement = false): SqlGuardVerdict {
  try {
    const { statements } = analyse(String(query ?? ""), { depth: 0, inBody: false });
    if (profile === "tenant" && statements > 1 && !allowMultiStatement) {
      return {
        ok: false,
        rule: "multiple_statements",
        message: "Multiple SQL statements in one query are not allowed. Send one statement per query.",
      };
    }
    return { ok: true };
  } catch (error) {
    if (error instanceof SqlGuardError) return { ok: false, rule: error.rule, message: error.message };
    if (error instanceof SqlLexError) return { ok: false, rule: error.rule, message: `${error.message} This SQL is not allowed.` };
    throw error;
  }
}

function logVerdict(verdict: { rule: string }, query: string, options: SqlGuardOptions, mode: SqlGuardMode): void {
  const fingerprint = createHash("sha256").update(query).digest("hex").slice(0, 16);
  const emit = (projectId: string) => {
    // The SQL text itself is never logged: it may carry customer data.
    // Logging must never change the verdict, so a failing logger is swallowed.
    try {
      logger.warn(
        `[sql-guard] ${mode === "shadow" ? "would_reject" : "rejected"} project_id=${projectId || "unknown"} `
        + `surface=${options.surface} profile=${options.profile} rule=${verdict.rule} `
        + `sql_len=${query.length} sql_sha256=${fingerprint}`,
      );
    } catch { /* nothing to do */ }
  };
  if (options.projectId) {
    emit(options.projectId);
    return;
  }
  // Resolved lazily: importing the project context at module load pulls the
  // whole engine configuration into every unit test that touches SQL.
  import("../../core/current-project")
    .then((m) => String(m.currentProjectId()))
    .catch(() => "unknown")
    .then(emit);
}

/**
 * Throws when tenant-authored SQL contains a construct that must never run on
 * the project's (superuser) connection. Honours SQL_GUARD_MODE.
 */
export function assertUserSqlAllowed(query: string, options: SqlGuardOptions): void {
  const mode = sqlGuardMode();
  if (mode === "off") return;

  const verdict = analyseUserSql(query, options.profile, sqlGuardAllowsMultiStatement());
  if (verdict.ok) return;

  logVerdict(verdict, query, options, mode);
  if (mode === "shadow") return;
  throw new SqlGuardError(verdict.rule, verdict.message);
}

/**
 * Runs tenant SQL. With the guard enforcing, a statement without bind values is
 * sent over the extended protocol too (`simple: false`), where the server
 * accepts exactly ONE statement — whatever the text hides, nothing can be
 * chained after it. Statements with values already use that protocol.
 */
export function runUserSql<T = any>(db: any, query: string, values: unknown[] = []): Promise<T> {
  if (values.length === 0 && tenantSqlIsSingleStatement()) {
    return db.unsafe(query, [], { simple: false });
  }
  return db.unsafe(query, values);
}

// ─── Pre-existing checks (kept as the floor) ─────────────────────────────────

const LEGACY_DANGEROUS_FUNCTIONS =
  /\b(pg_read_file|pg_read_binary_file|pg_ls_dir|pg_ls_logdir|pg_ls_waldir|pg_stat_file|lo_import|lo_export|dblink|dblink_connect|dblink_exec)\s*\(/i;
const LEGACY_DANGEROUS_CATALOGS =
  /\b(pg_authid|pg_shadow|pg_user_mappings?|pg_largeobject(_metadata)?)\b/i;

function assertLegacySafeRawSql(query: string): void {
  const normalized = query.toLowerCase().replace(/\s+/g, " ").trim();

  if (LEGACY_DANGEROUS_FUNCTIONS.test(normalized)) {
    throw new Error("This SQL calls a function that is not allowed.");
  }
  if (LEGACY_DANGEROUS_CATALOGS.test(normalized)) {
    throw new Error("This SQL references a system catalog that is not allowed.");
  }
  if (/\bsystem\s*\.\s*credentials\b/i.test(normalized)) {
    throw new Error("Access to system.credentials is not allowed.");
  }
  if (/(^|;)\s*copy\b[\s\S]*?\bprogram\b/i.test(normalized)) {
    throw new Error("COPY ... PROGRAM is not allowed.");
  }
  if (/(^|;)\s*set\s+[\s\S]{0,40}\bsearch_path\b/i.test(normalized)) {
    throw new Error("SET search_path is not allowed.");
  }
  if (/(^|;)\s*set\s+(role\b|session\s+authorization\b)/i.test(normalized)) {
    throw new Error("SET ROLE / SESSION AUTHORIZATION is not allowed.");
  }
}

/**
 * Guard for the `query` / `custom_query` actions of dypai_database.
 * Kept under its historical name; it is `assertUserSqlAllowed` with the tenant profile.
 */
export function assertSafeRawSql(query: string, surface = "dypai_database.query"): void {
  // While the token guard is not enforcing (shadow / off) the regex checks this
  // action always had stay in force: the switch returns to the previous
  // behaviour, never below it. When enforcing, the token rules cover all of
  // them without the regex false positives on text inside string literals.
  if (sqlGuardMode() !== "enforce") assertLegacySafeRawSql(query);
  assertUserSqlAllowed(query, { surface, profile: "tenant" });
}
