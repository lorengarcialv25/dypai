/**
 * sql-lexer.ts — a PostgreSQL tokenizer for the tenant SQL guard.
 *
 * The guard has to decide what a statement IS before Postgres runs it, so the
 * two must agree on where comments, strings and identifiers begin and end.
 * This mirrors the server's scanner (scan.l, plus the UESCAPE handling of
 * parser.c) for exactly those constructs, as a server reads them with
 * `standard_conforming_strings = on` — the default since 9.1 and the value in
 * production:
 *
 *   - `--` line comments and NESTED block comments
 *   - '…' strings: a backslash is an ordinary character, only `''` is a quote
 *   - E'…' strings: a backslash escapes the next character (`\'`, `\\`, `\n`,
 *     octal, hex, `\u` / `\U`), and `''` is a quote too
 *   - B'…' / X'…' (no `''` escape), N'…' (the keyword NCHAR, then a '…' string),
 *     U&'…' with UESCAPE, and $tag$…$tag$ dollar quoting
 *   - a string continues across whitespace that contains a newline, and the
 *     continuation is read with the rules of the string it continues
 *     (`E'a'<newline>'b\'c'` is ONE escape string)
 *   - "…" identifiers (`""` escape) and U&"…" identifiers with UESCAPE
 *   - identifiers may contain `$` and any non-ASCII character, and only ASCII
 *     is case-folded — the same rule the server uses for keywords
 *   - whitespace is the ASCII set only: a no-break space is an identifier
 *     character for Postgres, so it must be one here too
 *
 * Reading a plain string this way is only right while the session really has
 * `standard_conforming_strings = on` and a UTF-8 `client_encoding` (in SJIS,
 * BIG5, GBK… a backslash can be the second byte of a character). Tenant SQL
 * cannot change either: sql-guard.ts rejects every way of setting them (SET,
 * SET NAMES, set_config, a routine's SET clause, ALTER DATABASE / ROLE).
 *
 * Anything the server itself would refuse to read (an unterminated construct,
 * an invalid escape, a NUL byte) is an error: the caller rejects the statement.
 * So is the one escape whose meaning depends on the server version: `\v` in an
 * E'…' string (a vertical tab since PostgreSQL 17, the letter v before).
 */

export type SqlToken =
  | { t: "word"; v: string; pos: number }
  | { t: "qident"; v: string; pos: number }
  | { t: "string"; v: string; pos: number }
  | { t: "number"; v: string; pos: number }
  | { t: "param"; v: string; pos: number }
  | { t: "op"; v: string; pos: number };

export class SqlLexError extends Error {
  constructor(readonly rule: string, message: string) {
    super(message);
    this.name = "SqlLexError";
  }
}

const MAX_SQL_LENGTH = 1_000_000;

function isSpace(c: number): boolean {
  // space, \t, \n, \v, \f, \r — nothing else is whitespace to the server.
  return c === 32 || (c >= 9 && c <= 13);
}

function isNewline(c: number): boolean {
  return c === 10 || c === 13;
}

function isIdentStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c >= 128;
}

function isDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}

function isIdentCont(c: number): boolean {
  return isIdentStart(c) || isDigit(c) || c === 36;
}

/** ASCII-only lower-casing, as the server folds unquoted identifiers. */
export function asciiLower(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    out += c >= 65 && c <= 90 ? String.fromCharCode(c + 32) : s[i];
  }
  return out;
}

function isHexDigits(s: string, length: number): boolean {
  return s.length === length && /^[0-9a-fA-F]+$/.test(s);
}

function invalidUnicodeEscape(): SqlLexError {
  return new SqlLexError("invalid_unicode_escape", "Invalid Unicode escape in SQL.");
}

function invalidByteSequence(): SqlLexError {
  return new SqlLexError("invalid_byte_sequence", "Invalid byte sequence in an escape string in SQL.");
}

function unterminated(what: string): SqlLexError {
  return new SqlLexError("unterminated_literal", `Unterminated ${what} in SQL.`);
}

const isHighSurrogate = (cp: number): boolean => cp >= 0xd800 && cp <= 0xdbff;
const isLowSurrogate = (cp: number): boolean => cp >= 0xdc00 && cp <= 0xdfff;

/** A code point the server accepts from an escape: not zero, not above U+10FFFF, not half a surrogate pair. */
function codePointToString(cp: number): string {
  if (cp === 0 || cp > 0x10ffff || isHighSurrogate(cp) || isLowSurrogate(cp)) throw invalidUnicodeEscape();
  return String.fromCodePoint(cp);
}

function combineSurrogates(high: number, low: number): string {
  if (!isLowSurrogate(low)) throw invalidUnicodeEscape();
  return String.fromCodePoint(0x10000 + ((high - 0xd800) << 10) + (low - 0xdc00));
}

/**
 * Decode the `\XXXX` / `\+XXXXXX` escapes of a U&'…' / U&"…" literal
 * (str_udeescape in the server's parser.c). `esc` is the UESCAPE character.
 */
function decodeUnicodeEscapes(raw: string, esc: string): string {
  let out = "";
  let pendingHigh = -1;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch !== esc || raw[i + 1] === esc) {
      if (pendingHigh !== -1) throw invalidUnicodeEscape();
      out += ch;
      if (ch === esc) i += 1;
      continue;
    }
    let cp: number;
    if (raw[i + 1] === "+") {
      const hex = raw.slice(i + 2, i + 8);
      if (!isHexDigits(hex, 6)) throw invalidUnicodeEscape();
      cp = parseInt(hex, 16);
      i += 7;
    } else {
      const hex = raw.slice(i + 1, i + 5);
      if (!isHexDigits(hex, 4)) throw invalidUnicodeEscape();
      cp = parseInt(hex, 16);
      i += 4;
    }
    if (pendingHigh !== -1) {
      out += combineSurrogates(pendingHigh, cp);
      pendingHigh = -1;
    } else if (isHighSurrogate(cp)) {
      pendingHigh = cp;
    } else {
      out += codePointToString(cp);
    }
  }
  if (pendingHigh !== -1) throw invalidUnicodeEscape();
  return out;
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * Decodes the body of an E'…' string (the `xe` rules of scan.l). Octal and hex
 * escapes produce BYTES, which the server then requires to be valid UTF-8 over
 * the whole literal, so they are collected and decoded together.
 */
class EscapeStringDecoder {
  private out = "";
  private bytes: number[] = [];

  private flushBytes(): void {
    if (this.bytes.length === 0) return;
    try {
      this.out += utf8.decode(Uint8Array.from(this.bytes));
    } catch {
      throw invalidByteSequence();
    }
    this.bytes = [];
  }

  private text(s: string): void {
    this.flushBytes();
    this.out += s;
  }

  private byte(b: number): void {
    if (b === 0) throw invalidByteSequence();
    if (b < 0x80) this.text(String.fromCharCode(b));
    else this.bytes.push(b);
  }

  /** `\uXXXX` or `\UXXXXXXXX` whose `u` / `U` is at `at`: the code point and the index of its last digit. */
  private static unicodeEscape(raw: string, at: number): { cp: number; last: number } {
    const length = raw[at] === "u" ? 4 : raw[at] === "U" ? 8 : 0;
    const hex = raw.slice(at + 1, at + 1 + length);
    if (length === 0 || !isHexDigits(hex, length)) throw invalidUnicodeEscape();
    return { cp: parseInt(hex, 16), last: at + length };
  }

  /** `raw` is one quoted segment: every `'` in it is half of a `''` pair or follows a backslash. */
  segment(raw: string): void {
    for (let j = 0; j < raw.length; j++) {
      const ch = raw[j]!;
      if (ch === "'") { this.text("'"); j++; continue; }
      if (ch !== "\\") { this.text(ch); continue; }
      const next = raw[++j]!;
      switch (next) {
        case "b": this.text("\b"); break;
        case "f": this.text("\f"); break;
        case "n": this.text("\n"); break;
        case "r": this.text("\r"); break;
        case "t": this.text("\t"); break;
        case "v":
          // PostgreSQL 17 reads \v as a vertical tab (whitespace), 16 and older as the
          // letter v. In a function body that is the difference between two words
          // and one, so the only reading safe on every server is to refuse it.
          throw new SqlLexError(
            "version_dependent_escape",
            "The \\v escape in an E'' string depends on the server version; write \\x0b or chr(11).",
          );
        case "x": {
          let hex = "";
          while (hex.length < 2 && /^[0-9a-fA-F]$/.test(raw[j + 1] ?? "")) hex += raw[++j];
          if (hex) this.byte(parseInt(hex, 16));
          else this.text("x");
          break;
        }
        case "u":
        case "U": {
          const first = EscapeStringDecoder.unicodeEscape(raw, j);
          j = first.last;
          if (!isHighSurrogate(first.cp)) {
            this.text(codePointToString(first.cp));
            break;
          }
          // The second half must follow immediately, as another \u / \U escape.
          if (raw[j + 1] !== "\\") throw invalidUnicodeEscape();
          const second = EscapeStringDecoder.unicodeEscape(raw, j + 2);
          j = second.last;
          this.text(combineSurrogates(first.cp, second.cp));
          break;
        }
        default: {
          if (next >= "0" && next <= "7") {
            let oct = next;
            while (oct.length < 3 && /^[0-7]$/.test(raw[j + 1] ?? "")) oct += raw[++j];
            this.byte(parseInt(oct, 8) & 0xff);
          } else {
            this.text(next);
          }
        }
      }
    }
  }

  finish(): string {
    this.flushBytes();
    return this.out;
  }
}

/**
 * plain  — '…' and U&'…': `''` is a quote, a backslash is an ordinary character.
 * escape — E'…': `''` is a quote and a backslash escapes the next character.
 * bits   — B'…' / X'…': no escapes at all, the first quote ends it.
 */
type StringMode = "plain" | "escape" | "bits";

/**
 * What the server's grammar calls the token, where it matters here:
 * `sconst` is the only thing accepted after UESCAPE; `ustring` / `uident` still
 * carry their undecoded text until the UESCAPE clause (if any) has been read.
 */
type LexemeKind = "sconst" | "ustring" | "uident" | undefined;

export function tokenizeSql(sql: string): SqlToken[] {
  if (sql.length > MAX_SQL_LENGTH) {
    throw new SqlLexError("sql_too_long", "SQL text is too long to be analysed.");
  }
  // The wire protocol sends the query as a C string: the server cannot receive one.
  if (sql.includes("\0")) throw new SqlLexError("null_byte", "SQL contains a NUL byte.");

  const lexemes: Array<{ tok: SqlToken; kind: LexemeKind }> = [];
  const n = sql.length;
  let i = 0;

  /** Index of the newline (or the end) that closes the `--` comment starting at `from`. */
  const skipLineComment = (from: number): number => {
    let j = from + 2;
    while (j < n && !isNewline(sql.charCodeAt(j))) j++;
    return j;
  };
  const isLineComment = (at: number): boolean => sql[at] === "-" && sql[at + 1] === "-";

  const skipTrivia = (from: number): number => {
    let j = from;
    for (;;) {
      while (j < n && isSpace(sql.charCodeAt(j))) j++;
      if (isLineComment(j)) {
        j = skipLineComment(j);
        continue;
      }
      if (sql[j] === "/" && sql[j + 1] === "*") {
        let depth = 1;
        j += 2;
        while (j < n && depth > 0) {
          if (sql[j] === "/" && sql[j + 1] === "*") { depth++; j += 2; }
          else if (sql[j] === "*" && sql[j + 1] === "/") { depth--; j += 2; }
          else j++;
        }
        if (depth > 0) throw new SqlLexError("unterminated_comment", "Unterminated comment in SQL.");
        continue;
      }
      return j;
    }
  };

  /**
   * `from` is just past a closing quote. If the string continues, returns the
   * index just past the quote that reopens it; otherwise -1. This is scan.l's
   * `quotecontinue`: horizontal whitespace and `--` comments, a newline, more
   * whitespace and `--` comments, then a quote. A block comment does not count.
   */
  const stringContinuation = (from: number): number => {
    let j = from;
    for (;;) {
      const c = sql.charCodeAt(j);
      if (c === 32 || c === 9 || c === 12) j++;
      else if (isLineComment(j)) j = skipLineComment(j);
      else break;
    }
    if (!isNewline(sql.charCodeAt(j))) return -1;
    j++;
    for (;;) {
      if (isSpace(sql.charCodeAt(j))) j++;
      else if (isLineComment(j)) j = skipLineComment(j);
      else break;
    }
    return sql[j] === "'" ? j + 1 : -1;
  };

  /** Reads a '…' literal starting AFTER its opening quote, following continuations. */
  const readString = (from: number, mode: StringMode): { value: string; end: number } => {
    const escapes = mode === "escape" ? new EscapeStringDecoder() : null;
    let value = "";
    let j = from;
    for (;;) {
      const start = j;
      for (;;) {
        if (j >= n) throw unterminated("string");
        const ch = sql[j];
        if (ch === "'") {
          if (mode !== "bits" && sql[j + 1] === "'") { j += 2; continue; }
          break;
        }
        // In an escape string a backslash takes the next character with it,
        // whatever it is. Anywhere else it is an ordinary character.
        if (escapes !== null && ch === "\\") {
          if (j + 1 >= n) throw unterminated("string");
          j += 2;
          continue;
        }
        j++;
      }
      const segment = sql.slice(start, j);
      if (escapes !== null) escapes.segment(segment);
      else value += mode === "bits" ? segment : segment.replaceAll("''", "'");
      const reopened = stringContinuation(j + 1);
      if (reopened === -1) return { value: escapes !== null ? escapes.finish() : value, end: j + 1 };
      j = reopened;
    }
  };

  /** Reads a "…" identifier starting AFTER its opening quote. `""` is a quote. */
  const readQuotedIdentifier = (from: number): { value: string; end: number } => {
    let j = from;
    for (;;) {
      if (j >= n) throw unterminated("quoted identifier");
      if (sql[j] === '"') {
        if (sql[j + 1] === '"') { j += 2; continue; }
        break;
      }
      j++;
    }
    if (j === from) throw new SqlLexError("empty_identifier", "Zero-length quoted identifier in SQL.");
    return { value: sql.slice(from, j).replaceAll('""', '"'), end: j + 1 };
  };

  const push = (tok: SqlToken, kind?: LexemeKind): void => { lexemes.push({ tok, kind }); };

  while (i < n) {
    i = skipTrivia(i);
    if (i >= n) break;
    const pos = i;
    const ch = sql[i]!;
    const code = sql.charCodeAt(i);
    const next = sql[i + 1];

    if (ch === "'") {
      const { value, end } = readString(i + 1, "plain");
      push({ t: "string", v: value, pos }, "sconst");
      i = end;
      continue;
    }
    if (ch === '"') {
      const { value, end } = readQuotedIdentifier(i + 1);
      push({ t: "qident", v: value, pos });
      i = end;
      continue;
    }
    if ((ch === "e" || ch === "E") && next === "'") {
      const { value, end } = readString(i + 2, "escape");
      push({ t: "string", v: value, pos }, "sconst");
      i = end;
      continue;
    }
    if ((ch === "b" || ch === "B" || ch === "x" || ch === "X") && next === "'") {
      const { value, end } = readString(i + 2, "bits");
      push({ t: "string", v: value, pos });
      i = end;
      continue;
    }
    if ((ch === "n" || ch === "N") && next === "'") {
      // N'…' is the keyword NCHAR followed by an ordinary string.
      push({ t: "word", v: "nchar", pos });
      i += 1;
      continue;
    }
    if ((ch === "u" || ch === "U") && next === "&" && (sql[i + 2] === "'" || sql[i + 2] === '"')) {
      if (sql[i + 2] === "'") {
        const { value, end } = readString(i + 3, "plain");
        push({ t: "string", v: value, pos }, "ustring");
        i = end;
      } else {
        const { value, end } = readQuotedIdentifier(i + 3);
        push({ t: "qident", v: value, pos }, "uident");
        i = end;
      }
      continue;
    }
    if (isIdentStart(code)) {
      let j = i + 1;
      while (j < n && isIdentCont(sql.charCodeAt(j))) j++;
      push({ t: "word", v: asciiLower(sql.slice(i, j)), pos });
      i = j;
      continue;
    }
    if (isDigit(code) || (ch === "." && next !== undefined && isDigit(next.charCodeAt(0)))) {
      let j = i;
      while (j < n && isDigit(sql.charCodeAt(j))) j++;
      if (sql[j] === "." && sql[j + 1] !== ".") {
        j++;
        while (j < n && isDigit(sql.charCodeAt(j))) j++;
      }
      if ((sql[j] === "e" || sql[j] === "E")
        && (isDigit(sql.charCodeAt(j + 1)) || ((sql[j + 1] === "+" || sql[j + 1] === "-") && isDigit(sql.charCodeAt(j + 2))))) {
        j += 2;
        while (j < n && isDigit(sql.charCodeAt(j))) j++;
      }
      push({ t: "number", v: sql.slice(i, j), pos });
      i = j;
      continue;
    }
    if (ch === "$") {
      if (next !== undefined && isDigit(next.charCodeAt(0))) {
        let j = i + 1;
        while (j < n && isDigit(sql.charCodeAt(j))) j++;
        push({ t: "param", v: sql.slice(i, j), pos });
        i = j;
        continue;
      }
      // $tag$ … $tag$ — the tag is an identifier without `$`, or empty.
      let j = i + 1;
      if (j < n && isIdentStart(sql.charCodeAt(j))) {
        j++;
        while (j < n && (isIdentStart(sql.charCodeAt(j)) || isDigit(sql.charCodeAt(j)))) j++;
      }
      if (sql[j] === "$") {
        const tag = sql.slice(i, j + 1);
        const close = sql.indexOf(tag, j + 1);
        if (close === -1) throw unterminated("dollar-quoted string");
        push({ t: "string", v: sql.slice(j + 1, close), pos }, "sconst");
        i = close + tag.length;
        continue;
      }
      push({ t: "op", v: "$", pos });
      i += 1;
      continue;
    }
    push({ t: "op", v: ch, pos });
    i += 1;
  }

  // U&'…' / U&"…": the server looks one token ahead for UESCAPE, which must be
  // followed by a simple string holding the escape character (parser.c).
  const tokens: SqlToken[] = [];
  for (let k = 0; k < lexemes.length; k++) {
    const { tok, kind } = lexemes[k]!;
    if (kind !== "ustring" && kind !== "uident") {
      tokens.push(tok);
      continue;
    }
    let esc = "\\";
    const clause = lexemes[k + 1];
    if (clause !== undefined && clause.tok.t === "word" && clause.tok.v === "uescape") {
      const arg = lexemes[k + 2];
      // One printable ASCII character that is not a hex digit, `+` or a quote.
      if (arg === undefined || arg.kind !== "sconst" || !/^[\x21-\x7e]$/.test(arg.tok.v) || /[0-9a-fA-F+'"]/.test(arg.tok.v)) {
        throw new SqlLexError("invalid_unicode_escape", "Invalid UESCAPE clause in SQL.");
      }
      esc = arg.tok.v;
      k += 2;
    }
    tokens.push({ ...tok, v: decodeUnicodeEscapes(tok.v, esc) });
  }
  return tokens;
}
